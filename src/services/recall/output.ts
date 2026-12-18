// What Recall asks Claude to return, and how the answer is read back (pure: no SDK calls, no DB).
//
// The JSON schemas go to the API as structured outputs (`output_config.format`), so a normal
// response always parses. They hold no length or count limits (the API's JSON schema subset has
// none): those are in the prompts, and here, where the output is validated with zod and tidied
// (trimmed, clipped, at most the asked-for number of questions: 5 by default, never over 30; ids
// q1…qN). Batch results and on-demand calls go through the same functions.
//
// QUIZ_TESTS_PLAN stage 5: a multiple-choice question carries four options and the right one's position (`correct`).
// The server shuffles the options (the right one's position never leans on the model) and keeps them only when the
// request asked for multiple choice; any other question is a typed one, so a set can never be unanswerable.
// Stage 6: an exam's notes are several docs (L1, L2, …); each question names its lesson, kept as the lesson's doc id
// only when it is one of the exam's (else the question has none).
import { z } from 'zod';

export const RECALL_KINDS = ['recall', 'apply', 'explain', 'pattern', 'complexity', 'edge'] as const;
export type RecallKind = (typeof RECALL_KINDS)[number];

export const RECALL_GRADES = ['strong', 'partial', 'weak'] as const;
export type RecallGradeValue = (typeof RECALL_GRADES)[number];

/** A set's questions when the subject's quiz settings name no number (QUIZ_TESTS_PLAN §4.2). */
export const MAX_QUESTIONS = 5;
/** The most questions any set keeps, whatever the request asked (an exam asks for at most 30). */
export const QUESTIONS_CEILING = 30;
/** Longest source quote / grading quote kept (the prompts ask for at most 300 characters). */
export const MAX_QUOTE_CHARS = 300;
const MAX_PROMPT_CHARS = 400;
const MAX_ANSWER_KEY_WORDS = 80; // the prompt asks for 40; past twice that it is clipped
const MAX_FEEDBACK_CHARS = 500;
/** A multiple-choice question has exactly this many options (QUIZ_TESTS_PLAN §4.2). */
export const CHOICE_OPTIONS = 4;
const MAX_OPTION_CHARS = 200;

/** A stored question. `answerKey` never goes to the client, nor `correct` before the question is answered. */
export interface RecallQuestion {
    id: string;
    kind: RecallKind;
    prompt: string;
    answerKey: string;
    sourceQuote: string;
    /** The open weak spot this question asks about (SYNC_SPINE_SPEC 1.2): a strong answer clears it. */
    weakSpotId?: string;
    /** QUIZ_TESTS_PLAN §4.2, multiple choice (both or neither): the four options, in the server's shuffled order. */
    options?: string[];
    /** The right option's position in `options` (0 to 3). */
    correct?: number;
    /** QUIZ_TESTS_PLAN §4.6: an exam question's lesson (the doc it was written from). */
    docId?: string;
}

/** QUIZ_TESTS_PLAN §4.6: an exam's lessons are labelled L1, L2, … in its notes block (the model copies the label). */
export const lessonLabel = (index: number): string => `L${index + 1}`;

// ─── JSON schemas for the API (structured outputs) ─────────────────────

export const QUESTIONS_SCHEMA: Record<string, unknown> = {
    type: 'object',
    properties: {
        questions: {
            type: 'array',
            description: 'The questions.',
            items: {
                type: 'object',
                properties: {
                    kind: { type: 'string', enum: [...RECALL_KINDS] },
                    prompt: { type: 'string', description: 'The question: one sentence that reads on its own.' },
                    answerKey: { type: 'string', description: 'What a fully correct answer contains, in at most 40 words.' },
                    sourceQuote: {
                        type: 'string',
                        description: 'The passage that supports the answer, copied word for word from the doc, at most 300 characters.',
                    },
                    weakSpotId: {
                        type: 'string',
                        description: 'The id of the listed weak spot this question asks about, or an empty string.',
                    },
                    options: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Multiple choice only: exactly four short answers, one of them correct. An empty list unless the request asks for multiple choice.',
                    },
                    correct: { type: 'integer', description: 'Multiple choice only: the position (0 to 3) of the correct answer in options. -1 unless the request asks for multiple choice.' },
                    lesson: { type: 'string', description: 'The id of the doc the question is from when the notes are several docs, else an empty string.' },
                },
                required: ['kind', 'prompt', 'answerKey', 'sourceQuote', 'weakSpotId', 'options', 'correct', 'lesson'],
                additionalProperties: false,
            },
        },
    },
    required: ['questions'],
    additionalProperties: false,
};

export const GRADE_SCHEMA: Record<string, unknown> = {
    type: 'object',
    properties: {
        grade: { type: 'string', enum: [...RECALL_GRADES] },
        feedback: {
            type: 'string',
            description: 'At most two plain sentences to the learner ("you"): what was missing or wrong. Empty for a complete answer.',
        },
        quote: { type: 'string', description: 'The doc passage that best shows the right answer, copied word for word, at most 300 characters.' },
    },
    required: ['grade', 'feedback', 'quote'],
    additionalProperties: false,
};

// ─── Reading the output ────────────────────────────────────────────────

/** The model's output could not be used: declined, cut off, or not the asked-for JSON. */
export class ModelOutputError extends Error {
    readonly reason: 'refused' | 'truncated' | 'invalid';

    constructor(message: string, reason: 'refused' | 'truncated' | 'invalid' = 'invalid') {
        super(message);
        this.name = 'ModelOutputError';
        this.reason = reason;
    }
}

/**
 * The text of a complete response. Checks `stop_reason` first: a refusal (a safety classifier
 * declined, after any fallbacks) or a cut-off output is not a usable answer.
 */
export function responseText(message: { stop_reason: string | null; content: ReadonlyArray<{ type: string; text?: unknown }> }): string {
    if (message.stop_reason === 'refusal') throw new ModelOutputError('The model declined (stop_reason refusal)', 'refused');
    if (message.stop_reason === 'max_tokens') throw new ModelOutputError('The output was cut off (stop_reason max_tokens)', 'truncated');
    return messageText(message.content);
}

const zQuestionsOutput = z.object({
    questions: z.array(
        z.object({
            kind: z.enum(RECALL_KINDS),
            prompt: z.string(),
            answerKey: z.string(),
            sourceQuote: z.string(),
            weakSpotId: z.string().optional(),
            // Lenient: a batch planned before stage 5 answers without them, and odd options make a typed question.
            options: z.array(z.string()).optional().catch(undefined),
            correct: z.number().optional().catch(undefined),
            // Lenient too (stage 6): a batch or a call made before the field answers without it.
            lesson: z.string().optional().catch(undefined),
        })
    ),
});

const zGradeOutput = z.object({
    grade: z.enum(RECALL_GRADES),
    feedback: z.string(),
    quote: z.string(),
});

/** The text of a response's `text` blocks (thinking blocks come first and are skipped). */
export function messageText(content: ReadonlyArray<{ type: string; text?: unknown }>): string {
    return content
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text as string)
        .join('');
}

/** JSON.parse, or a ModelOutputError. (Also used by the practice note and coach parsers.) */
export function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        throw new ModelOutputError('The output is not JSON');
    }
}

/** "path: message" of a zod error's first issue. */
export function firstIssue(error: z.ZodError): string {
    const issue = error.issues[0];
    return issue ? `${issue.path.join('.') || 'output'}: ${issue.message}` : 'invalid output';
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** At most `max` characters, cut at a word boundary, with an ellipsis when cut. */
export function clip(text: string, max: number): string {
    if (text.length <= max) return text;
    const cut = text.slice(0, max - 1);
    const space = cut.lastIndexOf(' ');
    return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function clipWords(text: string, max: number): string {
    const words = text.split(' ');
    return words.length <= max ? text : `${words.slice(0, max).join(' ')}…`;
}

/** A multiple-choice question's options and the right one's position. */
export interface Choice {
    options: string[];
    correct: number;
}

/**
 * QUIZ_TESTS_PLAN §4.2: the options of a multiple-choice question, tidied (one line each, clipped), or null: exactly
 * four, none empty, no two alike (case and spaces aside), and `correct` a whole position among them. Null makes the
 * question a typed one.
 */
export function choiceOf(options: unknown, correct: unknown): Choice | null {
    if (!Array.isArray(options) || options.length !== CHOICE_OPTIONS) return null;
    if (typeof correct !== 'number' || !Number.isInteger(correct) || correct < 0 || correct >= CHOICE_OPTIONS) return null;
    const tidy = options.map((o) => (typeof o === 'string' ? clip(oneLine(o), MAX_OPTION_CHARS) : ''));
    if (tidy.some((o) => !o) || new Set(tidy.map((o) => o.toLowerCase())).size !== CHOICE_OPTIONS) return null;
    return { options: tidy, correct };
}

/** The options in a new order (Fisher-Yates over `random`'s numbers in [0, 1)); `correct` follows the right one. */
export function shuffleChoice(choice: Choice, random: () => number = Math.random): Choice {
    const order = choice.options.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.min(Math.floor(random() * (i + 1)), i);
        [order[i], order[j]] = [order[j]!, order[i]!];
    }
    return { options: order.map((i) => choice.options[i]!), correct: order.indexOf(choice.correct) };
}

export interface ParseQuestionsOptions {
    /** The request asked for multiple choice (the subject's answers setting): only then are options kept. */
    choice?: boolean;
    /** The shuffle's numbers in [0, 1) (a test seeds it); Math.random by default. */
    random?: () => number;
    /** QUIZ_TESTS_PLAN §4.6, an exam: its lessons' doc ids in the notes block's order (L1 is the first). */
    lessonIds?: readonly string[];
}

/** An exam question's lesson: its label (L1…) or a lesson's own id, kept only when it is one of the exam's lessons. */
function lessonDoc(lesson: string | undefined, ids: readonly string[] | undefined): string | undefined {
    const t = lesson?.trim();
    if (!t || !ids?.length) return undefined;
    const label = /^l(\d+)$/i.exec(t);
    if (label) return ids[Number(label[1]) - 1];
    return ids.includes(t) ? t : undefined;
}

/**
 * The questions of a question-writing response: trimmed, duplicates and empty ones dropped, at
 * most `max` (the subject's count; MAX_QUESTIONS by default; 1 to QUESTIONS_CEILING whatever is
 * passed), numbered q1…qN. With `choice`, a question with four good options is multiple choice,
 * its options shuffled; every other question is typed. Throws ModelOutputError when nothing usable is left.
 */
export function parseQuestionsOutput(text: string, max: number = MAX_QUESTIONS, opts: ParseQuestionsOptions = {}): RecallQuestion[] {
    const parsed = zQuestionsOutput.safeParse(parseJson(text));
    if (!parsed.success) throw new ModelOutputError(firstIssue(parsed.error));

    const limit = Math.min(Math.max(Number.isFinite(max) ? Math.trunc(max) : MAX_QUESTIONS, 1), QUESTIONS_CEILING);
    const seen = new Set<string>();
    const out: RecallQuestion[] = [];
    for (const q of parsed.data.questions) {
        const prompt = clip(oneLine(q.prompt), MAX_PROMPT_CHARS);
        const answerKey = clipWords(oneLine(q.answerKey), MAX_ANSWER_KEY_WORDS);
        if (!prompt || !answerKey) continue;
        const key = prompt.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const weakSpotId = q.weakSpotId?.trim();
        const choice = opts.choice ? choiceOf(q.options, q.correct) : null;
        const docId = lessonDoc(q.lesson, opts.lessonIds);
        out.push({
            id: `q${out.length + 1}`,
            kind: q.kind,
            prompt,
            answerKey,
            sourceQuote: clip(q.sourceQuote.trim(), MAX_QUOTE_CHARS),
            ...(weakSpotId ? { weakSpotId } : {}),
            ...(choice ? shuffleChoice(choice, opts.random) : {}),
            ...(docId ? { docId } : {}),
        });
        if (out.length >= limit) break;
    }
    if (out.length === 0) throw new ModelOutputError('No usable questions');
    return out;
}

export interface GradeOutput {
    grade: RecallGradeValue;
    feedback: string;
    quote: string | null;
}

/** A grading response. An empty quote falls back to the question's source quote. */
export function parseGradeOutput(text: string, fallbackQuote: string): GradeOutput {
    const parsed = zGradeOutput.safeParse(parseJson(text));
    if (!parsed.success) throw new ModelOutputError(firstIssue(parsed.error));
    const feedback = clip(oneLine(parsed.data.feedback.replace(/\*\*|__/g, '')), MAX_FEEDBACK_CHARS);
    const quote = clip(parsed.data.quote.trim(), MAX_QUOTE_CHARS) || fallbackQuote.trim() || null;
    return { grade: parsed.data.grade, feedback, quote };
}

// ─── Stored JSON (RecallSet.questions) ─────────────────────────────────

const zStoredQuestion = z.object({
    id: z.string().min(1),
    kind: z.enum(RECALL_KINDS).catch('recall'),
    prompt: z.string(),
    answerKey: z.string().catch(''),
    sourceQuote: z.string().catch(''),
    weakSpotId: z.string().optional().catch(undefined),
    options: z.array(z.string()).optional().catch(undefined),
    correct: z.number().optional().catch(undefined),
    // An exam question's lesson (an app exam's, or an agent's recorded exam).
    docId: z.string().optional().catch(undefined),
});

/** RecallSet.questions as written by this module; malformed entries are skipped (bad options: a typed question). */
export function parseStoredQuestions(value: unknown): RecallQuestion[] {
    if (!Array.isArray(value)) return [];
    const out: RecallQuestion[] = [];
    for (const item of value) {
        const q = zStoredQuestion.safeParse(item);
        if (!q.success || !q.data.prompt) continue;
        const { weakSpotId, options, correct, docId, ...rest } = q.data;
        const choice = options === undefined && correct === undefined ? null : choiceOf(options, correct);
        out.push({ ...rest, ...(weakSpotId ? { weakSpotId } : {}), ...(choice ?? {}), ...(docId ? { docId } : {}) });
    }
    return out;
}
