// QUIZ_TESTS_PLAN §5.3 (stage 3): reading tests and exams, for the app and for agents (token `read`).
//
//   GET /api/tests?docId=             a doc's tests (the last 10), its quiz settings, a live app test, a due review
//   GET /api/tests/summary?subjectId= a subject's lessons with their latest test, "N of M passed", its last exams
//
// Q10: these words are their own ("passed", "not passed yet"); "mastered" keeps its meaning (the reviews are done).
// Q11: a lesson's latest test is its state. Every sitting stays in the history.
import type { RecallGrade, RecallSource, TopicStatus } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { notFound } from '../learning/http';
import { findAccessibleDoc } from '../docs/docs.service';
import { LIVE_REVIEWS, loadLearningContext, toDbDay } from '../learningDb/common';
import { settingsFor } from './material';
import { countGrades, parseStoredOutcome, type RecallCounts } from './outcome';
import { parseStoredQuestions } from './output';
import { MIN_CONTENT_CHARS } from './prompts';
import type { QuizSettings } from './quizSettings';
import { latestTestsByDoc, NEWEST_FIRST, type LatestTest } from './latestTests';

export const DOC_TESTS_MAX = 10;
export const TOPIC_TESTS_MAX = 5;
export const SUMMARY_EXAMS_MAX = 5;

/** One finished test or exam, as the readers list it. */
export interface TestJson {
    id: string;
    kind: 'test' | 'exam';
    at: string;
    scorePct: number;
    passed: boolean;
    passMark: number;
    counts: RecallCounts;
    questions: number;
    source: RecallSource;
    /** The agent that asked and scored it (source agent); null when Kaaga did. */
    agentName: string | null;
    /** The questions answered partly or wrongly, with the scorer's words. */
    missed: Array<{ question: string; grade: 'partial' | 'weak'; feedback: string }>;
}

const TEST_SELECT = {
    id: true,
    kind: true,
    finishedAt: true,
    scorePct: true,
    passed: true,
    passMark: true,
    source: true,
    agentName: true,
    questions: true,
    outcome: true,
    attempts: { select: { questionId: true, grade: true, feedback: true } },
} as const;

type TestRow = {
    id: string;
    kind: string;
    finishedAt: Date | null;
    scorePct: number | null;
    passed: boolean | null;
    passMark: number | null;
    source: RecallSource;
    agentName: string | null;
    questions: unknown;
    outcome: unknown;
    attempts: Array<{ questionId: string; grade: RecallGrade; feedback: string }>;
};

export function testJson(row: TestRow): TestJson {
    const questions = parseStoredQuestions(row.questions);
    const prompt = new Map(questions.map((q) => [q.id, q.prompt]));
    const counts = parseStoredOutcome(row.outcome)?.counts ?? countGrades(questions.map((q) => q.id), row.attempts);
    // Stage 4: an app test's question left unanswered counts as weak (countGrades), so it is missed too.
    const answered = new Set(row.attempts.map((a) => a.questionId));
    const unanswered = questions.filter((q) => !answered.has(q.id)).map((q) => ({ questionId: q.id, grade: 'weak' as const, feedback: 'Not answered.' }));
    return {
        id: row.id,
        kind: row.kind === 'exam' ? 'exam' : 'test',
        at: row.finishedAt!.toISOString(),
        scorePct: row.scorePct ?? 0,
        passed: row.passed === true,
        passMark: row.passMark ?? 0,
        counts,
        questions: questions.length,
        source: row.source,
        agentName: row.source === 'agent' ? row.agentName : null,
        missed: [...row.attempts, ...unanswered]
            .filter((a): a is typeof a & { grade: 'partial' | 'weak' } => a.grade !== 'strong')
            .sort((a, b) => order(a.questionId) - order(b.questionId))
            .map((a) => ({ question: prompt.get(a.questionId) ?? '(question not kept)', grade: a.grade, feedback: a.feedback })),
    };
}

/** q1, q2, … q10 in their own order. */
const order = (id: string): number => Number(/\d+$/.exec(id)?.[0] ?? 0);

/** A doc's finished tests, newest first (the readers' common query). */
export async function testsOfDoc(userId: string, docId: string, take: number): Promise<TestJson[]> {
    const rows = await prisma.recallSet.findMany({
        where: { userId, kind: 'test', docId, finishedAt: { not: null }, scorePct: { not: null } },
        orderBy: [...NEWEST_FIRST],
        take,
        select: TEST_SELECT,
    });
    return rows.map(testJson);
}

/** Q9: the doc's own earliest pending review due today or earlier (a passed test offers to mark it done). */
export async function dueReviewOf(userId: string, topicId: string | null, now: Date = new Date()): Promise<{ revisionId: string } | null> {
    if (!topicId) return null;
    const { today } = await loadLearningContext(userId, now);
    const rev = await prisma.revision.findFirst({
        where: { userId, topicId, status: 'pending', scheduledFor: { lte: toDbDay(today) }, AND: [LIVE_REVIEWS] },
        orderBy: [{ scheduledFor: 'asc' }, { cycleNumber: 'asc' }],
        select: { id: true },
    });
    return rev ? { revisionId: rev.id } : null;
}

export interface DocTestsJson {
    doc: { _id: string; title: string };
    /** The subject whose settings apply (null: none, so the defaults). */
    subject: { _id: string; name: string } | null;
    settings: QuizSettings;
    tests: TestJson[];
    /** An unfinished test of this doc in the app (stage 4 resumes it), or null. */
    live: string | null;
    review: { revisionId: string } | null;
    /** Stage 4 (§7.3): the app offers "Take a test": his own doc, not in the trash, with enough text. */
    canTest: boolean;
}

/**
 * Whether a doc has enough to test (§7.3's rule; the start's 422 NO_CONTENT has the last word), read without opening
 * its Yjs state: its search words (Doc.searchText) at MIN_CONTENT_CHARS or more, or not written yet, or pages inside
 * it (a lesson's pages are tested with it).
 */
async function enoughToTest(docId: string): Promise<boolean> {
    const rows = await prisma.$queryRaw<Array<{ n: number | null; pages: boolean }>>`
        SELECT char_length(d."searchText") AS "n",
               EXISTS (SELECT 1 FROM "Doc" p WHERE p."parentId" = d."id" AND p."trashedAt" IS NULL) AS "pages"
        FROM "Doc" d WHERE d."id" = ${docId}`;
    const row = rows[0];
    if (!row) return false;
    return row.n === null || Number(row.n) >= MIN_CONTENT_CHARS || row.pages === true;
}

/** GET /api/tests?docId= */
export async function docTests(userId: string, docId: string, now: Date = new Date()): Promise<DocTestsJson> {
    const doc = await findAccessibleDoc(docId, userId);
    if (!doc) throw notFound();
    const own = doc.userId === userId && !doc.trashedAt;
    const [quiz, tests, live, topic, enough] = await Promise.all([
        settingsFor(userId, { docId }),
        testsOfDoc(userId, docId, DOC_TESTS_MAX),
        prisma.recallSet.findFirst({ where: { userId, kind: 'test', docId, finishedAt: null, source: 'app' }, orderBy: { createdAt: 'desc' }, select: { id: true } }),
        prisma.topic.findFirst({ where: { userId, docId }, select: { id: true } }),
        own ? enoughToTest(docId) : Promise.resolve(false),
    ]);
    return {
        doc: { _id: doc.id, title: doc.title },
        subject: quiz.subjectId && quiz.subject !== null ? { _id: quiz.subjectId, name: quiz.subject } : null,
        settings: quiz.settings,
        tests,
        live: live?.id ?? null,
        review: await dueReviewOf(userId, topic?.id ?? null, now),
        canTest: own && enough,
    };
}

export interface SummaryLessonJson {
    topicId: string;
    docId: string;
    title: string;
    status: TopicStatus;
    latest: LatestTest | null;
}

export interface TestSummaryJson {
    subject: { _id: string; name: string };
    settings: QuizSettings;
    /** The subject's lessons (topics with a doc) in path order, each with its latest test. */
    lessons: SummaryLessonJson[];
    /** Lessons whose latest test passed. */
    passed: number;
    /** Lessons a test is for: done or in progress, or tested already (so "N of M" never reads 3 of 2). */
    testable: number;
    exams: Array<Pick<TestJson, 'id' | 'at' | 'scorePct' | 'passed' | 'passMark' | 'questions' | 'source' | 'agentName'>>;
    /** Stage 6: an unfinished exam of this subject in the app (the exam step offers to continue it), or null. */
    liveExam: string | null;
}

/** GET /api/tests/summary?subjectId= */
export async function testSummary(userId: string, subjectId: string): Promise<TestSummaryJson> {
    const subject = await prisma.subject.findFirst({ where: { id: subjectId, userId }, select: { id: true, name: true } });
    if (!subject) throw notFound();
    const [quiz, topics, exams, liveExam] = await Promise.all([
        settingsFor(userId, { subjectId: subject.id }),
        prisma.topic.findMany({
            where: { userId, subjectId: subject.id, isArchived: false, docId: { not: null } },
            select: { id: true, title: true, status: true, docId: true, sortOrder: true, createdAt: true, doc: { select: { title: true } } },
        }),
        prisma.recallSet.findMany({
            where: { userId, kind: 'exam', subjectId: subject.id, finishedAt: { not: null }, scorePct: { not: null } },
            orderBy: [...NEWEST_FIRST],
            take: SUMMARY_EXAMS_MAX,
            select: TEST_SELECT,
        }),
        prisma.recallSet.findFirst({ where: { userId, kind: 'exam', subjectId: subject.id, finishedAt: null, source: 'app' }, orderBy: { createdAt: 'desc' }, select: { id: true } }),
    ]);
    // The path's order: places first (unset last), then creation, then id.
    const place = (t: { sortOrder: number | null }) => (t.sortOrder === null ? Number.POSITIVE_INFINITY : t.sortOrder);
    topics.sort((a, b) => place(a) - place(b) || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1));
    const latest = await latestTestsByDoc(userId, topics.map((t) => t.docId!));
    const lessons = topics.map((t) => ({ topicId: t.id, docId: t.docId!, title: t.doc?.title || t.title, status: t.status, latest: latest.get(t.docId!) ?? null }));
    return {
        subject: { _id: subject.id, name: subject.name },
        settings: quiz.settings,
        lessons,
        passed: lessons.filter((l) => l.latest?.passed).length,
        testable: lessons.filter((l) => l.status === 'done' || l.status === 'in_progress' || l.latest).length,
        exams: exams.map((row) => {
            const t = testJson(row);
            return { id: t.id, at: t.at, scorePct: t.scorePct, passed: t.passed, passMark: t.passMark, questions: t.questions, source: t.source, agentName: t.agentName };
        }),
        liveExam: liveExam?.id ?? null,
    };
}
