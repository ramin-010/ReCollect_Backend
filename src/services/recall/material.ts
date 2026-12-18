// What Recall asks about, read from the database: a revision with its item, the item's text
// (a topic's doc as Markdown, live if an editor has it open; a capture's title, text and link),
// the questions of earlier sittings of the same item, and the quiz settings it follows.
import { coveredPages, lessonOf } from '../docs/docTree.service';
import type { Prisma, RecallGrade } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { captureTitle } from '../../db/serializers/learning';
import { findAccessibleDoc } from '../docs/docs.service';
import { docJsonToMarkdown } from '../docs/markdown/docMarkdown';
import { currentContent } from '../agent/agentDocs.service';
import { parseStoredQuestions } from './output';
import type { EarlierQuestion, RecallMaterial } from './prompts';
import { QUIZ_DEFAULTS, effectiveSettings, type QuizSettings } from './quizSettings';

export const recallRevisionInclude = {
    topic: { select: { id: true, title: true, docId: true, subjectId: true, doc: { select: { title: true } } } },
    capture: { select: { id: true, title: true, content: true, url: true, subjectId: true } },
} satisfies Prisma.RevisionInclude;

export type RecallRevision = Prisma.RevisionGetPayload<{ include: typeof recallRevisionInclude }>;

/** The user's revision with its topic or capture, or null (another user's id is "not found"). */
export function findRecallRevision(userId: string, revisionId: string): Promise<RecallRevision | null> {
    return prisma.revision.findFirst({ where: { id: revisionId, userId }, include: recallRevisionInclude });
}

/** The title the review shows: the doc's title, the topic's, or the capture's label. */
export function itemTitle(rev: RecallRevision): string {
    if (rev.topic) return rev.topic.doc?.title ?? rev.topic.title;
    if (rev.capture) return captureTitle(rev.capture);
    return 'Review';
}

/** Past this many added characters the pages' text stops (the lesson's own text is never cut here). */
export const PAGES_MATERIAL_MAX = 12_000;

/** A lesson's text, then each page inside it under `## <title>` in tree order, until PAGES_MATERIAL_MAX added characters. */
export function withPages(body: string, pages: ReadonlyArray<{ title: string; markdown: string }>): string {
    let out = body;
    let added = 0;
    for (const p of pages) {
        const part = `\n\n## ${p.title.trim() || 'Untitled'}\n\n${p.markdown.trim()}`;
        if (added + part.length > PAGES_MATERIAL_MAX) {
            const room = PAGES_MATERIAL_MAX - added;
            if (room > 200) out += part.slice(0, room);
            break;
        }
        out += part;
        added += part.length;
    }
    return out;
}

/**
 * The text to ask about, or null when there is none: the topic has no doc (or the user can no
 * longer see it), or the capture is gone.
 */
export async function materialOf(userId: string, rev: RecallRevision): Promise<RecallMaterial | null> {
    if (rev.topic) {
        if (!rev.topic.docId) return null;
        return docMaterial(userId, rev.topic.docId);
    }
    if (rev.capture) {
        const c = rev.capture;
        // The raw title: captureTitle() falls back to the text's start, which would count twice.
        return { kind: 'capture', title: c.title?.trim() ?? '', body: c.content ?? '', url: c.url?.trim() || null, docId: null };
    }
    return null;
}

/**
 * A doc's text as a review of it reads it (QUIZ_TESTS_PLAN §4.5: a test asks about the same), or null when the user can
 * no longer see it: the doc as Markdown (live if an editor has it open), then the pages it covers.
 */
export async function docMaterial(userId: string, docId: string): Promise<RecallMaterial | null> {
    const doc = await findAccessibleDoc(docId, userId);
    if (!doc) return null;
    const { json, title } = currentContent(doc);
    // DOC_PAGES_PLAN §8.2, REVISION_SCHEDULE_PLAN R2: the pages inside are revised with it (their text follows the
    // lesson's), except a page with coming reviews of its own and the pages inside that one.
    const pages = await coveredPages(doc.id, userId);
    const parts: Array<{ title: string; markdown: string }> = [];
    for (const p of pages) {
        const row = await prisma.doc.findUnique({ where: { id: p.id }, select: { id: true, title: true, yjsState: true } });
        if (!row) continue;
        const page = currentContent(row);
        parts.push({ title: page.title, markdown: docJsonToMarkdown(page.json) });
    }
    return { kind: 'doc', title, body: withPages(docJsonToMarkdown(json), parts), url: null, docId: doc.id };
}

/**
 * QUIZ_TESTS_PLAN §4.5: a test's earlier questions, so it repeats no sitting before it: this user's sets of the doc
 * itself, and when the doc is a lesson every set of that lesson too (its reviews, and tests by topicId). Never the
 * revision-only query of earlierQuestions, which for a doc with no topic would match every topic's reviews.
 */
export async function earlierQuestionsOfDoc(userId: string, docId: string, topicId: string | null, excludeSetId?: string): Promise<EarlierQuestion[]> {
    const sets = await prisma.recallSet.findMany({
        where: {
            userId,
            status: 'ready',
            OR: [{ docId }, ...(topicId ? [{ topicId }, { revision: { topicId } }] : [])],
            ...(excludeSetId ? { id: { not: excludeSetId } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { questions: true, attempts: { select: { questionId: true, grade: true } } },
    });
    const out: EarlierQuestion[] = [];
    for (const set of sets) {
        const grades = new Map<string, RecallGrade>(set.attempts.map((a) => [a.questionId, a.grade]));
        for (const q of parseStoredQuestions(set.questions)) out.push({ kind: q.kind, prompt: q.prompt, grade: grades.get(q.id) ?? null });
    }
    return out;
}

/**
 * Questions from the latest earlier sets of the same item (any of its revisions), newest first,
 * with the grade each got (null = not answered). Feeds "ask again what was missed". QUIZ_TESTS_PLAN
 * §4.2: a lesson's sets of every kind count (a test's by its topicId), so no sitting repeats another.
 */
export async function earlierQuestions(rev: Pick<RecallRevision, 'topicId' | 'captureId'>, excludeSetId?: string): Promise<EarlierQuestion[]> {
    const item: Prisma.RevisionWhereInput = rev.topicId ? { topicId: rev.topicId } : { captureId: rev.captureId };
    const sets = await prisma.recallSet.findMany({
        where: { status: 'ready', OR: [{ revision: item }, ...(rev.topicId ? [{ topicId: rev.topicId }] : [])], ...(excludeSetId ? { id: { not: excludeSetId } } : {}) },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { questions: true, attempts: { select: { questionId: true, grade: true } } },
    });
    const out: EarlierQuestion[] = [];
    for (const set of sets) {
        const grades = new Map<string, RecallGrade>(set.attempts.map((a) => [a.questionId, a.grade]));
        for (const q of parseStoredQuestions(set.questions)) out.push({ kind: q.kind, prompt: q.prompt, grade: grades.get(q.id) ?? null });
    }
    return out;
}

/** The quiz settings a sitting follows, and the subject they come from (null: none, so the defaults). */
export interface QuizSettingsFor {
    subjectId: string | null;
    subject: string | null;
    settings: QuizSettings;
}

/**
 * QUIZ_TESTS_PLAN §4.1, whose settings: the subject given; else a topic's subject; a note's (Capture.subjectId); a
 * doc's lesson (the doc itself when it is a topic, else the lesson above it: lessonOf); otherwise the defaults.
 */
export async function settingsFor(userId: string, at: { topicId?: string | null; captureId?: string | null; docId?: string | null; subjectId?: string | null }): Promise<QuizSettingsFor> {
    let subjectId = at.subjectId ?? null;
    if (!subjectId && at.topicId) subjectId = (await prisma.topic.findFirst({ where: { id: at.topicId, userId }, select: { subjectId: true } }))?.subjectId ?? null;
    if (!subjectId && at.captureId) subjectId = (await prisma.capture.findFirst({ where: { id: at.captureId, userId }, select: { subjectId: true } }))?.subjectId ?? null;
    if (!subjectId && at.docId) subjectId = (await lessonOf(at.docId, userId))?.subjectId ?? null;
    const row = subjectId ? await prisma.subject.findFirst({ where: { id: subjectId, userId }, select: { id: true, name: true, quizSettings: true } }) : null;
    if (!row) return { subjectId: null, subject: null, settings: { ...QUIZ_DEFAULTS } };
    return { subjectId: row.id, subject: row.name, settings: effectiveSettings(row.quizSettings) };
}

/** A review's settings: its topic's subject, or its note's (one query; the subject is on the revision's include). */
export function settingsForRevision(userId: string, rev: Pick<RecallRevision, 'topic' | 'capture'>): Promise<QuizSettingsFor> {
    return settingsFor(userId, { subjectId: rev.topic?.subjectId ?? rev.capture?.subjectId ?? null });
}
