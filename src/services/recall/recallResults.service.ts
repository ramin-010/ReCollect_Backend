// A topic's Recall results for agents and the manager (MANAGER_AND_DOCS_PLAN §3.3 get_recall): the
// finished question sets (newest first) with each answer's grade, the questions he got wrong or
// half right with the grader's words, and the topic's open weak spots. So a chat can quiz him on
// exactly what he misses. Never the answer keys. QUIZ_TESTS_PLAN §5.3 (stage 2): also the quiz settings the topic's
// quizzes follow (its subject's six values, effective) and that subject, so a chat asks as many and as hard as set.
// Stage 3: `sets` are review sittings only (kind review), and `tests` lists the lesson's last tests beside them.
//
//   GET /api/topics/:id/recall   read   (a topic id, or ?by=doc with the doc's id)
import { prisma } from '../../db/prisma';
import { notFound } from '../learning/http';
import { settingsFor } from './material';
import type { QuizSettings } from './quizSettings';
import { TOPIC_TESTS_MAX, testsOfDoc, type TestJson } from './testResults.service';

const SETS_MAX = 5;

export interface RecallResultsJson {
    topic: { _id: string; title: string; docId: string | null };
    /** The subject whose settings these are (null: none, so the defaults). */
    subject: { _id: string; name: string } | null;
    settings: QuizSettings;
    /** The lesson's last tests, newest first (none when the topic has no doc). */
    tests: TestJson[];
    sets: Array<{
        finishedAt: string;
        cycle: number;
        result: 'strong' | 'partial' | 'weak' | null;
        counts: { strong: number; partial: number; weak: number };
        missed: Array<{ question: string; grade: 'partial' | 'weak'; feedback: string }>;
    }>;
    weakSpots: Array<{ _id: string; text: string; source: string }>;
}

interface Question {
    id: string;
    prompt: string;
}

export async function recallResults(userId: string, id: string, by: 'topic' | 'doc' = 'topic'): Promise<RecallResultsJson> {
    const topic = await prisma.topic.findFirst({
        where: by === 'doc' ? { userId, docId: id } : { userId, id },
        select: { id: true, title: true, docId: true, subjectId: true, doc: { select: { title: true } } },
    });
    if (!topic) throw notFound();
    const [quiz, tests, sets, spots] = await Promise.all([
        settingsFor(userId, { subjectId: topic.subjectId }),
        topic.docId ? testsOfDoc(userId, topic.docId, TOPIC_TESTS_MAX) : Promise.resolve([]),
        prisma.recallSet.findMany({
            where: { userId, kind: 'review', finishedAt: { not: null }, revision: { topicId: topic.id } },
            orderBy: { finishedAt: 'desc' },
            take: SETS_MAX,
            select: { finishedAt: true, cycleNumber: true, result: true, questions: true, attempts: { select: { questionId: true, grade: true, feedback: true } } },
        }),
        prisma.weakSpot.findMany({ where: { userId, topicId: topic.id, status: 'open' }, orderBy: { createdAt: 'asc' }, select: { id: true, text: true, source: true } }),
    ]);
    return {
        topic: { _id: topic.id, title: topic.doc?.title || topic.title, docId: topic.docId },
        subject: quiz.subjectId && quiz.subject !== null ? { _id: quiz.subjectId, name: quiz.subject } : null,
        settings: quiz.settings,
        tests,
        sets: sets.map((s) => {
            const questions = (Array.isArray(s.questions) ? s.questions : []) as unknown as Question[];
            const prompt = new Map(questions.map((q) => [q.id, q.prompt]));
            const counts = { strong: 0, partial: 0, weak: 0 };
            for (const a of s.attempts) counts[a.grade] += 1;
            return {
                finishedAt: s.finishedAt!.toISOString(),
                cycle: s.cycleNumber,
                result: s.result,
                counts,
                missed: s.attempts
                    .filter((a): a is typeof a & { grade: 'partial' | 'weak' } => a.grade !== 'strong')
                    .map((a) => ({ question: prompt.get(a.questionId) ?? '(question not kept)', grade: a.grade, feedback: a.feedback })),
            };
        }),
        weakSpots: spots.map((w) => ({ _id: w.id, text: w.text, source: w.source })),
    };
}
