// A finished review's result and what it does to the schedule (pure).
//
//   strong  every answer strong or almost: ≥ ceil(¾·n) strong and no weak → the next cycle
//   weak    at least half weak: ≥ ceil(n/2) weak                          → back tomorrow
//   partial anything else                                                → the same review in 2 days
// Unanswered questions count as weak. The service applies the effect with the existing revision
// services (complete / reschedule), so streaks and history stay right.
//
// QUIZ_TESTS_PLAN §4.4 (Q7): a test's or an exam's score is a percent worked out here, never by a model: a strong
// answer counts 1, a partial ½, a weak or unanswered one 0, rounded to a whole percent; passed = that percent at or
// above the pass mark of the time. A test or an exam moves nothing (effect 'none').
import type { DayString } from '../learning';
import type { RecallGradeValue } from './output';

export type RecallCounts = Record<RecallGradeValue, number>;

export type RecallEffectKind = 'advanced' | 'repeat' | 'tomorrow' | 'mastered' | 'none';

export interface RecallEffect {
    kind: RecallEffectKind;
    /** When the item comes back (null once mastered, and for a test or an exam). */
    nextDay: DayString | null;
}

/** An exam's result per lesson (QUIZ_TESTS_PLAN §4.6). */
export interface LessonScore {
    docId: string;
    title: string;
    counts: RecallCounts;
    scorePct: number;
}

/**
 * QUIZ_TESTS_PLAN §4.6: an exam's answer, shown at its end (Q6). `answer` is what he typed or chose (null: "Didn't
 * know", or not answered); `correct` and `choice` only on a multiple-choice question.
 */
export interface ExamAnswer {
    questionId: string;
    /** The question's lesson (null: none was named). */
    docId: string | null;
    answered: boolean;
    answer: string | null;
    /** A question left unanswered counts as weak. */
    grade: RecallGradeValue;
    feedback: string;
    quote: string | null;
    correct?: number;
    choice?: number | null;
}

/** POST /api/recall/sets/:id/finish */
export interface RecallOutcome {
    result: RecallGradeValue;
    effect: RecallEffect;
    counts: RecallCounts;
    /** A test or an exam (QUIZ_TESTS_PLAN §4.5-4.7): the percent, the pass mark of the time and the verdict. */
    scorePct?: number;
    passMark?: number;
    passed?: boolean;
    /** Q9: the lesson's earliest pending review due today or earlier, which a passed test offers to mark done. */
    review?: { revisionId: string } | null;
    lessons?: LessonScore[];
    /** An exam: every question's answer, its grade and the scorer's words (the grades show only now). */
    answers?: ExamAnswer[];
}

/** Q7: round(100 · (strong + partial / 2) / n), in whole numbers (so no float lands a half on the wrong side); 0 when n is 0. */
export function scorePct(counts: RecallCounts): number {
    const n = counts.strong + counts.partial + counts.weak;
    if (n <= 0) return 0;
    return Math.round((100 * (2 * counts.strong + counts.partial)) / (2 * n));
}

/** Q7: the percent and whether it reaches the pass mark (judged on the rounded percent, the one shown). */
export function testVerdict(counts: RecallCounts, passMark: number): { scorePct: number; passed: boolean } {
    const pct = scorePct(counts);
    return { scorePct: pct, passed: pct >= passMark };
}

/** Days until a partial / weak review comes back. */
export const AGAIN_IN_DAYS = { partial: 2, weak: 1 } as const;

/** One grade per question; a question without an attempt is weak. */
export function countGrades(questionIds: readonly string[], attempts: ReadonlyArray<{ questionId: string; grade: RecallGradeValue }>): RecallCounts {
    const byQuestion = new Map(attempts.map((a) => [a.questionId, a.grade]));
    const counts: RecallCounts = { strong: 0, partial: 0, weak: 0 };
    for (const id of questionIds) counts[byQuestion.get(id) ?? 'weak'] += 1;
    return counts;
}

export function recallResult(counts: RecallCounts): RecallGradeValue {
    const n = counts.strong + counts.partial + counts.weak;
    if (n === 0) return 'weak';
    if (counts.strong >= Math.ceil(0.75 * n) && counts.weak === 0) return 'strong';
    if (counts.weak >= Math.ceil(n / 2)) return 'weak';
    return 'partial';
}

/** The effect a result asks for before it is applied (strong may turn out to be `mastered`). */
export function intendedEffect(result: RecallGradeValue): Exclude<RecallEffectKind, 'mastered'> {
    return result === 'strong' ? 'advanced' : result === 'partial' ? 'repeat' : 'tomorrow';
}

const GRADES: readonly RecallGradeValue[] = ['strong', 'partial', 'weak'];
const EFFECTS: readonly RecallEffectKind[] = ['advanced', 'repeat', 'tomorrow', 'mastered', 'none'];

const countsOf = (value: unknown): RecallCounts | null => {
    if (!value || typeof value !== 'object') return null;
    const c = value as Record<string, unknown>;
    if (!GRADES.every((g) => Number.isInteger(c[g]))) return null;
    return { strong: c.strong as number, partial: c.partial as number, weak: c.weak as number };
};

/** RecallSet.outcome as stored by finish, or null when missing or malformed. A test's fields come back when valid. */
export function parseStoredOutcome(value: unknown): RecallOutcome | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const v = value as Record<string, unknown>;
    const effect = v.effect as Record<string, unknown> | undefined;
    const counts = countsOf(v.counts);
    if (!GRADES.includes(v.result as RecallGradeValue) || !effect || !counts) return null;
    if (!EFFECTS.includes(effect.kind as RecallEffectKind)) return null;
    if (effect.nextDay !== null && typeof effect.nextDay !== 'string') return null;
    const out: RecallOutcome = {
        result: v.result as RecallGradeValue,
        effect: { kind: effect.kind as RecallEffectKind, nextDay: (effect.nextDay as DayString | null) ?? null },
        counts,
    };
    if (Number.isInteger(v.scorePct)) out.scorePct = v.scorePct as number;
    if (Number.isInteger(v.passMark)) out.passMark = v.passMark as number;
    if (typeof v.passed === 'boolean') out.passed = v.passed;
    const review = v.review as Record<string, unknown> | null | undefined;
    if (review === null) out.review = null;
    else if (review && typeof review.revisionId === 'string') out.review = { revisionId: review.revisionId };
    if (Array.isArray(v.lessons)) {
        out.lessons = (v.lessons as Array<Record<string, unknown>>).flatMap((l) => {
            const c = countsOf(l?.counts);
            return l && typeof l.docId === 'string' && typeof l.title === 'string' && c && Number.isInteger(l.scorePct) ? [{ docId: l.docId, title: l.title, counts: c, scorePct: l.scorePct as number }] : [];
        });
    }
    if (Array.isArray(v.answers)) out.answers = (v.answers as unknown[]).flatMap((a) => examAnswerOf(a) ?? []);
    return out;
}

/** A stored exam answer, or null when malformed. */
function examAnswerOf(value: unknown): ExamAnswer | null {
    if (!value || typeof value !== 'object') return null;
    const a = value as Record<string, unknown>;
    if (typeof a.questionId !== 'string' || !GRADES.includes(a.grade as RecallGradeValue) || typeof a.answered !== 'boolean') return null;
    const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    const out: ExamAnswer = {
        questionId: a.questionId,
        docId: text(a.docId),
        answered: a.answered,
        answer: text(a.answer),
        grade: a.grade as RecallGradeValue,
        feedback: text(a.feedback) ?? '',
        quote: text(a.quote),
    };
    if (Number.isInteger(a.correct)) out.correct = a.correct as number;
    if (a.choice === null || Number.isInteger(a.choice)) out.choice = a.choice as number | null;
    return out;
}
