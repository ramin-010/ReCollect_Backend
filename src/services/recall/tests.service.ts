// QUIZ_TESTS_PLAN §4.7 (stage 3): a test or an exam a chat ran and scored, recorded in one call. The agent asked and
// graded each answer strong, partial or weak (a model's judgement); Kaaga works out the percent and the verdict
// against the subject's pass mark of the time (code), stores a finished RecallSet that says an agent scored it, opens a
// weak spot for each weak answer on its lesson, and logs the write (test_record), so Home's Undo takes it all back.
// Stage 4 adds the app's own test to this file (startTest).
//
//   POST /api/agent/tests { docId? | subject?, questions[] }   learning:write, idempotent
//
// Code guarantees: the percent, the verdict against the stored mark, that the row says an agent scored it, the Undo.
// A model's judgement: the questions, each grade, and whether the agent followed the settings and asked without notes.
import type { Prisma, RecallGrade } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { LearningHttpError, badRequest } from '../learning/http';
import { findAccessibleDoc } from '../docs/docs.service';
import { lessonOf } from '../docs/docTree.service';
import { WEAK_SPOT_MAX_CHARS, weakSpotKey } from '../learningDb/sessions.service';
import { plural, quoted, recordAgentEdit, type AgentActor } from '../agent/agentEditLog';
import { subjectOf } from '../agent/agentSubjects.service';
import { settingsFor } from './material';
import { recallResult, scorePct, testVerdict, type LessonScore, type RecallCounts, type RecallOutcome } from './outcome';
import type { QuizSettings } from './quizSettings';
import { dueReviewOf } from './testResults.service';

export const TEST_QUESTIONS_MAX = 40;
export const TEST_PROMPT_MAX = 400;
export const TEST_ANSWER_MAX = 2000;
export const TEST_FEEDBACK_MAX = 500;

export interface AgentTestQuestion {
    prompt: string;
    /** What they answered, in a line or two. */
    answer?: string | undefined;
    grade: RecallGrade;
    /** The agent's words on the answer (what was missing or wrong). */
    feedback?: string | undefined;
    /** An exam's question: the lesson (a doc of the subject's) it is from. */
    docId?: string | undefined;
}

export interface AgentTestInput {
    docId?: string | undefined;
    subject?: string | undefined;
    questions: AgentTestQuestion[];
}

export interface AgentTestJson {
    id: string;
    kind: 'test' | 'exam';
    /** The doc's title (a test) or the subject's name (an exam). */
    title: string;
    docId: string | null;
    subject: { _id: string; name: string } | null;
    /** The subject's quiz settings now: the count the agent was meant to ask, and the pass mark this sitting keeps. */
    settings: QuizSettings;
    questions: number;
    counts: RecallCounts;
    scorePct: number;
    passMark: number;
    passed: boolean;
    /** The weak answers' questions (each opened a weak spot on its lesson, when it has one). */
    weak: string[];
    /** Q9: the doc's own review due today or earlier; complete_revision counts it, on their yes. */
    review: { revisionId: string } | null;
    /** An exam: each lesson's share of it. */
    lessons?: LessonScore[];
    /** An exam: docIds sent that are no lesson of the subject (those questions were kept without one). */
    notLessons?: string[];
    editId: string;
}

/** Where a weak answer's weak spot goes: its lesson, else the subject; null: nowhere (a doc in no subject). */
type Scope = { topicId: string; subjectId: null } | { topicId: null; subjectId: string } | null;

const clean = (text: string | undefined, max: number): string => (text ?? '').trim().slice(0, max);
const oneLine = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

const countOf = (grades: readonly RecallGrade[]): RecallCounts => {
    const counts: RecallCounts = { strong: 0, partial: 0, weak: 0 };
    for (const g of grades) counts[g] += 1;
    return counts;
};

/** POST /api/agent/tests: the finished test or exam, its percent and verdict, and the edit's id. */
export async function recordAgentTest(actor: AgentActor, input: AgentTestInput, now: Date = new Date()): Promise<AgentTestJson> {
    const userId = actor.userId;
    if (Number(!!input.docId) + Number(!!input.subject) !== 1) throw badRequest('Send docId (a test on a doc) or subject (an exam on a subject), one of them.');
    if (input.questions.length === 0 || input.questions.length > TEST_QUESTIONS_MAX) throw badRequest(`A test has 1 to ${TEST_QUESTIONS_MAX} questions.`);

    let kind: 'test' | 'exam';
    let title: string;
    let docId: string | null = null;
    let topicId: string | null = null;
    let subject: { _id: string; name: string } | null;
    let settings: QuizSettings;
    let review: { revisionId: string } | null = null;
    /** Each question's lesson doc (an exam's), and where its weak spot goes. */
    const lessonDocs: Array<string | null> = [];
    const scopes: Scope[] = [];
    const lessonTitles = new Map<string, string>();
    const notLessons = new Set<string>();

    if (input.docId) {
        const doc = await findAccessibleDoc(input.docId.trim(), userId);
        if (!doc || doc.trashedAt) throw new LearningHttpError(404, 'NOT_FOUND', `No doc with id ${input.docId.trim()} that they can read (search_docs shows ids).`);
        kind = 'test';
        docId = doc.id;
        title = doc.title.trim() || 'Untitled';
        const [own, lesson, quiz] = await Promise.all([
            prisma.topic.findFirst({ where: { userId, docId: doc.id }, select: { id: true } }),
            lessonOf(doc.id, userId),
            settingsFor(userId, { docId: doc.id }),
        ]);
        topicId = own?.id ?? null;
        subject = quiz.subjectId && quiz.subject !== null ? { _id: quiz.subjectId, name: quiz.subject } : null;
        settings = quiz.settings;
        // A weak answer's spot goes on the lesson the doc is (or sits in); a doc in no subject keeps none.
        const scope: Scope = lesson ? { topicId: lesson.topicId, subjectId: null } : null;
        for (let i = 0; i < input.questions.length; i += 1) {
            lessonDocs.push(null);
            scopes.push(scope);
        }
        review = await dueReviewOf(userId, topicId, now);
    } else {
        const s = await subjectOf(userId, input.subject!);
        kind = 'exam';
        title = s.name;
        subject = { _id: s.id, name: s.name };
        settings = (await settingsFor(userId, { subjectId: s.id })).settings;
        const topics = await prisma.topic.findMany({ where: { userId, subjectId: s.id, docId: { not: null } }, select: { id: true, docId: true, title: true, doc: { select: { title: true } } } });
        const byDoc = new Map(topics.map((t) => [t.docId!, t]));
        for (const t of topics) lessonTitles.set(t.docId!, t.doc?.title?.trim() || t.title);
        for (const q of input.questions) {
            const asked = q.docId?.trim();
            const t = asked ? byDoc.get(asked) : undefined;
            if (asked && !t) notLessons.add(asked);
            lessonDocs.push(t ? t.docId! : null);
            scopes.push(t ? { topicId: t.id, subjectId: null } : { topicId: null, subjectId: s.id });
        }
    }

    const counts = countOf(input.questions.map((q) => q.grade));
    const verdict = testVerdict(counts, settings.passMark);
    const result = recallResult(counts);
    const questions = input.questions.map((q, i) => ({
        id: `q${i + 1}`,
        kind: 'recall',
        prompt: clean(q.prompt, TEST_PROMPT_MAX),
        answerKey: '',
        sourceQuote: '',
        ...(lessonDocs[i] ? { docId: lessonDocs[i] } : {}),
    }));
    // An exam: each lesson's share, in the order its questions first came.
    let lessons: LessonScore[] | undefined;
    if (kind === 'exam' && lessonDocs.some(Boolean)) {
        lessons = [];
        for (const id of [...new Set(lessonDocs.filter((d): d is string => !!d))]) {
            const c = countOf(input.questions.filter((_, i) => lessonDocs[i] === id).map((q) => q.grade));
            lessons.push({ docId: id, title: lessonTitles.get(id) ?? 'Untitled', counts: c, scorePct: scorePct(c) });
        }
    }
    const outcome: RecallOutcome = { result, effect: { kind: 'none', nextDay: null }, counts, scorePct: verdict.scorePct, passMark: settings.passMark, passed: verdict.passed, review, ...(lessons ? { lessons } : {}) };
    const weak = input.questions.flatMap((q, i) => (q.grade === 'weak' ? [{ text: oneLine(q.prompt, WEAK_SPOT_MAX_CHARS), scope: scopes[i] ?? null }] : []));
    const summary = `Recorded ${kind === 'test' ? 'a test on' : 'an exam on'} ${quoted(title, 60)}: ${verdict.scorePct}%, ${verdict.passed ? 'passed' : 'not passed yet'} (pass mark ${settings.passMark}%, ${plural(questions.length, 'question')})`;

    const saved = await prisma.$transaction(async (tx) => {
        // One writer of this user's weak spots at a time (a spot is found by its text, then made).
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
        const set = await tx.recallSet.create({
            data: {
                userId,
                kind,
                docId,
                topicId,
                subjectId: subject?._id ?? null,
                cycleNumber: 0,
                questions: questions as unknown as Prisma.InputJsonValue,
                status: 'ready',
                model: 'agent',
                settings: settings as unknown as Prisma.InputJsonValue,
                scorePct: verdict.scorePct,
                passMark: settings.passMark,
                passed: verdict.passed,
                source: 'agent',
                agentName: actor.agentName.slice(0, 80),
                createdAt: now,
                finishedAt: now,
                result,
                outcome: outcome as unknown as Prisma.InputJsonValue,
            },
            select: { id: true },
        });
        await tx.recallAttempt.createMany({
            data: input.questions.map((q, i) => ({
                setId: set.id,
                questionId: `q${i + 1}`,
                answer: clean(q.answer, TEST_ANSWER_MAX) || null,
                grade: q.grade,
                feedback: clean(q.feedback, TEST_FEEDBACK_MAX),
                quote: null,
                createdAt: now,
            })),
        });
        // Each weak answer opens a weak spot on its lesson. Undo takes away only what this record changed: the spots it
        // made, and the ones it opened again (back to cleared); one that was open already is left as it was.
        const made: string[] = [];
        const reopened: Array<{ id: string; clearedAt: string | null }> = [];
        for (const w of weak) {
            if (!w.scope || !w.text) continue;
            const textKey = weakSpotKey(w.text);
            const where = w.scope.topicId ? { userId, topicId: w.scope.topicId, textKey } : { userId, topicId: null, subjectId: w.scope.subjectId, textKey };
            const found = await tx.weakSpot.findFirst({ where, select: { id: true, status: true, clearedAt: true } });
            if (found?.status === 'open') continue;
            if (found) {
                await tx.weakSpot.update({ where: { id: found.id }, data: { status: 'open', clearedAt: null }, select: { id: true } });
                reopened.push({ id: found.id, clearedAt: found.clearedAt?.toISOString() ?? null });
                continue;
            }
            const row = await tx.weakSpot.create({
                data: { userId, topicId: w.scope.topicId, subjectId: w.scope.topicId ? null : w.scope.subjectId, text: w.text, textKey, source: 'recall', createdAt: now },
                select: { id: true },
            });
            made.push(row.id);
        }
        // No docId on the edit: a recorded test changes no doc (the library's "From agents" lists changed docs).
        const editId = await recordAgentEdit(actor, { kind: 'test_record', summary, entityId: set.id, undoData: { setId: set.id, weakSpotIds: made, reopened } }, tx);
        return { setId: set.id, editId };
    });

    return {
        id: saved.setId,
        kind,
        title,
        docId,
        subject,
        settings,
        questions: questions.length,
        counts,
        scorePct: verdict.scorePct,
        passMark: settings.passMark,
        passed: verdict.passed,
        weak: weak.map((w) => w.text).filter(Boolean),
        review,
        ...(lessons ? { lessons } : {}),
        ...(notLessons.size ? { notLessons: [...notLessons] } : {}),
        editId: saved.editId,
    };
}

/**
 * Undo of test_record: the sitting goes (its answers with it), and of the weak spots only what this record changed and
 * that is still as it left it: a spot it made and still open is deleted, one it opened again is cleared again (with
 * its old date). A spot he cleared since is left alone; so is everything when the sitting is gone already.
 */
export async function undoTestRecord(userId: string, data: Record<string, unknown>): Promise<void> {
    const setId = typeof data['setId'] === 'string' ? data['setId'] : null;
    const made = (Array.isArray(data['weakSpotIds']) ? data['weakSpotIds'] : []).filter((s): s is string => typeof s === 'string');
    const reopened = (Array.isArray(data['reopened']) ? data['reopened'] : []).filter(
        (r): r is { id: string; clearedAt: string | null } => !!r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string'
    );
    await prisma.$transaction(async (tx) => {
        if (setId) await tx.recallSet.deleteMany({ where: { id: setId, userId, source: 'agent' } });
        if (made.length) await tx.weakSpot.deleteMany({ where: { id: { in: made }, userId, status: 'open' } });
        for (const r of reopened) {
            const clearedAt = typeof r.clearedAt === 'string' ? new Date(r.clearedAt) : null;
            await tx.weakSpot.updateMany({ where: { id: r.id, userId, status: 'open' }, data: { status: 'cleared', clearedAt: clearedAt ?? new Date() } });
        }
    });
}
