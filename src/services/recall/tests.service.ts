// QUIZ_TESTS_PLAN §4.7 (stage 3): a test or an exam a chat ran and scored, recorded in one call. The agent asked and
// graded each answer strong, partial or weak (a model's judgement); Kaaga works out the percent and the verdict
// against the subject's pass mark of the time (code), stores a finished RecallSet that says an agent scored it, opens a
// weak spot for each weak answer on its lesson, and logs the write (test_record), so Home's Undo takes it all back.
//
// QUIZ_TESTS_PLAN §4.5 (stage 4): the app's own test of a doc. Kaaga's AI writes the questions with the subject's
// settings (auto difficulty is medium) and grades each typed answer against the doc, through Recall's answer route;
// finishing works out the percent and the verdict against the pass mark kept from the start, and moves no review (Q9).
//
// QUIZ_TESTS_PLAN §4.6 (stage 6): the app's own exam on a subject's lessons. One call writes the questions from all of
// them (each question names its lesson); answers are held until the end (Q6), typed ones graded without the notes;
// finishing adds each lesson's row and every answer.
//
//   POST /api/agent/tests { docId? | subject?, questions[] }   learning:write, idempotent
//   POST /api/tests { docId, fresh? }                          the app (cookie, Recall's AI gates): start or resume
//   POST /api/tests { subjectId, topicIds?, fresh? }           the same for an exam
//   DELETE /api/tests/:id                                      the app (cookie): an unfinished app test or exam
//
// Code guarantees: the percent, the verdict against the stored mark, that the row says an agent scored it, the Undo.
// A model's judgement: the questions, each grade, and whether the agent followed the settings and asked without notes.
import type { Prisma, RecallAttempt, RecallGrade, RecallSet } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { serializeRecallSet, type RecallSetJson } from '../../db/serializers/recall';
import { LearningHttpError, badRequest } from '../learning/http';
import { findAccessibleDoc } from '../docs/docs.service';
import { lessonOf } from '../docs/docTree.service';
import { WEAK_SPOT_MAX_CHARS, openWeakSpotsOf, weakSpotKey } from '../learningDb/sessions.service';
import { plural, quoted, recordAgentEdit, type AgentActor } from '../agent/agentEditLog';
import { subjectOf } from '../agent/agentSubjects.service';
import { aiModel, callClaude, isAiConfigured } from '../claude/client';
import { AiHttpError, aiFailed, aiNotConfigured, aiNotFound, noContent } from '../claude/errors';
import { assertUnderCap, recordAiUsage } from '../claude/usage.service';
import { docMaterial, earlierQuestionsOfDoc, settingsFor } from './material';
import { countGrades, parseStoredOutcome, recallResult, scorePct, testVerdict, type ExamAnswer, type LessonScore, type RecallCounts, type RecallOutcome } from './outcome';
import { ModelOutputError, lessonLabel, parseQuestionsOutput, parseStoredQuestions, responseText, type RecallQuestion } from './output';
import {
    EXAM_EARLIER_MAX,
    EXAM_MATERIAL_MAX,
    EXAM_WEAK_SPOTS_MAX,
    examQuestionsRequest,
    hasEnoughContent,
    questionsRequest,
    shareOut,
    withRefusalFallbacks,
    type EarlierQuestion,
    type ExamWeakSpot,
    type RecallMaterial,
    type WeakSpotRef,
} from './prompts';
import { effectiveSettings, examQuestionOptions, testQuestionOptions, type QuizSettings } from './quizSettings';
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

// ─── The app's own test (stage 4) ───────────────────────────────────────

const asJson = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

/** The doc's unfinished app test (the same where as GET /api/tests' `live`). */
const liveTestWhere = (userId: string, docId: string) => ({ userId, kind: 'test' as const, docId, finishedAt: null, source: 'app' as const });

/** An unusable question output as the 502 the app answers with (as Recall's start does). */
function questionsFailure(err: unknown): unknown {
    if (!(err instanceof ModelOutputError)) return err;
    console.error(`[tests] unusable questions: ${err.message}`);
    if (err.reason === 'refused') return aiFailed('The AI declined to write the questions for these notes.', 'AI_REFUSED');
    return aiFailed("The AI's questions could not be read. Try again.");
}

export interface StartTestInput {
    docId: string;
    /** Start over: a new test in place of the unfinished one. */
    fresh?: boolean | undefined;
}

/**
 * POST /api/tests { docId, fresh? }. The doc's unfinished app test as it stands (he resumes it); otherwise, or with
 * fresh, a new one written now with the subject's settings (count; auto difficulty is medium). With fresh the old one
 * goes only when the new one is stored, so a failed or capped "Start over" keeps the test in progress.
 * Errors: 404 not a doc he can read (or it is in the trash), 422 NO_CONTENT (under 150 characters), 503
 * AI_NOT_CONFIGURED, 402 AI_CAP_REACHED, 502 when the model call fails or can't be read.
 */
export async function startTest(userId: string, input: StartTestInput, now: Date = new Date()): Promise<RecallSetJson> {
    const doc = await findAccessibleDoc(input.docId, userId);
    if (!doc || doc.trashedAt) throw aiNotFound();
    const title = doc.title.trim() || 'Untitled';
    const [quiz, own, lesson] = await Promise.all([
        settingsFor(userId, { docId: doc.id }),
        prisma.topic.findFirst({ where: { userId, docId: doc.id }, select: { id: true } }),
        lessonOf(doc.id, userId),
    ]);
    const subject = quiz.subjectId && quiz.subject !== null ? { _id: quiz.subjectId, name: quiz.subject } : null;
    if (!input.fresh) {
        const live = await prisma.recallSet.findFirst({ where: liveTestWhere(userId, doc.id), orderBy: { createdAt: 'desc' }, include: { attempts: true } });
        if (live) return serializeRecallSet(live, title, subject);
    }

    const material = await docMaterial(userId, doc.id);
    if (!hasEnoughContent(material)) throw noContent();
    if (!isAiConfigured()) throw aiNotConfigured();
    await assertUnderCap(userId, now);

    const topicId = own?.id ?? null;
    const settings = quiz.settings;
    // Its earlier questions (no sitting repeats another) and the lesson's open weak spots (asked about first). A page
    // inside a lesson takes the lesson's weak spots: that is where its weak answers go.
    const [earlier, weakSpots] = await Promise.all([
        earlierQuestionsOfDoc(userId, doc.id, topicId),
        lesson ? openWeakSpotsOf(userId, [lesson.topicId]).then((m) => m.get(lesson.topicId) ?? []) : Promise.resolve([]),
    ]);
    const request = questionsRequest({ model: aiModel(), material, cycleNumber: 0, earlier, weakSpots, options: testQuestionOptions(settings) });
    const message = await callClaude(userId, withRefusalFallbacks(request), 'test questions');
    await recordAiUsage(userId, 'recall_questions', message);
    let questions: RecallQuestion[];
    try {
        questions = parseQuestionsOutput(responseText(message), settings.count, { choice: settings.answers === 'choice' });
    } catch (err) {
        throw questionsFailure(err);
    }

    // One live app test per doc: the check and the write hold the doc's row (the model call ran outside it).
    const setId = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Doc" WHERE "id" = ${doc.id} FOR UPDATE`;
        const live = await tx.recallSet.findMany({ where: liveTestWhere(userId, doc.id), select: { id: true }, orderBy: { createdAt: 'desc' } });
        // A concurrent start stored its test first: that one is his (this call's usage is recorded).
        if (!input.fresh && live[0]) return live[0].id;
        if (live.length) await tx.recallSet.deleteMany({ where: { id: { in: live.map((s) => s.id) } } });
        const created = await tx.recallSet.create({
            data: {
                userId,
                kind: 'test',
                docId: doc.id,
                topicId,
                subjectId: subject?._id ?? null,
                cycleNumber: 0,
                questions: asJson(questions),
                status: 'ready',
                model: message.model.slice(0, 100),
                settings: asJson(settings),
                passMark: settings.passMark,
                source: 'app',
                createdAt: now,
            },
            select: { id: true },
        });
        return created.id;
    });
    const set = await prisma.recallSet.findUniqueOrThrow({ where: { id: setId }, include: { attempts: true } });
    return serializeRecallSet(set, title, subject);
}

/** DELETE /api/tests/:id: an unfinished test of his that the app started (never a finished one, nor an agent's). */
export async function discardTest(userId: string, setId: string): Promise<{ deleted: true }> {
    const { count } = await prisma.recallSet.deleteMany({ where: { id: setId, userId, kind: { not: 'review' }, source: 'app', finishedAt: null } });
    if (count === 0) throw aiNotFound('There is no unfinished test with this id.');
    return { deleted: true };
}

/**
 * The finish of an app test (finishRecall's branch for kind test). Unanswered questions count as weak; the percent
 * and the verdict use the pass mark kept from the start (Q7); nothing moves (Q9): `review` names the doc's own review
 * due today or earlier, which a passed test offers to mark done. Idempotent: the first outcome stays.
 */
export async function finishTest(userId: string, set: RecallSet, now: Date = new Date()): Promise<RecallOutcome> {
    const passMark = set.passMark ?? effectiveSettings(set.settings).passMark;
    const review = await dueReviewOf(userId, set.topicId, now);
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "RecallSet" WHERE "id" = ${set.id} FOR UPDATE`;
        const current = await tx.recallSet.findUnique({ where: { id: set.id }, select: { outcome: true, attempts: { select: { questionId: true, grade: true } } } });
        if (!current) throw aiNotFound();
        const first = parseStoredOutcome(current.outcome);
        if (first) return first;
        const counts = countGrades(
            parseStoredQuestions(set.questions).map((q) => q.id),
            current.attempts as Array<Pick<RecallAttempt, 'questionId' | 'grade'>>
        );
        const verdict = testVerdict(counts, passMark);
        const result = recallResult(counts);
        const outcome: RecallOutcome = { result, effect: { kind: 'none', nextDay: null }, counts, scorePct: verdict.scorePct, passMark, passed: verdict.passed, review };
        await tx.recallSet.update({
            where: { id: set.id },
            data: { finishedAt: now, result, outcome: asJson(outcome), scorePct: verdict.scorePct, passMark, passed: verdict.passed },
            select: { id: true },
        });
        return outcome;
    });
}

// ─── The app's own exam (stage 6) ───────────────────────────────────────

/** A subject's unfinished app exam (GET /api/tests/summary's `liveExam`). */
const liveExamWhere = (userId: string, subjectId: string) => ({ userId, kind: 'exam' as const, subjectId, finishedAt: null, source: 'app' as const });

/** The path's order: places first (unset last), then creation, then id (as the path and the summary read it). */
const byPath = (a: { sortOrder: number | null; createdAt: Date; id: string }, b: { sortOrder: number | null; createdAt: Date; id: string }): number => {
    const place = (t: { sortOrder: number | null }) => (t.sortOrder === null ? Number.POSITIVE_INFINITY : t.sortOrder);
    return place(a) - place(b) || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1);
};

/** At most `max` characters from the start, at a line's end when one is near. */
function cutTo(text: string, max: number): string {
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    const nl = cut.lastIndexOf('\n');
    return nl > max * 0.8 ? cut.slice(0, nl) : cut;
}

export interface StartExamInput {
    subjectId: string;
    /** The lessons it covers (any of the subject's topics with a doc); left out: the done ones. */
    topicIds?: string[] | undefined;
    /** Start over: a new exam in place of the unfinished one. */
    fresh?: boolean | undefined;
}

/** One of an exam's lessons as its start answers it; `cut`: its notes were cut to its share of EXAM_MATERIAL_MAX. */
export interface ExamLessonJson {
    docId: string;
    title: string;
    cut: boolean;
}

/** POST /api/tests { subjectId }: the set (kind exam), its lessons, and the lessons left out (too little in them). */
export type ExamSetJson = RecallSetJson & { lessons: ExamLessonJson[]; leftOut: string[] };

/** A resumed exam's lessons: its questions' lessons, as they first come (the cut is known only at the start). */
async function lessonsOfSet(questions: readonly RecallQuestion[]): Promise<ExamLessonJson[]> {
    const ids = [...new Set(questions.map((q) => q.docId).filter((d): d is string => !!d))];
    const docs = new Map((await prisma.doc.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } })).map((d) => [d.id, d.title.trim() || 'Untitled']));
    return ids.map((docId) => ({ docId, title: docs.get(docId) ?? 'Untitled', cut: false }));
}

/** §4.6: the subject's last two exams' questions (any scorer), with how he did, so a new exam repeats none. */
async function earlierExamQuestions(userId: string, subjectId: string): Promise<EarlierQuestion[]> {
    const sets = await prisma.recallSet.findMany({
        where: { userId, kind: 'exam', subjectId, status: 'ready' },
        orderBy: { createdAt: 'desc' },
        take: 2,
        select: { questions: true, attempts: { select: { questionId: true, grade: true } } },
    });
    const out: EarlierQuestion[] = [];
    for (const set of sets) {
        const grades = new Map<string, RecallGrade>(set.attempts.map((a) => [a.questionId, a.grade]));
        for (const q of parseStoredQuestions(set.questions)) out.push({ kind: q.kind, prompt: q.prompt, grade: grades.get(q.id) ?? null });
    }
    return out.slice(0, EXAM_EARLIER_MAX);
}

/** §4.6: up to EXAM_WEAK_SPOTS_MAX open weak spots, one lesson at a time in turn (so the first lessons don't take them all). */
function examWeakSpots(byTopic: Map<string, WeakSpotRef[]>, lessons: ReadonlyArray<{ topicId: string }>): ExamWeakSpot[] {
    const lists = lessons.map((l, i) => (byTopic.get(l.topicId) ?? []).map((w) => ({ _id: w._id, text: w.text, lesson: lessonLabel(i) })));
    const out: ExamWeakSpot[] = [];
    for (let round = 0; out.length < EXAM_WEAK_SPOTS_MAX && lists.some((l) => l.length > round); round += 1) {
        for (const list of lists) if (list[round] && out.length < EXAM_WEAK_SPOTS_MAX) out.push(list[round]!);
    }
    return out;
}

/**
 * POST /api/tests { subjectId, topicIds?, fresh? } (QUIZ_TESTS_PLAN §4.6). The subject's unfinished app exam as it
 * stands (he resumes it); otherwise, or with fresh, a new one written now from its lessons: the topics with a doc he
 * can open, in path order, the done ones unless topicIds chooses; a lesson under 150 characters is left out (named in
 * `leftOut`); their notes share EXAM_MATERIAL_MAX (`cut` says which were cut). One call with the subject's settings
 * (the exam's count; auto difficulty is hard). With fresh the old exam goes only when the new one is stored.
 * Errors: 404 not his subject, 422 NOT_ENOUGH_LESSONS (fewer than two lessons with notes), 503 AI_NOT_CONFIGURED,
 * 402 AI_CAP_REACHED, 502 when the model call fails or can't be read.
 */
export async function startExam(userId: string, input: StartExamInput, now: Date = new Date()): Promise<ExamSetJson> {
    const row = await prisma.subject.findFirst({ where: { id: input.subjectId, userId }, select: { id: true, name: true } });
    if (!row) throw aiNotFound();
    const subject = { _id: row.id, name: row.name };
    if (!input.fresh) {
        const live = await prisma.recallSet.findFirst({ where: liveExamWhere(userId, row.id), orderBy: { createdAt: 'desc' }, include: { attempts: true } });
        if (live) return { ...serializeRecallSet(live, row.name, subject), lessons: await lessonsOfSet(parseStoredQuestions(live.questions)), leftOut: [] };
    }

    const topics = await prisma.topic.findMany({
        where: { userId, subjectId: row.id, isArchived: false, docId: { not: null } },
        select: { id: true, title: true, status: true, docId: true, sortOrder: true, createdAt: true, doc: { select: { title: true, trashedAt: true } } },
    });
    topics.sort(byPath);
    const chosen = input.topicIds ? new Set(input.topicIds) : null;
    const picked = topics.filter((t) => t.doc && !t.doc.trashedAt && (chosen ? chosen.has(t.id) : t.status === 'done'));
    const lessons: Array<{ topicId: string; docId: string; title: string; material: RecallMaterial }> = [];
    const leftOut: string[] = [];
    for (const t of picked) {
        const material = await docMaterial(userId, t.docId!);
        if (!material) continue; // he can no longer open it
        const title = t.doc?.title?.trim() || t.title;
        if (!hasEnoughContent(material)) leftOut.push(title);
        else lessons.push({ topicId: t.id, docId: t.docId!, title, material });
    }
    if (lessons.length < 2) throw new AiHttpError(422, 'NOT_ENOUGH_LESSONS', 'An exam needs two lessons with notes. Test the lesson instead.');
    if (!isAiConfigured()) throw aiNotConfigured();
    await assertUnderCap(userId, now);

    const { settings } = await settingsFor(userId, { subjectId: row.id });
    const shares = shareOut(lessons.map((l) => l.material.body.length), EXAM_MATERIAL_MAX);
    const materials = lessons.map((l, i) => ({ ...l.material, body: cutTo(l.material.body, shares[i]!) }));
    const [earlier, weak] = await Promise.all([earlierExamQuestions(userId, row.id), openWeakSpotsOf(userId, lessons.map((l) => l.topicId))]);
    const request = examQuestionsRequest({ model: aiModel(), lessons: materials, subject: row.name, earlier, weakSpots: examWeakSpots(weak, lessons), options: examQuestionOptions(settings) });
    const message = await callClaude(userId, withRefusalFallbacks(request), 'exam questions');
    await recordAiUsage(userId, 'recall_questions', message);
    let questions: RecallQuestion[];
    try {
        questions = parseQuestionsOutput(responseText(message), settings.examCount, { choice: settings.answers === 'choice', lessonIds: lessons.map((l) => l.docId) });
    } catch (err) {
        throw questionsFailure(err);
    }

    // One live app exam per subject: the check and the write hold the subject's row (the model call ran outside it).
    const stored = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Subject" WHERE "id" = ${row.id} FOR UPDATE`;
        const live = await tx.recallSet.findMany({ where: liveExamWhere(userId, row.id), select: { id: true }, orderBy: { createdAt: 'desc' } });
        // A concurrent start stored its exam first: that one is his (this call's usage is recorded).
        if (!input.fresh && live[0]) return { id: live[0].id, mine: false };
        if (live.length) await tx.recallSet.deleteMany({ where: { id: { in: live.map((s) => s.id) } } });
        const created = await tx.recallSet.create({
            data: {
                userId,
                kind: 'exam',
                docId: null,
                topicId: null,
                subjectId: row.id,
                cycleNumber: 0,
                questions: asJson(questions),
                status: 'ready',
                model: message.model.slice(0, 100),
                settings: asJson(settings),
                passMark: settings.passMark,
                source: 'app',
                createdAt: now,
            },
            select: { id: true },
        });
        return { id: created.id, mine: true };
    });
    const set = await prisma.recallSet.findUniqueOrThrow({ where: { id: stored.id }, include: { attempts: true } });
    return {
        ...serializeRecallSet(set, row.name, subject),
        // A concurrent start's exam (not this call's): its own lessons, as a resume reads them.
        lessons: stored.mine ? lessons.map((l, i) => ({ docId: l.docId, title: l.title, cut: shares[i]! < l.material.body.length })) : await lessonsOfSet(parseStoredQuestions(set.questions)),
        leftOut: stored.mine ? leftOut : [],
    };
}

/**
 * The finish of an app exam (finishRecall's branch for kind exam): as a test's (the percent and the verdict against
 * the pass mark kept from the start; unanswered questions weak; nothing moves), plus each lesson's row (in path order)
 * and every answer with its grade, the scorer's words and the quote (Q6: shown only now). `review` is null: an exam is
 * no one doc's. Idempotent: the first outcome stays.
 */
export async function finishExam(userId: string, set: RecallSet, now: Date = new Date()): Promise<RecallOutcome> {
    const passMark = set.passMark ?? effectiveSettings(set.settings).passMark;
    const questions = parseStoredQuestions(set.questions);
    const docIds = [...new Set(questions.map((q) => q.docId).filter((d): d is string => !!d))];
    const [docs, topics] = await Promise.all([
        prisma.doc.findMany({ where: { id: { in: docIds } }, select: { id: true, title: true } }),
        set.subjectId ? prisma.topic.findMany({ where: { userId, subjectId: set.subjectId, docId: { in: docIds } }, select: { id: true, docId: true, sortOrder: true, createdAt: true } }) : Promise.resolve([]),
    ]);
    const titles = new Map(docs.map((d) => [d.id, d.title.trim() || 'Untitled']));
    const place = new Map([...topics].sort(byPath).map((t, i) => [t.docId!, i]));
    const ordered = [...docIds].sort((a, b) => (place.get(a) ?? Number.POSITIVE_INFINITY) - (place.get(b) ?? Number.POSITIVE_INFINITY) || docIds.indexOf(a) - docIds.indexOf(b));
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "RecallSet" WHERE "id" = ${set.id} FOR UPDATE`;
        const current = await tx.recallSet.findUnique({
            where: { id: set.id },
            select: { outcome: true, attempts: { select: { questionId: true, grade: true, feedback: true, quote: true, answer: true, selfMark: true } } },
        });
        if (!current) throw aiNotFound();
        const first = parseStoredOutcome(current.outcome);
        if (first) return first;
        const counts = countGrades(
            questions.map((q) => q.id),
            current.attempts
        );
        const verdict = testVerdict(counts, passMark);
        const result = recallResult(counts);
        const byQuestion = new Map(current.attempts.map((a) => [a.questionId, a]));
        const answers: ExamAnswer[] = questions.map((q) => {
            const a = byQuestion.get(q.id);
            const base: ExamAnswer = {
                questionId: q.id,
                docId: q.docId ?? null,
                answered: !!a,
                answer: a?.answer ?? null,
                grade: a?.grade ?? 'weak',
                feedback: a ? a.feedback : 'Not answered.',
                quote: (a ? a.quote : q.sourceQuote) || null,
            };
            if (!q.options || q.correct === undefined) return base;
            const chosen = a && a.selfMark === null && a.answer !== null ? q.options.indexOf(a.answer) : -1;
            return { ...base, correct: q.correct, choice: chosen >= 0 ? chosen : null };
        });
        const lessons: LessonScore[] = ordered.map((docId) => {
            const c = countGrades(
                questions.filter((q) => q.docId === docId).map((q) => q.id),
                current.attempts
            );
            return { docId, title: titles.get(docId) ?? 'Untitled', counts: c, scorePct: scorePct(c) };
        });
        const outcome: RecallOutcome = { result, effect: { kind: 'none', nextDay: null }, counts, scorePct: verdict.scorePct, passMark, passed: verdict.passed, review: null, lessons, answers };
        await tx.recallSet.update({
            where: { id: set.id },
            data: { finishedAt: now, result, outcome: asJson(outcome), scorePct: verdict.scorePct, passMark, passed: verdict.passed },
            select: { id: true },
        });
        return outcome;
    });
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
