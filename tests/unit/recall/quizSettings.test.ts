// QUIZ_TESTS_PLAN §4.1: a subject's quiz settings (src/services/recall/quizSettings.ts). No database.
import { describe, expect, it } from 'vitest';
import {
    QUIZ_DEFAULTS,
    effectiveSettings,
    isDefault,
    mergeQuizSettings,
    parseQuizSettings,
    sameReviewQuiz,
    settingsLine,
    zQuizSettingsPatch,
} from '../../../src/services/recall/quizSettings';

describe('parseQuizSettings (the stored JSON)', () => {
    it('keeps only valid keys; numbers are rounded and clamped to their range', () => {
        expect(parseQuizSettings({ count: 8, difficulty: 'hard', focus: 'applied', answers: 'choice', examCount: 20, passMark: 80 })).toEqual({
            count: 8,
            difficulty: 'hard',
            focus: 'applied',
            answers: 'choice',
            examCount: 20,
            passMark: 80,
        });
        expect(parseQuizSettings({ count: 99, examCount: 1, passMark: 12.6 })).toEqual({ count: 15, examCount: 5, passMark: 50 });
        expect(parseQuizSettings({ count: 7.6, passMark: 100.4 })).toEqual({ count: 8, passMark: 100 });
        expect(parseQuizSettings({ count: '8', difficulty: 'brutal', focus: null, answers: 3, colour: 'red', passMark: Number.NaN })).toEqual({});
    });

    it('anything that is not an object is no settings', () => {
        for (const v of [null, undefined, 'hard', 8, [], [{ count: 8 }]]) expect(parseQuizSettings(v)).toEqual({});
    });
});

describe('effectiveSettings and isDefault', () => {
    it('the defaults: 5 questions, an exam of 15, auto, mixed, typed, pass mark 70', () => {
        expect(QUIZ_DEFAULTS).toEqual({ count: 5, examCount: 15, difficulty: 'auto', focus: 'mixed', answers: 'typed', passMark: 70 });
        expect(effectiveSettings(null)).toEqual(QUIZ_DEFAULTS);
        expect(isDefault(effectiveSettings(null))).toBe(true);
    });

    it('the stored values on top of the defaults', () => {
        const s = effectiveSettings({ count: 8, focus: 'concepts' });
        expect(s).toEqual({ ...QUIZ_DEFAULTS, count: 8, focus: 'concepts' });
        expect(isDefault(s)).toBe(false);
    });
});

describe('zQuizSettingsPatch (what the app and agents send)', () => {
    it('every key optional, whole numbers within the ranges', () => {
        expect(zQuizSettingsPatch.safeParse({}).success).toBe(true);
        expect(zQuizSettingsPatch.safeParse({ count: 3, examCount: 30, passMark: 50, difficulty: 'easy', focus: 'applied', answers: 'choice' }).success).toBe(true);
        for (const bad of [{ count: 2 }, { count: 16 }, { count: 8.5 }, { examCount: 4 }, { examCount: 31 }, { passMark: 49 }, { passMark: 101 }, { difficulty: 'brutal' }, { focus: 'trivia' }, { answers: 'spoken' }, { count: '8' }, { colour: 'red' }]) {
            expect(zQuizSettingsPatch.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
        }
    });
});

describe('mergeQuizSettings (what Subject.quizSettings becomes)', () => {
    it('merges a patch into the stored value', () => {
        expect(mergeQuizSettings({ count: 8 }, { difficulty: 'hard' })).toEqual({ count: 8, difficulty: 'hard' });
        expect(mergeQuizSettings({ count: 8, difficulty: 'hard' }, { count: 10 })).toEqual({ count: 10, difficulty: 'hard' });
    });

    it('drops keys equal to their default, and stores null when nothing is left', () => {
        expect(mergeQuizSettings({ count: 8, difficulty: 'hard' }, { count: 5 })).toEqual({ difficulty: 'hard' });
        expect(mergeQuizSettings({ difficulty: 'hard' }, { difficulty: 'auto' })).toBeNull();
        expect(mergeQuizSettings(null, { count: 5, passMark: 70, focus: 'mixed' })).toBeNull();
        expect(mergeQuizSettings(null, {})).toBeNull();
    });

    it('a null patch resets to every default; bad stored values are not carried over', () => {
        expect(mergeQuizSettings({ count: 8 }, null)).toBeNull();
        expect(mergeQuizSettings({ count: 99, colour: 'red' }, { focus: 'applied' })).toEqual({ count: 15, focus: 'applied' });
    });
});

describe('sameReviewQuiz (a ready set written before the settings changed)', () => {
    it('only the number, the difficulty, the kind of question and the answers count', () => {
        const base = effectiveSettings(null);
        expect(sameReviewQuiz(base, { ...base, examCount: 30, passMark: 90 })).toBe(true);
        expect(sameReviewQuiz(base, { ...base, answers: 'choice' })).toBe(false); // stage 5: typed or multiple choice shapes the questions
        expect(sameReviewQuiz(base, { ...base, count: 8 })).toBe(false);
        expect(sameReviewQuiz(base, { ...base, difficulty: 'hard' })).toBe(false);
        expect(sameReviewQuiz(base, { ...base, focus: 'applied' })).toBe(false);
    });
});

describe('settingsLine (for agents)', () => {
    it('names the subject and every value', () => {
        expect(settingsLine({ count: 8, examCount: 15, difficulty: 'hard', focus: 'applied', answers: 'typed', passMark: 80 }, 'System Design')).toBe(
            'Quiz settings for System Design: 8 questions, hard, applied, typed answers, pass mark 80%; exam 15 questions.'
        );
        expect(settingsLine(QUIZ_DEFAULTS, null)).toBe(
            'Quiz settings (no subject, so the defaults): 5 questions, auto difficulty (a test medium, an exam hard), mixed kinds, typed answers, pass mark 70%; exam 15 questions.'
        );
        expect(settingsLine({ ...QUIZ_DEFAULTS, answers: 'choice', focus: 'concepts' }, '  DSA \n')).toContain('Quiz settings for DSA: 5 questions, auto difficulty (a test medium, an exam hard), concepts, multiple choice,');
    });
});
