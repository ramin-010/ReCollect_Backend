// QUIZ_TESTS_PLAN §4.1 (12-18): a subject's quiz settings (pure: no DB, no network).
//
// Subject.quizSettings stores only the values that differ from the defaults; null means every default. The effective
// six values are the defaults with the stored ones on top. Every quiz of the subject follows them: the review quiz
// (count, difficulty and kind of question; stage 1; typed or multiple choice, stage 5), the test, and in later stages
// the exam; a chat's own test is told them.
// With nothing set a review quiz is exactly what it was before the settings (3 to 5 questions, depth by review number,
// typed answers).
import { z } from 'zod';
import type { QuestionOptions } from './prompts';

export const QUIZ_DIFFICULTIES = ['auto', 'easy', 'medium', 'hard'] as const;
export const QUIZ_FOCUSES = ['mixed', 'concepts', 'applied'] as const;
export const QUIZ_ANSWERS = ['typed', 'choice'] as const;

export type QuizDifficulty = (typeof QUIZ_DIFFICULTIES)[number];
export type QuizFocus = (typeof QUIZ_FOCUSES)[number];
export type QuizAnswers = (typeof QUIZ_ANSWERS)[number];

export interface QuizSettings {
    /** Questions in a quiz or a test: 3..15. */
    count: number;
    /** Questions in an exam: 5..30. */
    examCount: number;
    difficulty: QuizDifficulty;
    focus: QuizFocus;
    answers: QuizAnswers;
    /** The percent a test or an exam must reach: 50..100. */
    passMark: number;
}

export const QUIZ_LIMITS = {
    count: { min: 3, max: 15 },
    examCount: { min: 5, max: 30 },
    passMark: { min: 50, max: 100 },
} as const;

export const QUIZ_DEFAULTS: Readonly<QuizSettings> = Object.freeze({ count: 5, examCount: 15, difficulty: 'auto', focus: 'mixed', answers: 'typed', passMark: 70 });

const NUMBER_KEYS = ['count', 'examCount', 'passMark'] as const;
const KEYS = ['count', 'examCount', 'difficulty', 'focus', 'answers', 'passMark'] as const;

const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): value is T => typeof value === 'string' && (allowed as readonly string[]).includes(value);

/** Stored JSON → only the valid keys: numbers rounded and clamped to their range, unknown words dropped. */
export function parseQuizSettings(value: unknown): Partial<QuizSettings> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const v = value as Record<string, unknown>;
    const out: Partial<QuizSettings> = {};
    for (const key of NUMBER_KEYS) {
        const n = v[key];
        if (typeof n === 'number' && Number.isFinite(n)) out[key] = Math.min(Math.max(Math.round(n), QUIZ_LIMITS[key].min), QUIZ_LIMITS[key].max);
    }
    if (oneOf(v['difficulty'], QUIZ_DIFFICULTIES)) out.difficulty = v['difficulty'];
    if (oneOf(v['focus'], QUIZ_FOCUSES)) out.focus = v['focus'];
    if (oneOf(v['answers'], QUIZ_ANSWERS)) out.answers = v['answers'];
    return out;
}

/** The defaults with the stored values on top. */
export function effectiveSettings(stored: unknown): QuizSettings {
    return { ...QUIZ_DEFAULTS, ...parseQuizSettings(stored) };
}

export function isDefault(s: QuizSettings): boolean {
    return sameSettings(s, QUIZ_DEFAULTS);
}

/** All six values equal (two stored values that read the same are the same settings). */
export function sameSettings(a: QuizSettings, b: QuizSettings): boolean {
    return KEYS.every((k) => a[k] === b[k]);
}

/** What the app and agents send: every key optional, whole numbers within the ranges, nothing else. */
export const zQuizSettingsPatch = z.strictObject({
    count: z.number().int().min(QUIZ_LIMITS.count.min).max(QUIZ_LIMITS.count.max).optional(),
    examCount: z.number().int().min(QUIZ_LIMITS.examCount.min).max(QUIZ_LIMITS.examCount.max).optional(),
    difficulty: z.enum(QUIZ_DIFFICULTIES).optional(),
    focus: z.enum(QUIZ_FOCUSES).optional(),
    answers: z.enum(QUIZ_ANSWERS).optional(),
    passMark: z.number().int().min(QUIZ_LIMITS.passMark.min).max(QUIZ_LIMITS.passMark.max).optional(),
});
export type QuizSettingsPatch = z.infer<typeof zQuizSettingsPatch>;

/**
 * What Subject.quizSettings becomes after a patch: the patch merged into the stored value, every key equal to its
 * default dropped, and null when nothing is left (null again means "all defaults"). A null patch resets.
 */
export function mergeQuizSettings(stored: unknown, patch: QuizSettingsPatch | null): Partial<QuizSettings> | null {
    if (patch === null) return null;
    const merged: Record<string, unknown> = { ...parseQuizSettings(stored) };
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) merged[k] = v;
    const full = effectiveSettings(merged);
    const out: Partial<QuizSettings> = {};
    for (const k of KEYS) if (full[k] !== QUIZ_DEFAULTS[k]) (out as Record<string, unknown>)[k] = full[k];
    return Object.keys(out).length ? out : null;
}

/**
 * §4.3: what a review quiz's request says. Only what differs from the defaults, so with every default the request is
 * the one of before the settings ("3 to 5" questions, depth by review number). Auto difficulty in a review: no line.
 */
export function reviewQuestionOptions(s: QuizSettings): QuestionOptions {
    return {
        ...(s.count !== QUIZ_DEFAULTS.count ? { count: s.count } : {}),
        ...(s.difficulty !== 'auto' ? { difficulty: s.difficulty } : {}),
        ...(s.focus !== 'mixed' ? { focus: s.focus } : {}),
        ...(s.answers === 'choice' ? { answers: 'choice' as const } : {}),
    };
}

/**
 * §4.5, Q4: what a test's request says. Always the number and a difficulty (auto is medium for a test), the kind of
 * question when it isn't mixed, multiple choice when set, and that it is a test (its own first line in place of the
 * review number).
 */
export function testQuestionOptions(s: QuizSettings): QuestionOptions {
    return {
        sitting: 'test',
        count: s.count,
        difficulty: s.difficulty === 'auto' ? 'medium' : s.difficulty,
        ...(s.focus !== 'mixed' ? { focus: s.focus } : {}),
        ...(s.answers === 'choice' ? { answers: 'choice' as const } : {}),
    };
}

/**
 * §4.6, Q4: what an exam's request says (its own task names the subject and the lessons). Always the exam's number and
 * a difficulty (auto is hard for an exam), the kind of question when it isn't mixed, multiple choice when set.
 */
export function examQuestionOptions(s: QuizSettings): QuestionOptions {
    return {
        count: s.examCount,
        difficulty: s.difficulty === 'auto' ? 'hard' : s.difficulty,
        ...(s.focus !== 'mixed' ? { focus: s.focus } : {}),
        ...(s.answers === 'choice' ? { answers: 'choice' as const } : {}),
    };
}

/**
 * §4.3, a set written before the settings changed: whether two snapshots write the same review quiz. Only what shapes
 * its questions counts (the number, the difficulty, the kind, typed or multiple choice); the exam's count and the pass
 * mark don't, so changing them never pays for a new set.
 */
export function sameReviewQuiz(a: QuizSettings, b: QuizSettings): boolean {
    return a.count === b.count && a.difficulty === b.difficulty && a.focus === b.focus && a.answers === b.answers;
}

const DIFFICULTY_WORDS: Record<QuizDifficulty, string> = { auto: 'auto difficulty (a test medium, an exam hard)', easy: 'easy', medium: 'medium', hard: 'hard' };
const FOCUS_WORDS: Record<QuizFocus, string> = { mixed: 'mixed kinds', concepts: 'concepts', applied: 'applied' };
const ANSWER_WORDS: Record<QuizAnswers, string> = { typed: 'typed answers', choice: 'multiple choice' };

/** §6.1, for agents: "Quiz settings for System Design: 8 questions, hard, applied, typed answers, pass mark 80%; exam 15 questions." */
export function settingsLine(s: QuizSettings, subject: string | null): string {
    const head = subject ? `Quiz settings for ${subject.replace(/\s+/g, ' ').trim()}` : 'Quiz settings (no subject, so the defaults)';
    return `${head}: ${s.count} questions, ${DIFFICULTY_WORDS[s.difficulty]}, ${FOCUS_WORDS[s.focus]}, ${ANSWER_WORDS[s.answers]}, pass mark ${s.passMark}%; exam ${s.examCount} questions.`;
}
