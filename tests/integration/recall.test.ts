// Recall mode (HOME_DOCS_AGENT_PLAN §4) through the real app and Postgres, with a fake Claude API
// (tests/helpers/claude.ts): start → answer (typed + self-mark) → finish → the revision moves; the
// cap (402), no key (503), no content (422), ownership, the spend meter, and the nightly batch.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import Anthropic from '@anthropic-ai/sdk';
import { Prisma } from '@prisma/client';
import { QUIZ_DEFAULTS } from '../../src/services/recall/quizSettings';
import app from '../../src/app';
import { prisma } from '../../src/db/prisma';
import { addDays, today as todayIn } from '../../src/services/learning';
import { docJsonToYjsState } from '../../src/services/docs/docContent';
import { markdownToDocJson } from '../../src/services/docs/markdown/docMarkdown';
import { setAiClientForTests } from '../../src/services/claude/client';
import { CHOICE_LINE, FALLBACK_BETA } from '../../src/services/recall/prompts';
import { parseStoredQuestions } from '../../src/services/recall/output';
import { pollRecallBatches, submitNightlyRecallBatch } from '../../src/services/recall/batch.service';
import { setActiveScheduler } from '../../src/services/scheduler/scheduler';
import { api, createChainRows, createLearner, createSubjectRow, d } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';
import { DEFAULT_COST_USD, FakeClaude, erroredLine, fakeMessage, gradeOutput, sampleChoiceQuestions, sampleQuestions, succeededLine } from '../helpers/claude';

const IST = 'Asia/Kolkata';
const NOTES = `## Idea

A monotonic stack keeps its elements in decreasing order. Use a monotonic stack to find the next greater element.

## Complexity

Every element is pushed and popped at most once, so it runs in O(n).

## Edge cases

Indices left on the stack get -1.`;

const fake = new FakeClaude();

beforeAll(() => {
    process.env.CLAUDE_API_KEY = 'test-key-not-real';
    setAiClientForTests(fake);
});
afterAll(() => {
    setAiClientForTests(null);
    process.env.CLAUDE_API_KEY = '';
});
beforeEach(() => fake.reset());

type ChainOverrides = Parameters<typeof createChainRows>[3];

/** A learner with a doc-backed topic whose cycle 1 is due today (started yesterday). */
async function dueTopic(opts: { md?: string; title?: string; overrides?: ChainOverrides; user?: { id: string }; seenToday?: boolean } = {}) {
    const user = opts.user ?? (await createLearner(IST));
    const today = todayIn(IST);
    if (opts.seenToday) await prisma.user.update({ where: { id: user.id }, data: { lastSeenDay: d(today) } });
    const subject = await createSubjectRow(user.id);
    const title = opts.title ?? 'Monotonic stack';
    const doc = await prisma.doc.create({ data: { userId: user.id, title, yjsState: docJsonToYjsState(markdownToDocJson(opts.md ?? NOTES)) } });
    const topic = await prisma.topic.create({ data: { userId: user.id, subjectId: subject.id, docId: doc.id, title } });
    const chain = await createChainRows(user.id, { topicId: topic.id }, addDays(today, -1), opts.overrides ?? {});
    return { user, doc, topic, chain, rev: chain[0]!, today };
}

const day = (date: Date) => date.toISOString().slice(0, 10);

async function revisionRow(id: string) {
    return prisma.revision.findUniqueOrThrow({ where: { id } });
}

async function usageRows(userId: string) {
    return prisma.aiUsage.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
}

async function start(user: { id: string }, revisionId: string) {
    return api(user).post('/api/recall/start', { revisionId });
}

describe('POST /api/recall/start', () => {
    it('writes the questions now (one call, fallbacks on, low effort), never sends the answer key, and records the cost', async () => {
        const { user, doc, rev } = await dueTopic();
        const res = await start(user, rev.id);

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        const set = res.body.data;
        expect(set).toMatchObject({ revisionId: rev.id, docId: doc.id, docTitle: 'Monotonic stack', cycleNumber: 1, attempts: [], finishedAt: null });
        expect(set.questions).toHaveLength(4);
        expect(set.questions[0]).toEqual({ id: 'q1', kind: 'recall', prompt: sampleQuestions().questions[0]!.prompt });
        expect(JSON.stringify(set)).not.toMatch(/answerKey|sourceQuote|Decreasing order from bottom/);

        expect(fake.calls).toHaveLength(1);
        const call = fake.calls[0]!;
        expect(call.model).toBe('claude-opus-5-5');
        expect(call.betas).toEqual([FALLBACK_BETA]);
        expect(call.fallbacks).toBe('default');
        expect(call.thinking).toEqual({ type: 'adaptive' });
        expect(call.output_config?.effort).toBe('low');
        const blocks = call.messages[0]!.content as Array<{ text: string; cache_control?: unknown }>;
        expect(blocks[0]!.text).toContain('Every element is pushed and popped at most once');
        expect(blocks[0]!.cache_control).toEqual({ type: 'ephemeral' });
        expect(blocks[1]!.text).toContain('This is review 1 of 4');

        const rows = await usageRows(user.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ feature: 'recall_questions', model: 'claude-opus-5-5', batch: false, inputTokens: 1000, outputTokens: 500, cacheWriteTokens: 2000 });
        expect(Number(rows[0]!.costUsd)).toBeCloseTo(DEFAULT_COST_USD, 6);

        const stored = await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } });
        expect(stored).toMatchObject({ status: 'ready', userId: user.id, docId: doc.id, batchId: null, model: 'claude-opus-5-5' });
        expect((stored.questions as Array<{ answerKey: string }>)[0]!.answerKey).toContain('Decreasing order');
    });

    it('returns the same live set again without a model call', async () => {
        const { user, rev } = await dueTopic();
        const first = await start(user, rev.id);
        const again = await start(user, rev.id);
        expect(again.status).toBe(200);
        expect(again.body.data.id).toBe(first.body.data.id);
        expect(fake.calls).toHaveLength(1);
        expect(await prisma.recallSet.count({ where: { revisionId: rev.id } })).toBe(1);
    });

    it('a capture review asks about its title, text and link; docId is null', async () => {
        const user = await createLearner(IST);
        const capture = await prisma.capture.create({
            data: {
                userId: user.id,
                title: 'Dijkstra and negative edges',
                content: 'Dijkstra assumes that once a node is popped its distance is final. A negative edge can later shorten that distance, so the greedy choice breaks. Use Bellman-Ford instead.',
                url: 'https://example.com/dijkstra',
            },
        });
        const [rev] = await createChainRows(user.id, { captureId: capture.id }, addDays(todayIn(IST), -1));
        const res = await start(user, rev!.id);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ docId: null, docTitle: 'Dijkstra and negative edges' });
        const text = (fake.calls[0]!.messages[0]!.content as Array<{ text: string }>)[0]!.text;
        expect(text).toContain('<title>Dijkstra and negative edges</title>');
        expect(text).toContain('<link>https://example.com/dijkstra</link>');
        expect(text).toContain('Use Bellman-Ford instead.');
    });

    it('later reviews pass the earlier questions and how they went', async () => {
        const { user, chain } = await dueTopic({ overrides: { 1: { status: 'done', completedAt: new Date() }, 2: { scheduledFor: todayIn(IST) } } });
        const earlier = await prisma.recallSet.create({
            data: { userId: user.id, revisionId: chain[0]!.id, cycleNumber: 1, status: 'ready', model: 'claude-opus-5-5', questions: [{ id: 'q1', kind: 'edge', prompt: 'What about an empty array?', answerKey: 'k', sourceQuote: 's' }], finishedAt: new Date() },
        });
        await prisma.recallAttempt.create({ data: { setId: earlier.id, questionId: 'q1', grade: 'weak', feedback: '' } });

        const res = await start(user, chain[1]!.id);
        expect(res.status).toBe(200);
        expect(res.body.data.cycleNumber).toBe(2);
        const task = (fake.calls[0]!.messages[0]!.content as Array<{ text: string }>)[1]!.text;
        expect(task).toContain('This is review 2 of 4');
        expect(task).toContain('- [weak] (edge) What about an empty array?');
    });

    it('422 NO_CONTENT when the notes are too short to ask about (no model call)', async () => {
        const { user, rev } = await dueTopic({ md: 'Just a heading and a line.' });
        const res = await start(user, rev.id);
        expect(res.status).toBe(422);
        expect(res.body).toEqual({ success: false, code: 'NO_CONTENT', message: expect.any(String) });
        expect(fake.calls).toHaveLength(0);
    });

    it('409 NOT_PENDING for a review that is already done', async () => {
        const { user, rev } = await dueTopic({ overrides: { 1: { status: 'done', completedAt: new Date() } } });
        const res = await start(user, rev.id);
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('NOT_PENDING');
    });

    it('502 when the model declines or returns something unreadable; the call is still billed; no set is stored', async () => {
        const { user, rev } = await dueTopic();
        fake.push(fakeMessage('', { stopReason: 'refusal' }));
        const refused = await start(user, rev.id);
        expect(refused.status).toBe(502);
        expect(refused.body).toMatchObject({ success: false, code: 'AI_REFUSED' });

        fake.push(fakeMessage('Here are some questions!'));
        const garbled = await start(user, rev.id);
        expect(garbled.status).toBe(502);
        expect(garbled.body.code).toBe('AI_FAILED');

        expect(await usageRows(user.id)).toHaveLength(2);
        expect(await prisma.recallSet.count({ where: { revisionId: rev.id } })).toBe(0);

        // The next start writes them (the default fake answer is fine).
        expect((await start(user, rev.id)).status).toBe(200);
    });

    it('a rejected API key pauses the key: 503 AI_PAUSED, and no call is made until it works again (stage 2)', async () => {
        const { user, rev } = await dueTopic();
        const err = (status: number, type: string) => Anthropic.APIError.generate(status, { type: 'error', error: { type, message: type } }, type, new Headers());
        fake.push(err(401, 'authentication_error'));
        const rejected = await start(user, rev.id);
        expect(rejected.status).toBe(503);
        expect(rejected.body.code).toBe('AI_PAUSED');
        expect(fake.calls).toHaveLength(1);

        // Paused: the next start is refused before any call.
        const again = await start(user, rev.id);
        expect([again.status, again.body.code]).toEqual([503, 'AI_PAUSED']);
        expect(fake.calls).toHaveLength(1);
        expect(await usageRows(user.id)).toHaveLength(0);
        await prisma.aiKeyState.deleteMany();
    });

    it('a rate limit is 502 AI_BUSY and pauses nothing', async () => {
        const { user, rev } = await dueTopic();
        const err = (status: number, type: string) => Anthropic.APIError.generate(status, { type: 'error', error: { type, message: type } }, type, new Headers());
        fake.push(err(429, 'rate_limit_error'));
        const busy = await start(user, rev.id);
        expect(busy.status).toBe(502);
        expect(busy.body.code).toBe('AI_BUSY');
        expect(await usageRows(user.id)).toHaveLength(0);
    });
});

// QUIZ_TESTS_PLAN stage 1: the subject's quiz settings shape the review quiz (§4.3) and are set through PATCH (§5.1).
describe("the subject's quiz settings", () => {
    const taskOf = (call: (typeof fake.calls)[number]) => (call.messages[0]!.content as Array<{ text: string }>)[1]!.text;
    const setSettings = (user: { id: string }, subjectId: string, quizSettings: unknown) => api(user).patch(`/api/subjects/${subjectId}`, { quizSettings });

    it('a count of 8, hard and applied: the request says so, 8 questions are kept, and the set keeps the settings', async () => {
        const { user, rev, topic } = await dueTopic();
        expect((await setSettings(user, topic.subjectId, { count: 8, difficulty: 'hard', focus: 'applied' })).status).toBe(200);
        fake.push(fakeMessage(sampleQuestions(10)));
        const res = await start(user, rev.id);
        expect(res.status).toBe(200);
        expect(res.body.data.questions).toHaveLength(8);
        const task = taskOf(fake.calls[0]!);
        expect(task.split('\n').slice(-3)).toEqual(['Difficulty: hard.', expect.stringMatching(/^Kind of question: applied\. Mostly apply/), 'Write exactly 8 questions.']);
        expect(task).toContain('This is review 1 of 4');
        const stored = await prisma.recallSet.findUniqueOrThrow({ where: { id: res.body.data.id } });
        expect(stored.settings).toEqual({ ...QUIZ_DEFAULTS, count: 8, difficulty: 'hard', focus: 'applied' });
        expect(stored.kind).toBe('review');
    });

    it('a ready set written with other settings is written again while nobody has answered it; one started is kept', async () => {
        const { user, rev, topic } = await dueTopic();
        const first = (await start(user, rev.id)).body.data;
        expect(first.questions).toHaveLength(4);
        expect(taskOf(fake.calls[0]!).endsWith('Write the questions.')).toBe(true);
        expect((await prisma.recallSet.findUniqueOrThrow({ where: { id: first.id } })).settings).toEqual(QUIZ_DEFAULTS);

        // Another count: the same row gets fresh questions.
        await setSettings(user, topic.subjectId, { count: 6 });
        fake.push(fakeMessage(sampleQuestions(6)));
        const second = (await start(user, rev.id)).body.data;
        expect(second.id).toBe(first.id);
        expect(second.questions).toHaveLength(6);
        expect(fake.calls).toHaveLength(2);
        expect(taskOf(fake.calls[1]!).endsWith('Write exactly 6 questions.')).toBe(true);
        expect(await prisma.recallSet.count({ where: { revisionId: rev.id } })).toBe(1);

        // The pass mark and the exam count don't shape a review's questions: nothing is written.
        await setSettings(user, topic.subjectId, { passMark: 90, examCount: 20 });
        expect((await start(user, rev.id)).body.data.questions).toHaveLength(6);
        expect(fake.calls).toHaveLength(2);

        // When the rewrite can't run (the month's cap), the set opens as it is.
        await setSettings(user, topic.subjectId, { count: 7 });
        await api(user).patch('/api/ai/settings', { capUsd: 0 });
        const capped = await start(user, rev.id);
        expect(capped.status).toBe(200);
        expect(capped.body.data.questions).toHaveLength(6);
        expect(fake.calls).toHaveLength(2);
        await api(user).patch('/api/ai/settings', { capUsd: 50 });

        // Started: kept as it is, whatever the settings say now.
        await api(user).post(`/api/recall/sets/${first.id}/answer`, { questionId: 'q1', selfMark: 'knew' });
        await setSettings(user, topic.subjectId, { count: 3, difficulty: 'easy' });
        const kept = (await start(user, rev.id)).body.data;
        expect(kept.questions).toHaveLength(6);
        expect(kept.attempts).toHaveLength(1);
        expect(fake.calls).toHaveLength(2);
    });

    // Stage 5: a typed set nobody answered is written again as multiple choice; a choice is graded by code.
    it('multiple choice in a review: the typed set is rewritten, the request says it, options go out (never correct), a choice needs no call', async () => {
        const { user, rev, topic } = await dueTopic();
        const typed = (await start(user, rev.id)).body.data;
        expect(typed.answers).toBe('typed');
        await setSettings(user, topic.subjectId, { answers: 'choice' });
        fake.push(fakeMessage(sampleChoiceQuestions(4)));
        const set = (await start(user, rev.id)).body.data;
        expect(set.id).toBe(typed.id);
        expect(fake.calls).toHaveLength(2);
        expect(taskOf(fake.calls[1]!).split('\n').slice(-2)).toEqual([CHOICE_LINE, 'Write the questions.']);
        expect(set).toMatchObject({ kind: 'review', answers: 'choice' });
        expect(set.questions.every((q: { options?: string[] }) => q.options?.length === 4)).toBe(true);
        expect(JSON.stringify(set)).not.toContain('correct');

        const stored = parseStoredQuestions((await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } })).questions);
        const res = await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q1', choice: stored[0]!.correct });
        expect(res.body.data).toMatchObject({ grade: 'strong', correct: stored[0]!.correct, choice: stored[0]!.correct });
        expect(fake.calls).toHaveLength(2);
        // Started: kept as it is when the subject goes back to typed.
        await setSettings(user, topic.subjectId, { answers: 'typed' });
        expect((await start(user, rev.id)).body.data.answers).toBe('choice');
        expect(fake.calls).toHaveLength(2);
    });

    it('PATCH takes a patch (ranges checked, defaults dropped), null resets; the subject JSON has the effective values', async () => {
        const user = await createLearner(IST);
        const subject = await createSubjectRow(user.id);
        const storedOf = async () => (await prisma.subject.findUniqueOrThrow({ where: { id: subject.id } })).quizSettings;

        const set = await setSettings(user, subject.id, { count: 8, passMark: 80 });
        expect(set.status).toBe(200);
        expect(set.body.data).toMatchObject({ quizSettings: { ...QUIZ_DEFAULTS, count: 8, passMark: 80 }, quizDefault: false });
        expect(await storedOf()).toEqual({ count: 8, passMark: 80 });

        // Merged into what is stored; a value at its default is dropped.
        await setSettings(user, subject.id, { count: 5, focus: 'concepts' });
        expect(await storedOf()).toEqual({ passMark: 80, focus: 'concepts' });
        // A name-only patch leaves them alone.
        expect((await api(user).patch(`/api/subjects/${subject.id}`, { name: 'Algorithms' })).body.data.quizSettings).toMatchObject({ passMark: 80, focus: 'concepts' });

        for (const bad of [{ count: 2 }, { count: 16 }, { count: 8.5 }, { examCount: 4 }, { examCount: 31 }, { passMark: 49 }, { passMark: 101 }, { difficulty: 'brutal' }, { answers: 'spoken' }, { colour: 'red' }, 'hard']) {
            const res = await setSettings(user, subject.id, bad);
            expect(res.status, JSON.stringify(bad)).toBe(400);
        }
        expect(await storedOf()).toEqual({ passMark: 80, focus: 'concepts' });

        const listed = (await api(user).get('/api/subjects')).body.data.find((s: { _id: string }) => s._id === subject.id);
        expect(listed).toMatchObject({ quizSettings: { ...QUIZ_DEFAULTS, passMark: 80, focus: 'concepts' }, quizDefault: false });

        const reset = await setSettings(user, subject.id, null);
        expect(reset.body.data).toMatchObject({ quizSettings: QUIZ_DEFAULTS, quizDefault: true });
        expect(await storedOf()).toBeNull();
        expect(await prisma.subject.count({ where: { id: subject.id, quizSettings: { equals: Prisma.DbNull } } })).toBe(1);

        const stranger = await createLearner(IST);
        expect((await setSettings(stranger, subject.id, { count: 8 })).status).toBe(404);
    });
});

describe('POST /api/recall/sets/:id/answer', () => {
    it('self-marks without a model call: knew → strong, didnt → weak, quote = the source passage', async () => {
        const { user, rev } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        const knew = await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q1', selfMark: 'knew' });
        expect(knew.status).toBe(200);
        expect(knew.body.data).toEqual({ questionId: 'q1', grade: 'strong', feedback: '', quote: sampleQuestions().questions[0]!.sourceQuote, selfMarked: true });
        const didnt = await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q2', selfMark: 'didnt' });
        expect(didnt.body.data).toMatchObject({ questionId: 'q2', grade: 'weak', selfMarked: true });
        expect(fake.calls).toHaveLength(1); // only the questions
    });

    it('grades a typed answer against the notes; re-answering replaces the attempt', async () => {
        const { user, rev } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;

        fake.push(fakeMessage(gradeOutput('partial', 'You named the stack but not why it stays O(n): each element is pushed and popped once.', '')));
        const first = await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q3', answer: '  a stack  ' });
        expect(first.status).toBe(200);
        expect(first.body.data).toEqual({
            questionId: 'q3',
            grade: 'partial',
            feedback: 'You named the stack but not why it stays O(n): each element is pushed and popped once.',
            quote: sampleQuestions().questions[2]!.sourceQuote, // empty quote → the source passage
            selfMarked: false,
        });
        const call = fake.calls[1]!;
        expect(call.fallbacks).toBe('default');
        const blocks = call.messages[0]!.content as Array<{ text: string; cache_control?: unknown }>;
        expect(blocks[0]!.text).toBe((fake.calls[0]!.messages[0]!.content as Array<{ text: string }>)[0]!.text); // same cached notes block
        expect(blocks[1]!.text).toContain('<learner_answer>\na stack\n</learner_answer>');
        expect(blocks[1]!.text).toContain('<answer_key>Each element is pushed once and popped at most once');

        fake.push(fakeMessage(gradeOutput('strong', '', 'Every element is pushed and popped at most once, so it runs in O(n).')));
        const second = await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q3', answer: 'pushed and popped once each, so linear' });
        expect(second.body.data).toMatchObject({ grade: 'strong', feedback: '', selfMarked: false });

        const attempts = await prisma.recallAttempt.findMany({ where: { setId: set.id } });
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({ questionId: 'q3', grade: 'strong', answer: 'pushed and popped once each, so linear', selfMark: null });
        const features = (await usageRows(user.id)).map((r) => r.feature);
        expect(features).toEqual(['recall_questions', 'recall_grade', 'recall_grade']);

        // start again: the attempts come back with the set
        const again = await start(user, rev.id);
        expect(again.body.data.attempts).toEqual([{ questionId: 'q3', grade: 'strong', feedback: '', quote: 'Every element is pushed and popped at most once, so it runs in O(n).', selfMarked: false }]);
    });

    it('400 for a bad body or an unknown question; 409 once finished', async () => {
        const { user, rev } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        const post = (body: object) => api(user).post(`/api/recall/sets/${set.id}/answer`, body);
        expect((await post({ questionId: 'q1' })).status).toBe(400);
        expect((await post({ questionId: 'q1', answer: '   ' })).status).toBe(400);
        expect((await post({ questionId: 'q1', answer: 'x', selfMark: 'knew' })).status).toBe(400);
        expect((await post({ questionId: 'q1', selfMark: 'maybe' })).status).toBe(400);
        const unknown = await post({ questionId: 'q9', selfMark: 'knew' });
        expect(unknown.status).toBe(400);
        expect(unknown.body).toMatchObject({ success: false, code: 'UNKNOWN_QUESTION' });

        await api(user).post(`/api/recall/sets/${set.id}/finish`);
        const late = await post({ questionId: 'q1', selfMark: 'knew' });
        expect(late.status).toBe(409);
        expect(late.body.code).toBe('FINISHED');
    });
});

describe('POST /api/recall/sets/:id/finish', () => {
    it('strong → the revision is completed and the next cycle comes next; a second finish changes nothing', async () => {
        const { user, rev, chain, today } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        for (const q of set.questions) await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: q.id, selfMark: 'knew' });

        const res = await api(user).post(`/api/recall/sets/${set.id}/finish`);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ result: 'strong', effect: { kind: 'advanced', nextDay: addDays(today, 2) }, counts: { strong: 4, partial: 0, weak: 0 } });

        expect(await revisionRow(rev.id)).toMatchObject({ status: 'done' });
        expect(day((await revisionRow(chain[1]!.id)).scheduledFor)).toBe(addDays(today, 2));
        const stored = await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } });
        expect(stored.result).toBe('strong');
        expect(stored.finishedAt).not.toBeNull();
        // The streak service ran (first completion today).
        expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).globalStreak).toBe(1);

        const again = await api(user).post(`/api/recall/sets/${set.id}/finish`);
        expect(again.body.data).toEqual(res.body.data);
        expect(day((await revisionRow(chain[1]!.id)).scheduledFor)).toBe(addDays(today, 2));
        expect(await prisma.revision.count({ where: { topicId: rev.topicId, status: 'done' } })).toBe(1);
    });

    it('partial → the same revision comes back in 2 days (later cycles shift with it)', async () => {
        const { user, rev, chain, today } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        const post = (body: object) => api(user).post(`/api/recall/sets/${set.id}/answer`, body);
        await post({ questionId: 'q1', selfMark: 'knew' });
        await post({ questionId: 'q2', selfMark: 'knew' });
        fake.push(fakeMessage(gradeOutput('partial', 'You missed why it is linear.')));
        await post({ questionId: 'q3', answer: 'a stack' });
        await post({ questionId: 'q4', selfMark: 'didnt' });

        const res = await api(user).post(`/api/recall/sets/${set.id}/finish`);
        expect(res.body.data).toEqual({ result: 'partial', effect: { kind: 'repeat', nextDay: addDays(today, 2) }, counts: { strong: 2, partial: 1, weak: 1 } });
        const moved = await revisionRow(rev.id);
        expect(moved.status).toBe('pending');
        expect(day(moved.scheduledFor)).toBe(addDays(today, 2));
        expect(day((await revisionRow(chain[1]!.id)).scheduledFor)).toBe(addDays(today, 4)); // was today+2
    });

    it('weak → back tomorrow; unanswered questions count as weak', async () => {
        const { user, rev, today } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q1', selfMark: 'knew' });
        const res = await api(user).post(`/api/recall/sets/${set.id}/finish`);
        expect(res.body.data).toEqual({ result: 'weak', effect: { kind: 'tomorrow', nextDay: addDays(today, 1) }, counts: { strong: 1, partial: 0, weak: 3 } });
        expect(day((await revisionRow(rev.id)).scheduledFor)).toBe(addDays(today, 1));
        expect((await revisionRow(rev.id)).status).toBe('pending');
    });

    it('strong on the last cycle → mastered', async () => {
        const done = { status: 'done' as const, completedAt: new Date(Date.now() - 86_400_000) };
        const { user, chain } = await dueTopic({ overrides: { 1: done, 2: done, 3: done, 4: { scheduledFor: todayIn(IST) } } });
        const set = (await start(user, chain[3]!.id)).body.data;
        expect(set.cycleNumber).toBe(4);
        for (const q of set.questions) await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: q.id, selfMark: 'knew' });
        const res = await api(user).post(`/api/recall/sets/${set.id}/finish`);
        expect(res.body.data.effect).toEqual({ kind: 'mastered', nextDay: null });
        expect((await revisionRow(chain[3]!.id)).status).toBe('done');
    });

    it('marked revised elsewhere during the review: the result is kept and the schedule is left alone', async () => {
        const { user, rev, today } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        expect((await api(user).post(`/api/revisions/${rev.id}/complete`)).status).toBe(200);
        const res = await api(user).post(`/api/recall/sets/${set.id}/finish`); // nothing answered → weak
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ result: 'weak', effect: { kind: 'advanced', nextDay: addDays(today, 2) }, counts: { strong: 0, partial: 0, weak: 4 } });
        expect((await revisionRow(rev.id)).status).toBe('done');
    });
});

describe('ownership and auth', () => {
    it("404 for another user's revision or set; 401 without a cookie; 403 for an access token", async () => {
        const { user, rev } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        const stranger = await createLearner(IST);

        const notMine = await start(stranger, rev.id);
        expect(notMine.status).toBe(404);
        expect(notMine.body).toEqual({ success: false, code: 'NOT_FOUND', message: 'Not found' });
        expect((await api(stranger).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q1', selfMark: 'knew' })).status).toBe(404);
        expect((await api(stranger).post(`/api/recall/sets/${set.id}/finish`)).status).toBe(404);

        expect((await request(app).post('/api/recall/start').send({ revisionId: rev.id })).status).toBe(401);
        expect((await request(app).get('/api/ai/usage')).status).toBe(401);

        const { token } = await createTestToken(user);
        const agent = asAgent(token);
        for (const res of [await agent.post('/api/recall/start', { revisionId: rev.id }), await agent.get('/api/ai/usage'), await agent.patch('/api/ai/settings', { capUsd: 5 })]) {
            expect(res.status).toBe(403);
        }
    });
});

describe('503 without CLAUDE_API_KEY', () => {
    it('every AI route says AI_NOT_CONFIGURED', async () => {
        const { user, rev } = await dueTopic();
        process.env.CLAUDE_API_KEY = '';
        try {
            const res = await start(user, rev.id);
            expect(res.status).toBe(503);
            expect(res.body).toEqual({ success: false, code: 'AI_NOT_CONFIGURED', message: expect.any(String) });
            expect((await api(user).get('/api/ai/usage')).status).toBe(503);
            expect((await api(user).patch('/api/ai/settings', { capUsd: 5 })).status).toBe(503);
            expect((await api(user).post('/api/recall/sets/x/finish')).status).toBe(503);
            expect(fake.calls).toHaveLength(0);
        } finally {
            process.env.CLAUDE_API_KEY = 'test-key-not-real';
        }
    });
});

describe('the monthly cap', () => {
    it('402 AI_CAP_REACHED once this month reaches the cap; self-marks and finish still work', async () => {
        const { user, rev } = await dueTopic();
        expect((await api(user).patch('/api/ai/settings', { capUsd: 0.03 })).body.data.capUsd).toBe(0.03);

        const set = (await start(user, rev.id)).body.data; // $0.024 spent
        expect((await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q1', answer: 'decreasing' })).status).toBe(200); // $0.048
        const capped = await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q2', answer: 'a stack' });
        expect(capped.status).toBe(402);
        expect(capped.body).toMatchObject({ success: false, code: 'AI_CAP_REACHED' });
        expect(fake.calls).toHaveLength(2);

        expect((await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q2', selfMark: 'didnt' })).status).toBe(200);
        expect((await api(user).post(`/api/recall/sets/${set.id}/finish`)).status).toBe(200);

        const other = await dueTopic({ user, title: 'Another doc' });
        const blocked = await start(user, other.rev.id);
        expect(blocked.status).toBe(402);
        expect(fake.calls).toHaveLength(2);
    });

    it('only this month counts (the user’s local month)', async () => {
        const { user, rev } = await dueTopic();
        await api(user).patch('/api/ai/settings', { capUsd: 1 });
        await prisma.aiUsage.create({ data: { userId: user.id, feature: 'recall_grade', model: 'claude-opus-5-5', costUsd: '5.000000', createdAt: new Date(Date.now() - 40 * 86_400_000) } });
        expect((await start(user, rev.id)).status).toBe(200);
    });
});

describe('GET /api/ai/usage and PATCH /api/ai/settings', () => {
    it("this month's spend by feature, the call count, the cap (default $50) and the model", async () => {
        const { user, rev } = await dueTopic();
        const set = (await start(user, rev.id)).body.data;
        await api(user).post(`/api/recall/sets/${set.id}/answer`, { questionId: 'q1', answer: 'decreasing' });
        await prisma.aiUsage.create({ data: { userId: user.id, feature: 'recall_questions', model: 'claude-opus-5-5', batch: true, costUsd: '0.012000' } });
        const other = await createLearner(IST);
        await prisma.aiUsage.create({ data: { userId: other.id, feature: 'recall_grade', model: 'claude-opus-5-5', costUsd: '9.000000' } });

        const res = await api(user).get('/api/ai/usage');
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({
            month: todayIn(IST).slice(0, 7),
            spentUsd: 0.06,
            capUsd: 50,
            calls: 3,
            byFeature: { recall_questions: 0.036, recall_grade: 0.024, practice_note: 0, weekly_coach: 0 },
            model: 'claude-opus-5-5',
        });
    });

    it('sets the cap (0–1000, to the cent) and answers with the usage', async () => {
        const user = await createLearner(IST);
        const res = await api(user).patch('/api/ai/settings', { capUsd: 35.556 });
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ capUsd: 35.56, spentUsd: 0, calls: 0 });
        expect((await api(user).get('/api/ai/usage')).body.data.capUsd).toBe(35.56);
        expect((await api(user).patch('/api/ai/settings', { capUsd: 0 })).body.data.capUsd).toBe(0);
        for (const capUsd of [-1, 1000.01, 'abc', null]) {
            const bad = await api(user).patch('/api/ai/settings', { capUsd });
            expect(bad.status).toBe(400);
            expect(bad.body).toMatchObject({ success: false, code: 'INVALID_INPUT' });
        }
    });
});

describe('the nightly Message Batch', () => {
    // Users from earlier tests count as inactive, so each test plans only its own reviews.
    beforeEach(async () => {
        await prisma.user.updateMany({ data: { lastSeenDay: null } });
    });

    it('pre-writes due reviews of active users under their cap, stores the results at half price, and start uses them', async () => {
        const today = todayIn(IST);
        const a = await dueTopic({ seenToday: true, title: 'Due today' });
        const tomorrow = await dueTopic({ user: a.user, title: 'Due tomorrow', overrides: { 1: { scheduledFor: addDays(today, 1) } } });
        const later = await dueTopic({ user: a.user, title: 'Due later', overrides: { 1: { scheduledFor: addDays(today, 5) } } });
        const tooShort = await dueTopic({ user: a.user, title: 'Too short', md: 'Almost nothing.' });
        const overdueTwice = await dueTopic({ user: a.user, title: 'Two cycles due', overrides: { 1: { scheduledFor: addDays(today, -3) }, 2: { scheduledFor: addDays(today, -1) } } });
        const inactive = await dueTopic({ title: 'Inactive user' }); // never opened the app
        const capped = await dueTopic({ seenToday: true, title: 'Capped user' });
        await prisma.aiSettings.create({ data: { userId: capped.user.id, monthlyCapUsd: '0' } });

        const pokes: string[] = [];
        setActiveScheduler({ poke: (name) => void pokes.push(name) });
        const submitted = await submitNightlyRecallBatch();
        setActiveScheduler(null);
        // The quiet scheduler polls an open batch (hosting P1-11).
        expect(pokes).toEqual(['recallPoll']);
        const expected = [a.rev.id, tomorrow.rev.id, overdueTwice.chain[0]!.id];
        expect(submitted.requests).toBe(3);
        const batch = fake.batches.get(submitted.batchId!)!;
        expect(batch.requests.map((r) => r.custom_id).sort()).toEqual([...expected].sort());
        for (const r of batch.requests) {
            expect(r.params).not.toHaveProperty('fallbacks');
            expect(r.params.output_config?.effort).toBe('low');
        }
        for (const skipped of [later.rev.id, tooShort.rev.id, overdueTwice.chain[1]!.id, inactive.rev.id, capped.rev.id]) {
            expect(await prisma.recallSet.count({ where: { revisionId: skipped } })).toBe(0);
        }
        const pending = await prisma.recallSet.findMany({ where: { batchId: submitted.batchId! } });
        expect(pending.map((s) => s.status)).toEqual(['pending', 'pending', 'pending']);
        expect(await prisma.aiBatch.findUniqueOrThrow({ where: { id: submitted.batchId! } })).toMatchObject({ requestCount: 3, endedAt: null });

        // A second run the same night adds nothing.
        expect((await submitNightlyRecallBatch()).requests).toBe(0);

        // Still processing: nothing stored.
        expect(await pollRecallBatches()).toEqual({ open: 1, stored: 0 });

        fake.endBatch(submitted.batchId!, [
            succeededLine(a.rev.id),
            erroredLine(tomorrow.rev.id),
            succeededLine(overdueTwice.chain[0]!.id, fakeMessage('not json')),
        ]);
        expect(await pollRecallBatches()).toEqual({ open: 1, stored: 1 });
        expect(await pollRecallBatches()).toEqual({ open: 0, stored: 0 });

        const byRevision = async (revisionId: string) => prisma.recallSet.findFirstOrThrow({ where: { revisionId } });
        expect(await byRevision(a.rev.id)).toMatchObject({ status: 'ready', error: null });
        expect(await byRevision(tomorrow.rev.id)).toMatchObject({ status: 'failed' });
        expect((await byRevision(overdueTwice.chain[0]!.id)).status).toBe('failed');
        expect((await prisma.aiBatch.findUniqueOrThrow({ where: { id: submitted.batchId! } })).endedAt).not.toBeNull();

        const usage = await usageRows(a.user.id);
        expect(usage).toHaveLength(2); // the two billed (succeeded) requests
        for (const row of usage) {
            expect(row).toMatchObject({ feature: 'recall_questions', batch: true });
            expect(Number(row.costUsd)).toBeCloseTo(DEFAULT_COST_USD / 2, 6);
        }

        // The ready set opens without a model call.
        const ready = await start(a.user, a.rev.id);
        expect(ready.status).toBe(200);
        expect(ready.body.data.questions).toHaveLength(4);
        expect(fake.calls).toHaveLength(0);

        // A failed one is written on demand, in the same row.
        const failedSet = await byRevision(tomorrow.rev.id);
        const rewritten = await start(a.user, tomorrow.rev.id);
        expect(rewritten.body.data.id).toBe(failedSet.id);
        expect(fake.calls).toHaveLength(1);
        expect(await byRevision(tomorrow.rev.id)).toMatchObject({ status: 'ready', batchId: null });
    });

    // QUIZ_TESTS_PLAN §4.3: both halves need the count (the result arrives hours after the plan).
    it("follows the subject's quiz settings: the request says them, the pending row keeps them, and 8 of 10 questions are stored", async () => {
        const a = await dueTopic({ seenToday: true, title: 'Eight questions' });
        await api(a.user).patch(`/api/subjects/${a.topic.subjectId}`, { quizSettings: { count: 8, focus: 'concepts' } });
        const submitted = await submitNightlyRecallBatch();
        expect(submitted.requests).toBe(1);
        const req = fake.batches.get(submitted.batchId!)!.requests[0]!;
        const task = (req.params.messages[0]!.content as Array<{ text: string }>)[1]!.text;
        expect(task.split('\n').slice(-2)).toEqual(['Kind of question: concepts. Mostly recall and explain.', 'Write exactly 8 questions.']);

        const pending = await prisma.recallSet.findFirstOrThrow({ where: { revisionId: a.rev.id } });
        expect(pending).toMatchObject({ status: 'pending', settings: { ...QUIZ_DEFAULTS, count: 8, focus: 'concepts' } });

        fake.endBatch(submitted.batchId!, [succeededLine(a.rev.id, fakeMessage(sampleQuestions(10)))]);
        expect(await pollRecallBatches()).toEqual({ open: 1, stored: 1 });
        const ready = await prisma.recallSet.findUniqueOrThrow({ where: { id: pending.id } });
        expect(ready.status).toBe('ready');
        expect((ready.questions as unknown[]).length).toBe(8);

        // The same settings at start: the set opens without a model call.
        expect((await start(a.user, a.rev.id)).body.data.questions).toHaveLength(8);
        expect(fake.calls).toHaveLength(0);
    });

    // Stage 5: the poller keeps the options only when the pending row's settings asked for multiple choice.
    it('multiple choice: the planned request says it and the stored set has options; a typed row drops them', async () => {
        const a = await dueTopic({ seenToday: true, title: 'Choice' });
        const b = await dueTopic({ user: a.user, title: 'Typed' });
        await prisma.subject.update({ where: { id: a.topic.subjectId }, data: { quizSettings: { answers: 'choice' } } });
        const submitted = await submitNightlyRecallBatch();
        expect(submitted.requests).toBe(2);
        const reqOf = (id: string) => fake.batches.get(submitted.batchId!)!.requests.find((r) => r.custom_id === id)!;
        const taskText = (id: string) => (reqOf(id).params.messages[0]!.content as Array<{ text: string }>)[1]!.text;
        expect(taskText(a.rev.id).split('\n').slice(-2)).toEqual([CHOICE_LINE, 'Write the questions.']);
        expect(taskText(b.rev.id)).not.toContain('Answer format');

        fake.endBatch(submitted.batchId!, [succeededLine(a.rev.id, fakeMessage(sampleChoiceQuestions(4))), succeededLine(b.rev.id, fakeMessage(sampleChoiceQuestions(4)))]);
        expect(await pollRecallBatches()).toEqual({ open: 1, stored: 1 });
        const questionsOf = async (revisionId: string) => parseStoredQuestions((await prisma.recallSet.findFirstOrThrow({ where: { revisionId } })).questions);
        expect((await questionsOf(a.rev.id)).every((q) => q.options?.length === 4 && typeof q.correct === 'number')).toBe(true);
        expect((await questionsOf(b.rev.id)).every((q) => q.options === undefined)).toBe(true);
    });

    it('a review started before its batch ends is written on demand; the batch result is billed but not stored', async () => {
        const a = await dueTopic({ seenToday: true });
        const submitted = await submitNightlyRecallBatch();
        expect(submitted.requests).toBe(1);

        fake.push(fakeMessage(sampleQuestions(3)));
        const started = await start(a.user, a.rev.id);
        expect(started.body.data.questions).toHaveLength(3);

        fake.endBatch(submitted.batchId!); // 4 questions for the same revision
        await pollRecallBatches();
        const sets = await prisma.recallSet.findMany({ where: { revisionId: a.rev.id } });
        expect(sets).toHaveLength(1);
        expect(sets[0]!.status).toBe('ready');
        expect((sets[0]!.questions as unknown[]).length).toBe(3);
        expect((await usageRows(a.user.id)).map((r) => r.batch)).toEqual([false, true]);
    });
});
