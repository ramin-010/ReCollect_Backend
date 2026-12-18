// Recall mode JSON (recollect/lib/api/recallApi.ts): RecallSet and RecallAttempt rows → the API.
// A question's answerKey never leaves the server; its sourceQuote only as a self-mark's quote. A multiple-choice
// question's options go out with it; the right one's position (`correct`) only with an answer to it.
import type { RecallAttempt, RecallGrade, RecallSet } from '@prisma/client';
import { parseStoredQuestions, type RecallKind, type RecallQuestion } from '../../services/recall/output';

export interface RecallAttemptJson {
    questionId: string;
    grade: RecallGrade;
    feedback: string;
    quote: string | null;
    selfMarked: boolean;
    /** QUIZ_TESTS_PLAN §4.3, an answered multiple-choice question only: the right option's position (0 to 3). */
    correct?: number;
    /** The option chosen (null: "Didn't know", or a typed answer that is none of them). */
    choice?: number | null;
}

/**
 * QUIZ_TESTS_PLAN §4.6 (Q6): an exam's answer, stored and not shown. Only which question it answers: its grade, the
 * scorer's words, the quote and the right option come with the exam's finish.
 */
export interface HeldAnswerJson {
    questionId: string;
    held: true;
}

export interface RecallSetJson {
    id: string;
    revisionId: string;
    /** null for a capture's review. */
    docId: string | null;
    docTitle: string;
    cycleNumber: number;
    /** `options`: a multiple-choice question's four answers (QUIZ_TESTS_PLAN stage 5); absent on a typed one. */
    questions: Array<{ id: string; kind: RecallKind; prompt: string; options?: string[] }>;
    /** An exam's are held (its grades come with the finish). */
    attempts: Array<RecallAttemptJson | HeldAnswerJson>;
    finishedAt: Date | null;
    /** QUIZ_TESTS_PLAN §4.3: a review, a test or an exam (the wire format only grows: an old app reads a review). */
    kind: 'review' | 'test' | 'exam';
    /** Typed, or multiple choice when any of its questions has options (a question can always fall back to typed). */
    answers: 'typed' | 'choice';
    /** When an answer's grade shows: after each (a review, a test) or at the end (an exam, Q6). */
    feedback: 'each' | 'end';
    /** A test's or an exam's pass mark, kept from its start; null for a review. */
    passMark: number | null;
    /** The subject whose quiz settings a test or an exam follows (null: none, or a review). */
    subject: { _id: string; name: string } | null;
}

export function serializeRecallAttempt(
    a: Pick<RecallAttempt, 'questionId' | 'grade' | 'feedback' | 'quote' | 'selfMark' | 'answer'>,
    question?: RecallQuestion
): RecallAttemptJson {
    const json: RecallAttemptJson = { questionId: a.questionId, grade: a.grade, feedback: a.feedback, quote: a.quote || null, selfMarked: a.selfMark !== null };
    if (!question?.options || question.correct === undefined) return json;
    const chosen = a.selfMark === null && a.answer !== null ? question.options.indexOf(a.answer) : -1;
    return { ...json, correct: question.correct, choice: chosen >= 0 ? chosen : null };
}

export function serializeRecallSet(set: RecallSet & { attempts: RecallAttempt[] }, docTitle: string, subject: { _id: string; name: string } | null = null): RecallSetJson {
    const questions = parseStoredQuestions(set.questions);
    const byId = new Map(questions.map((q) => [q.id, q]));
    const order = new Map(questions.map((q, i) => [q.id, i]));
    const answered = set.attempts.filter((a) => order.has(a.questionId)).sort((a, b) => (order.get(a.questionId) ?? 0) - (order.get(b.questionId) ?? 0));
    // An exam never passes the question (its right option) nor the grade before the end: held, by question only.
    const attempts = set.kind === 'exam' ? answered.map((a): HeldAnswerJson => ({ questionId: a.questionId, held: true })) : answered.map((a) => serializeRecallAttempt(a, byId.get(a.questionId)));
    return {
        id: set.id,
        // QUIZ_TESTS_PLAN Q12: still a string on the wire; a review always has its revision.
        revisionId: set.revisionId ?? '',
        docId: set.docId,
        docTitle,
        cycleNumber: set.cycleNumber,
        questions: questions.map(({ id, kind, prompt, options }) => (options ? { id, kind, prompt, options } : { id, kind, prompt })),
        attempts,
        finishedAt: set.finishedAt,
        kind: set.kind,
        answers: questions.some((q) => q.options) ? 'choice' : 'typed',
        feedback: set.kind === 'exam' ? 'end' : 'each',
        passMark: set.kind === 'review' ? null : set.passMark,
        subject,
    };
}
