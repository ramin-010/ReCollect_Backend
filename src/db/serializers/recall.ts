// Recall mode JSON (recollect/lib/api/recallApi.ts): RecallSet and RecallAttempt rows → the API.
// A question's answerKey never leaves the server; its sourceQuote only as a self-mark's quote.
import type { RecallAttempt, RecallGrade, RecallSet } from '@prisma/client';
import { parseStoredQuestions, type RecallKind } from '../../services/recall/output';

export interface RecallAttemptJson {
    questionId: string;
    grade: RecallGrade;
    feedback: string;
    quote: string | null;
    selfMarked: boolean;
}

export interface RecallSetJson {
    id: string;
    revisionId: string;
    /** null for a capture's review. */
    docId: string | null;
    docTitle: string;
    cycleNumber: number;
    questions: Array<{ id: string; kind: RecallKind; prompt: string }>;
    attempts: RecallAttemptJson[];
    finishedAt: Date | null;
    /** QUIZ_TESTS_PLAN §4.3: a review, a test or an exam (the wire format only grows: an old app reads a review). */
    kind: 'review' | 'test' | 'exam';
    /** When an answer's grade shows: after each (a review, a test) or at the end (an exam, Q6). */
    feedback: 'each' | 'end';
    /** A test's or an exam's pass mark, kept from its start; null for a review. */
    passMark: number | null;
    /** The subject whose quiz settings a test or an exam follows (null: none, or a review). */
    subject: { _id: string; name: string } | null;
}

export function serializeRecallAttempt(a: Pick<RecallAttempt, 'questionId' | 'grade' | 'feedback' | 'quote' | 'selfMark'>): RecallAttemptJson {
    return { questionId: a.questionId, grade: a.grade, feedback: a.feedback, quote: a.quote || null, selfMarked: a.selfMark !== null };
}

export function serializeRecallSet(set: RecallSet & { attempts: RecallAttempt[] }, docTitle: string, subject: { _id: string; name: string } | null = null): RecallSetJson {
    const questions = parseStoredQuestions(set.questions);
    const order = new Map(questions.map((q, i) => [q.id, i]));
    const attempts = set.attempts
        .filter((a) => order.has(a.questionId))
        .sort((a, b) => (order.get(a.questionId) ?? 0) - (order.get(b.questionId) ?? 0))
        .map(serializeRecallAttempt);
    return {
        id: set.id,
        // QUIZ_TESTS_PLAN Q12: still a string on the wire; a review always has its revision.
        revisionId: set.revisionId ?? '',
        docId: set.docId,
        docTitle,
        cycleNumber: set.cycleNumber,
        questions: questions.map(({ id, kind, prompt }) => ({ id, kind, prompt })),
        attempts,
        finishedAt: set.finishedAt,
        kind: set.kind,
        feedback: set.kind === 'exam' ? 'end' : 'each',
        passMark: set.kind === 'review' ? null : set.passMark,
        subject,
    };
}
