// Reading Claude's structured output for Recall (src/services/recall/output.ts). No database.
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
    CHOICE_OPTIONS,
    GRADE_SCHEMA,
    MAX_QUESTIONS,
    MAX_QUOTE_CHARS,
    ModelOutputError,
    QUESTIONS_CEILING,
    QUESTIONS_SCHEMA,
    RECALL_GRADES,
    RECALL_KINDS,
    choiceOf,
    clip,
    messageText,
    parseGradeOutput,
    parseQuestionsOutput,
    parseStoredQuestions,
    responseText,
    shuffleChoice,
} from '../../../src/services/recall/output';

const q = (over: Record<string, unknown> = {}) => ({
    kind: 'recall',
    prompt: 'What invariant does a monotonic stack keep?',
    answerKey: 'Elements stay in decreasing order from bottom to top.',
    sourceQuote: 'The stack is kept in decreasing order.',
    ...over,
});
const out = (questions: unknown[]) => JSON.stringify({ questions });

function thrown(fn: () => unknown): ModelOutputError {
    try {
        fn();
    } catch (err) {
        if (err instanceof ModelOutputError) return err;
        throw err;
    }
    throw new Error('expected a ModelOutputError');
}

describe('the JSON schemas sent as output_config.format', () => {
    it('questions: every object closed, every field required, the six kinds', () => {
        const items = (QUESTIONS_SCHEMA as any).properties.questions.items;
        expect((QUESTIONS_SCHEMA as any).additionalProperties).toBe(false);
        expect((QUESTIONS_SCHEMA as any).required).toEqual(['questions']);
        expect(items.additionalProperties).toBe(false);
        expect(items.required).toEqual(['kind', 'prompt', 'answerKey', 'sourceQuote', 'weakSpotId', 'options', 'correct', 'lesson']);
        expect(items.properties.kind.enum).toEqual([...RECALL_KINDS]);
    });

    // QUIZ_TESTS_PLAN stages 5 and 6: the two multiple-choice fields and the exam's lesson are the only changes (the
    // hash is the schema before them, taken from the code before stage 5).
    it('questions: options (strings), correct (an integer) and lesson (a string) added, and nothing else changed', () => {
        const items = (QUESTIONS_SCHEMA as any).properties.questions.items;
        expect(items.properties.options).toMatchObject({ type: 'array', items: { type: 'string' } });
        expect(items.properties.correct).toMatchObject({ type: 'integer' });
        expect(items.properties.lesson).toMatchObject({ type: 'string' });
        const before = structuredClone(QUESTIONS_SCHEMA) as any;
        delete before.properties.questions.items.properties.options;
        delete before.properties.questions.items.properties.correct;
        delete before.properties.questions.items.properties.lesson;
        before.properties.questions.items.required = before.properties.questions.items.required.filter((k: string) => !['options', 'correct', 'lesson'].includes(k));
        expect(createHash('sha256').update(JSON.stringify(before)).digest('hex')).toBe('88d9f650f78611a8289f39e357be9e6dbef3c589ee063034f5d59deb126b973e');
    });

    it('grade: strong | partial | weak, feedback and quote, closed', () => {
        expect((GRADE_SCHEMA as any).additionalProperties).toBe(false);
        expect((GRADE_SCHEMA as any).required).toEqual(['grade', 'feedback', 'quote']);
        expect((GRADE_SCHEMA as any).properties.grade.enum).toEqual([...RECALL_GRADES]);
    });

    it('use no keyword the structured-outputs JSON schema subset lacks', () => {
        const keys = new Set<string>();
        const walk = (node: unknown): void => {
            if (Array.isArray(node)) node.forEach(walk);
            else if (node && typeof node === 'object')
                for (const [k, v] of Object.entries(node)) {
                    // `properties` maps field names (not keywords) to schemas.
                    if (k === 'properties') Object.values(v as object).forEach(walk);
                    else {
                        keys.add(k);
                        walk(v);
                    }
                }
        };
        walk([QUESTIONS_SCHEMA, GRADE_SCHEMA]);
        for (const kw of ['minLength', 'maxLength', 'minimum', 'maximum', 'maxItems', 'minItems', 'pattern', 'format']) expect(keys.has(kw)).toBe(false);
        expect([...keys].sort()).toEqual(['additionalProperties', 'description', 'enum', 'items', 'required', 'type']);
    });
});

describe('parseQuestionsOutput', () => {
    it('numbers the questions q1… and tidies whitespace', () => {
        const questions = parseQuestionsOutput(out([q({ prompt: '  What   invariant\n does a monotonic stack keep? ' }), q({ kind: 'complexity', prompt: 'Why is it O(n)?' })]));
        expect(questions).toEqual([
            { id: 'q1', kind: 'recall', prompt: 'What invariant does a monotonic stack keep?', answerKey: q().answerKey, sourceQuote: q().sourceQuote },
            { id: 'q2', kind: 'complexity', prompt: 'Why is it O(n)?', answerKey: q().answerKey, sourceQuote: q().sourceQuote },
        ]);
    });

    it(`keeps at most ${MAX_QUESTIONS} questions`, () => {
        const many = Array.from({ length: 7 }, (_, i) => q({ prompt: `Question number ${i + 1}?` }));
        const questions = parseQuestionsOutput(out(many));
        expect(questions).toHaveLength(MAX_QUESTIONS);
        expect(questions.map((x) => x.id)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']);
    });

    // QUIZ_TESTS_PLAN §4.2: the subject's count is the most kept; 1 to 30 whatever is passed.
    it(`keeps up to max (a subject's count), never over ${QUESTIONS_CEILING}`, () => {
        const many = (n: number) => out(Array.from({ length: n }, (_, i) => q({ prompt: `Question number ${i + 1}?` })));
        expect(parseQuestionsOutput(many(12), 8).map((x) => x.id)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8']);
        expect(parseQuestionsOutput(many(6), 8)).toHaveLength(6); // fewer than asked: kept as they are
        expect(parseQuestionsOutput(many(40), 99)).toHaveLength(QUESTIONS_CEILING);
        expect(parseQuestionsOutput(many(4), 0)).toHaveLength(1);
        expect(parseQuestionsOutput(many(4), 2.7)).toHaveLength(2);
        expect(parseQuestionsOutput(many(7), Number.NaN)).toHaveLength(MAX_QUESTIONS);
    });

    it('drops duplicates and questions without a prompt or an answer key', () => {
        const questions = parseQuestionsOutput(out([q(), q({ prompt: 'WHAT INVARIANT DOES A MONOTONIC STACK KEEP?' }), q({ prompt: '   ' }), q({ prompt: 'Other?', answerKey: '' }), q({ prompt: 'Kept?' })]));
        expect(questions.map((x) => x.prompt)).toEqual(['What invariant does a monotonic stack keep?', 'Kept?']);
        expect(questions.map((x) => x.id)).toEqual(['q1', 'q2']);
    });

    it(`clips a source quote to ${MAX_QUOTE_CHARS} characters at a word boundary`, () => {
        const long = 'word '.repeat(100).trim();
        const [first] = parseQuestionsOutput(out([q({ sourceQuote: long })]));
        expect(first!.sourceQuote.length).toBeLessThanOrEqual(MAX_QUOTE_CHARS);
        expect(first!.sourceQuote.endsWith('word…')).toBe(true);
    });

    it('rejects output that is not the schema: not JSON, an unknown kind, a missing field, nothing usable', () => {
        expect(thrown(() => parseQuestionsOutput('Here are your questions: …')).message).toMatch(/not JSON/);
        expect(thrown(() => parseQuestionsOutput(out([q({ kind: 'trivia' })]))).message).toMatch(/kind/);
        expect(thrown(() => parseQuestionsOutput(JSON.stringify({ questions: [{ kind: 'recall', prompt: 'x?' }] }))).message).toMatch(/answerKey/);
        expect(thrown(() => parseQuestionsOutput(JSON.stringify({ items: [] }))).message).toMatch(/questions/);
        expect(thrown(() => parseQuestionsOutput(out([]))).message).toMatch(/No usable questions/);
        expect(thrown(() => parseQuestionsOutput(out([q({ prompt: '' })]))).reason).toBe('invalid');
    });
});

// QUIZ_TESTS_PLAN §4.2, stage 5: four distinct options are kept and shuffled by the server, `correct` following the
// right one; any other question is a typed one. The shuffle is seeded here.
describe('multiple choice in parseQuestionsOutput', () => {
    const OPTIONS = ['Decreasing order', 'Increasing order', 'Insertion order', 'Sorted by index'];
    /** The same number every time (0 → each step swaps with the front; 0.99 → nothing moves). */
    const always = (x: number) => () => x;
    /** A small seeded generator (an LCG) for many different orders. */
    const seeded = (seed: number) => () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };
    const mc = (over: Record<string, unknown> = {}) => q({ options: OPTIONS, correct: 0, ...over });

    it('four distinct options: kept, shuffled, and correct follows the right one', () => {
        // Fisher-Yates with 0 every time: [B, C, D, A]; the right one (A) moves to 3.
        const [first] = parseQuestionsOutput(out([mc()]), 5, { choice: true, random: always(0) });
        expect(first).toMatchObject({ id: 'q1', options: ['Increasing order', 'Insertion order', 'Sorted by index', 'Decreasing order'], correct: 3 });
        expect(first!.answerKey).toBe(q().answerKey); // still written: a typed answer from an old app is graded against it
        // The model's correct was 2 ("Insertion order"): it is still the right one after the same shuffle.
        const [second] = parseQuestionsOutput(out([mc({ correct: 2 })]), 5, { choice: true, random: always(0) });
        expect(second).toMatchObject({ options: ['Increasing order', 'Insertion order', 'Sorted by index', 'Decreasing order'], correct: 1 });
        // 0.99 every time leaves the order as written.
        expect(parseQuestionsOutput(out([mc({ correct: 1 })]), 5, { choice: true, random: always(0.99) })[0]).toMatchObject({ options: OPTIONS, correct: 1 });
    });

    it('any seed: the options are the same four, and the option at correct is the right one', () => {
        const positions = new Set<number>();
        for (let s = 1; s <= 40; s++) {
            const [x] = parseQuestionsOutput(out([mc({ correct: 1 })]), 5, { choice: true, random: seeded(s) });
            expect([...x!.options!].sort()).toEqual([...OPTIONS].sort());
            expect(x!.options![x!.correct!]).toBe('Increasing order');
            positions.add(x!.correct!);
        }
        expect(positions.size).toBe(CHOICE_OPTIONS); // the right answer lands in every position across seeds
        expect(shuffleChoice({ options: OPTIONS, correct: 0 }, seeded(7)).options).toHaveLength(4);
    });

    it('anything else is a typed question (kept, without options): three or five options, alike or empty ones, a bad index', () => {
        const typed = [
            mc({ options: OPTIONS.slice(0, 3) }),
            mc({ options: [...OPTIONS, 'Random order'] }),
            mc({ options: ['Decreasing order', ' decreasing   ORDER ', 'Insertion order', 'Sorted by index'] }),
            mc({ options: ['Decreasing order', '   ', 'Insertion order', 'Sorted by index'] }),
            mc({ correct: -1 }),
            mc({ correct: 4 }),
            mc({ correct: 1.5 }),
            mc({ correct: '2' }),
            mc({ options: 'A, B, C, D' }),
            q({ options: [], correct: -1 }), // what the schema has the model write for a typed question
            q(), // a batch planned before stage 5: no fields at all
        ].map((x, i) => ({ ...x, prompt: `Question ${i + 1}?` }));
        const parsed = parseQuestionsOutput(out(typed), 30, { choice: true, random: always(0) });
        expect(parsed).toHaveLength(typed.length);
        for (const x of parsed) {
            expect(x.options).toBeUndefined();
            expect(x.correct).toBeUndefined();
        }
    });

    it('only when the request asked for multiple choice: otherwise the options are dropped', () => {
        expect(parseQuestionsOutput(out([mc()]))[0]).toEqual({ id: 'q1', kind: 'recall', prompt: q().prompt, answerKey: q().answerKey, sourceQuote: q().sourceQuote });
        expect(parseQuestionsOutput(out([mc()]), 5, { choice: false })[0]!.options).toBeUndefined();
    });

    it('options are tidied: one line each, clipped; alike after tidying is not four', () => {
        expect(choiceOf(['  Decreasing\n order ', 'B', 'C', 'D'], 0)).toEqual({ options: ['Decreasing order', 'B', 'C', 'D'], correct: 0 });
        const long = 'word '.repeat(60).trim();
        expect(choiceOf([long, 'B', 'C', 'D'], 3)!.options[0]!.length).toBeLessThanOrEqual(200);
        expect(choiceOf([`${long} one`, `${long} two`, 'C', 'D'], 0)).toBeNull(); // the same once clipped
        expect(choiceOf(['A', 'B', 'C', 7], 0)).toBeNull();
    });

    it('parseStoredQuestions keeps a stored pair and reads a broken one as typed', () => {
        const stored = [
            { id: 'q1', kind: 'recall', prompt: 'P1', answerKey: 'K1', sourceQuote: 'S1', options: OPTIONS, correct: 2 },
            { id: 'q2', kind: 'recall', prompt: 'P2', answerKey: 'K2', sourceQuote: 'S2', options: OPTIONS.slice(0, 3), correct: 2 },
            { id: 'q3', kind: 'recall', prompt: 'P3', answerKey: 'K3', sourceQuote: 'S3', options: OPTIONS },
        ];
        const read = parseStoredQuestions(stored);
        expect(read[0]).toEqual({ id: 'q1', kind: 'recall', prompt: 'P1', answerKey: 'K1', sourceQuote: 'S1', options: OPTIONS, correct: 2 });
        expect(read[1]).toEqual({ id: 'q2', kind: 'recall', prompt: 'P2', answerKey: 'K2', sourceQuote: 'S2' });
        expect(read[2]).toEqual({ id: 'q3', kind: 'recall', prompt: 'P3', answerKey: 'K3', sourceQuote: 'S3' });
    });
});

// QUIZ_TESTS_PLAN stage 6: an exam question names its lesson (L1, L2, … in the notes block's order).
describe('parseQuestionsOutput with an exam’s lessons', () => {
    const ids = ['docA', 'docB', 'docC'];

    it('a label becomes that lesson’s doc id; an unknown label, an empty one or no lessons give none', () => {
        const parsed = parseQuestionsOutput(
            out([q({ prompt: 'A?', lesson: 'L2' }), q({ prompt: 'B?', lesson: ' l3 ' }), q({ prompt: 'C?', lesson: 'L4' }), q({ prompt: 'D?', lesson: '' }), q({ prompt: 'E?', lesson: 'docA' }), q({ prompt: 'F?' })]),
            10,
            { lessonIds: ids }
        );
        expect(parsed.map((x) => x.docId ?? null)).toEqual(['docB', 'docC', null, null, 'docA', null]);
        // A review or a test (no lessons): the field is ignored.
        expect(parseQuestionsOutput(out([q({ lesson: 'L1' })])).map((x) => x.docId)).toEqual([undefined]);
    });

    it('the lesson rides with multiple choice, and parseStoredQuestions keeps it', () => {
        const options = ['Decreasing', 'Increasing', 'Pushed order', 'By index'];
        const [one] = parseQuestionsOutput(out([q({ lesson: 'L1', options, correct: 0 })]), 5, { choice: true, lessonIds: ids, random: () => 0.5 });
        expect(one).toMatchObject({ docId: 'docA', options: expect.any(Array), correct: expect.any(Number) });
        expect(parseStoredQuestions(JSON.parse(JSON.stringify([one])))[0]).toEqual(one);
        expect(parseStoredQuestions([{ id: 'q1', kind: 'recall', prompt: 'P', answerKey: 'K', sourceQuote: '', docId: 5 }])[0]!.docId).toBeUndefined();
    });
});

describe('parseGradeOutput', () => {
    it('reads grade, feedback and quote', () => {
        const g = parseGradeOutput(JSON.stringify({ grade: 'partial', feedback: ' You left out **why** it is O(n). ', quote: 'Each element is pushed and popped once.' }), 'fallback');
        expect(g).toEqual({ grade: 'partial', feedback: 'You left out why it is O(n).', quote: 'Each element is pushed and popped once.' });
    });

    it("an empty quote falls back to the question's source quote, else null", () => {
        expect(parseGradeOutput(JSON.stringify({ grade: 'strong', feedback: '', quote: '  ' }), 'The source passage.').quote).toBe('The source passage.');
        expect(parseGradeOutput(JSON.stringify({ grade: 'strong', feedback: '', quote: '' }), '').quote).toBeNull();
    });

    it('rejects an unknown grade or missing fields', () => {
        expect(() => parseGradeOutput(JSON.stringify({ grade: 'excellent', feedback: '', quote: '' }), '')).toThrow(ModelOutputError);
        expect(() => parseGradeOutput(JSON.stringify({ grade: 'weak' }), '')).toThrow(ModelOutputError);
    });
});

describe('responseText (stop reasons first)', () => {
    const text = (t: string) => ({ type: 'text', text: t });

    it('joins the text blocks and skips thinking blocks', () => {
        expect(responseText({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' } as any, text('{"a":'), text('1}')] })).toBe('{"a":1}');
        expect(messageText([text('x'), { type: 'tool_use' }])).toBe('x');
    });

    it('a refusal or a cut-off output is not usable', () => {
        expect(thrown(() => responseText({ stop_reason: 'refusal', content: [] })).reason).toBe('refused');
        expect(thrown(() => responseText({ stop_reason: 'max_tokens', content: [text('{"questions": [')] })).reason).toBe('truncated');
    });
});

describe('parseStoredQuestions', () => {
    it('reads RecallSet.questions leniently and skips malformed entries', () => {
        const stored = [
            { id: 'q1', kind: 'edge', prompt: 'P1', answerKey: 'K1', sourceQuote: 'S1' },
            { id: 'q2', kind: 'unknown-kind', prompt: 'P2', answerKey: 'K2', sourceQuote: 'S2' },
            { id: 'q3', prompt: '' },
            'junk',
            { kind: 'recall', prompt: 'no id' },
        ];
        expect(parseStoredQuestions(stored)).toEqual([
            { id: 'q1', kind: 'edge', prompt: 'P1', answerKey: 'K1', sourceQuote: 'S1' },
            { id: 'q2', kind: 'recall', prompt: 'P2', answerKey: 'K2', sourceQuote: 'S2' },
        ]);
        expect(parseStoredQuestions(null)).toEqual([]);
    });
});

describe('clip', () => {
    it('leaves short text alone and cuts long text with an ellipsis', () => {
        expect(clip('short', 10)).toBe('short');
        expect(clip('aaaa bbbb cccc dddd', 12)).toBe('aaaa bbbb…');
        expect(clip('x'.repeat(20), 10)).toBe(`${'x'.repeat(9)}…`);
    });
});
