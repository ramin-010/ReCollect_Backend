// QUIZ_TESTS_PLAN stage 4 (§4.5, §5.2's doc half): the app's own test of a doc, through the real app and Postgres with a
// fake Claude (tests/helpers/claude.ts; no real AI call). Start writes one set with the subject's settings; a second
// start resumes it; fresh replaces it (and a failed fresh keeps it); "Knew it" is refused; a typed answer is graded
// against the doc; finish stores the percent, the pass mark of the start and the verdict, moves no review, and names a
// due review only when one is due; DELETE takes an unfinished app test only; tokens can read tests but not start one.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import app from '../../src/app';
import request from 'supertest';
import { prisma } from '../../src/db/prisma';
import { addDays, today as todayIn } from '../../src/services/learning';
import { docJsonToYjsState } from '../../src/services/docs/docContent';
import { markdownToDocJson } from '../../src/services/docs/markdown/docMarkdown';
import { setAiClientForTests } from '../../src/services/claude/client';
import { CHOICE_LINE, QUESTIONS_SYSTEM_PROMPT } from '../../src/services/recall/prompts';
import { parseStoredQuestions } from '../../src/services/recall/output';
import { api, createChainRows, createLearner, createSubjectRow } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';
import { FakeClaude, fakeMessage, gradeOutput, sampleChoiceQuestions, sampleQuestions } from '../helpers/claude';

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

/** A learner's lesson: a subject (with these quiz settings), a doc with notes, its topic; a chain when asked. */
async function lesson(opts: { quiz?: Record<string, string | number>; md?: string; chainFrom?: 'yesterday' | 'today' } = {}) {
    const user = await createLearner(IST);
    const subject = await createSubjectRow(user.id);
    if (opts.quiz) await prisma.subject.update({ where: { id: subject.id }, data: { quizSettings: opts.quiz } });
    const doc = await prisma.doc.create({ data: { userId: user.id, title: 'Monotonic stack', yjsState: docJsonToYjsState(markdownToDocJson(opts.md ?? NOTES)) } });
    const topic = await prisma.topic.create({ data: { userId: user.id, subjectId: subject.id, docId: doc.id, title: 'Monotonic stack' } });
    const today = todayIn(IST);
    const chain = opts.chainFrom ? await createChainRows(user.id, { topicId: topic.id }, opts.chainFrom === 'yesterday' ? addDays(today, -1) : today) : [];
    return { user, subject, doc, topic, chain };
}

const startTest = (user: { id: string }, body: object) => api(user).post('/api/tests', body);
const answer = (user: { id: string }, setId: string, body: object) => api(user).post(`/api/recall/sets/${setId}/answer`, body);
const finish = (user: { id: string }, setId: string) => api(user).post(`/api/recall/sets/${setId}/finish`);
const userText = (i: number) => (fake.calls[i]!.messages[0]!.content as Array<{ text: string }>).map((b) => b.text);

describe('POST /api/tests: start, resume, start over', () => {
    it('writes one test with the subject’s settings (auto is medium for a test), and a second start resumes it', async () => {
        const { user, subject, doc, topic } = await lesson({ quiz: { count: 6, passMark: 80, focus: 'applied' } });
        fake.push(fakeMessage(sampleQuestions(6)));
        const res = await startTest(user, { docId: doc.id });
        expect(res.status).toBe(200);
        const set = res.body.data;
        expect(set).toMatchObject({ kind: 'test', feedback: 'each', passMark: 80, docId: doc.id, docTitle: 'Monotonic stack', revisionId: '', subject: { _id: subject.id, name: 'DSA' } });
        expect(set.questions).toHaveLength(6);
        expect(JSON.stringify(set)).not.toContain('answerKey');

        // One question call: the system prompt is the review's, the task says it is a test, and carries the settings.
        expect(fake.calls).toHaveLength(1);
        expect((fake.calls[0]!.system as Array<{ text: string }>)[0]!.text).toBe(QUESTIONS_SYSTEM_PROMPT);
        const task = userText(0)[1]!;
        expect(task.startsWith('This is a test of these notes, not a scheduled review')).toBe(true);
        expect(task).toContain('Difficulty: medium.');
        expect(task).toContain('Kind of question: applied.');
        expect(task.endsWith('Write exactly 6 questions.')).toBe(true);
        expect(task).not.toContain('This is review');
        expect(userText(0)[0]).toContain('A monotonic stack keeps its elements in decreasing order.');

        const rows = await prisma.recallSet.findMany({ where: { userId: user.id } });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ kind: 'test', source: 'app', docId: doc.id, topicId: topic.id, subjectId: subject.id, revisionId: null, cycleNumber: 0, passMark: 80, finishedAt: null, scorePct: null });
        expect(rows[0]!.settings).toMatchObject({ count: 6, passMark: 80, focus: 'applied', difficulty: 'auto' });
        expect(await prisma.aiUsage.count({ where: { userId: user.id, feature: 'recall_questions' } })).toBe(1);

        // Resume: the same set with its answers, no call; GET /api/tests names it live.
        expect((await answer(user, set.id, { questionId: 'q1', selfMark: 'didnt' })).status).toBe(200);
        const again = await startTest(user, { docId: doc.id });
        expect(again.body.data.id).toBe(set.id);
        expect(again.body.data.attempts).toEqual([expect.objectContaining({ questionId: 'q1', grade: 'weak', selfMarked: true })]);
        expect(fake.calls).toHaveLength(1);
        const read = await api(user).get(`/api/tests?docId=${doc.id}`);
        expect(read.body.data).toMatchObject({ live: set.id, tests: [], canTest: true });
    });

    it('fresh writes a new test in place of the unfinished one; a fresh start that fails keeps the old one', async () => {
        const { user, doc } = await lesson();
        const first = (await startTest(user, { docId: doc.id })).body.data;
        await answer(user, first.id, { questionId: 'q1', selfMark: 'didnt' });

        fake.push(fakeMessage('Here are some questions!'));
        const failed = await startTest(user, { docId: doc.id, fresh: true });
        expect(failed.status).toBe(502);
        expect((await prisma.recallSet.findMany({ where: { userId: user.id }, select: { id: true } })).map((s) => s.id)).toEqual([first.id]);

        const fresh = await startTest(user, { docId: doc.id, fresh: true });
        expect(fresh.status).toBe(200);
        expect(fresh.body.data.id).not.toBe(first.id);
        expect(fresh.body.data.attempts).toEqual([]);
        // The earlier test's questions are listed (not repeated) in the new request.
        expect(userText(2)[1]).toContain('Questions from earlier reviews and tests of these notes');
        const sets = await prisma.recallSet.findMany({ where: { userId: user.id }, select: { id: true } });
        expect(sets.map((s) => s.id)).toEqual([fresh.body.data.id]);
        expect(await prisma.recallAttempt.count({ where: { setId: first.id } })).toBe(0);
    });

    it('422 for too little text, 404 for a doc in the trash or another person’s, 400 for an unknown key', async () => {
        const { user } = await lesson();
        const short = await prisma.doc.create({ data: { userId: user.id, title: 'Short', yjsState: docJsonToYjsState(markdownToDocJson('Just a line.')) } });
        const res = await startTest(user, { docId: short.id });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('NO_CONTENT');

        const other = await lesson();
        expect((await startTest(user, { docId: other.doc.id })).status).toBe(404);
        await prisma.doc.update({ where: { id: other.doc.id }, data: { trashedAt: new Date() } });
        expect((await startTest(other.user, { docId: other.doc.id })).status).toBe(404);
        expect((await startTest(user, { docId: short.id, subjectId: 'x' })).status).toBe(400);
        expect(fake.calls).toHaveLength(0);
    });

    it('a token cannot start a test (403) but still reads them (200, canTest); DELETE takes only an unfinished app test', async () => {
        const { user, doc } = await lesson();
        const { token } = await createTestToken(user);
        const agent = asAgent(token);
        expect((await agent.post('/api/tests', { docId: doc.id })).status).toBe(403);
        const read = await agent.get(`/api/tests?docId=${doc.id}`);
        expect(read.status).toBe(200);
        expect(read.body.data.canTest).toBe(true);
        expect((await request(app).delete('/api/tests/x').set('Authorization', `Bearer ${token}`)).status).toBe(403);

        const set = (await startTest(user, { docId: doc.id })).body.data;
        const other = await lesson();
        expect((await api(other.user).delete(`/api/tests/${set.id}`)).status).toBe(404);
        expect((await api(user).delete(`/api/tests/${set.id}`)).body.data).toEqual({ deleted: true });
        expect(await prisma.recallSet.count({ where: { id: set.id } })).toBe(0);

        // A finished test and an agent's recorded one are history: not deleted here.
        const done = (await startTest(user, { docId: doc.id })).body.data;
        await finish(user, done.id);
        expect((await api(user).delete(`/api/tests/${done.id}`)).status).toBe(404);
        const recorded = await agent.post('/api/agent/tests', { docId: doc.id, questions: [{ prompt: 'Why?', grade: 'strong' }] });
        expect(recorded.status).toBe(201);
        expect((await api(user).delete(`/api/tests/${recorded.body.data.id}`)).status).toBe(404);
        expect(await prisma.recallSet.count({ where: { userId: user.id } })).toBe(2);
    });

    it('canTest: his own doc with enough words or pages; not a short one, nor a doc shared with him', async () => {
        const { user, doc } = await lesson();
        const words = (id: string, text: string) => prisma.$executeRaw`UPDATE "Doc" SET "searchText" = ${text} WHERE "id" = ${id}`;
        await words(doc.id, 'A monotonic stack keeps its elements in decreasing order. '.repeat(4));
        expect((await api(user).get(`/api/tests?docId=${doc.id}`)).body.data.canTest).toBe(true);
        await words(doc.id, 'Too short.');
        expect((await api(user).get(`/api/tests?docId=${doc.id}`)).body.data.canTest).toBe(false);
        await prisma.doc.create({ data: { userId: user.id, title: 'A page', parentId: doc.id } });
        expect((await api(user).get(`/api/tests?docId=${doc.id}`)).body.data.canTest).toBe(true);

        const friend = await createLearner(IST);
        await prisma.docCollaborator.create({ data: { docId: doc.id, userId: friend.id, role: 'editor' } });
        expect((await api(friend).get(`/api/tests?docId=${doc.id}`)).body.data.canTest).toBe(false);
    });
});

describe('answering and finishing a test', () => {
    it('refuses "Knew it" (400 NO_SELF_MARK); "Didn’t know" is weak and opens a weak spot; a typed answer is graded against the doc', async () => {
        const { user, doc, topic } = await lesson();
        fake.push(fakeMessage(sampleQuestions(5)));
        const set = (await startTest(user, { docId: doc.id })).body.data;

        const knew = await answer(user, set.id, { questionId: 'q1', selfMark: 'knew' });
        expect(knew.status).toBe(400);
        expect(knew.body.code).toBe('NO_SELF_MARK');

        const didnt = await answer(user, set.id, { questionId: 'q1', selfMark: 'didnt' });
        expect(didnt.body.data).toMatchObject({ grade: 'weak', selfMarked: true });
        const spots = await prisma.weakSpot.findMany({ where: { userId: user.id } });
        expect(spots).toHaveLength(1);
        expect(spots[0]).toMatchObject({ topicId: topic.id, status: 'open', source: 'recall' });

        fake.push(fakeMessage(gradeOutput('partial', 'You left out why it is O(n).', 'Every element is pushed and popped at most once')));
        const typed = await answer(user, set.id, { questionId: 'q2', answer: 'Each element goes in and out once' });
        expect(typed.body.data).toMatchObject({ grade: 'partial', feedback: 'You left out why it is O(n).', selfMarked: false });
        // The grade request carries the doc's notes (never "no longer available").
        expect(userText(1)[0]).toContain('Every element is pushed and popped at most once, so it runs in O(n).');
        expect(await prisma.aiUsage.count({ where: { userId: user.id, feature: 'recall_grade' } })).toBe(1);
    });

    it('finish: the percent, the pass mark of the start and the verdict; no review moves; a due review is named; idempotent', async () => {
        const { user, subject, doc, topic } = await lesson({ chainFrom: 'yesterday' });
        const before = JSON.stringify(await prisma.revision.findMany({ where: { topicId: topic.id }, orderBy: { cycleNumber: 'asc' } }));
        fake.push(fakeMessage(sampleQuestions(5)));
        const set = (await startTest(user, { docId: doc.id })).body.data;
        // The subject's mark changes during the test: the test keeps the mark it started with (70).
        await prisma.subject.update({ where: { id: subject.id }, data: { quizSettings: { passMark: 90 } } });
        for (const q of ['q1', 'q2', 'q3', 'q4']) {
            fake.push(fakeMessage(gradeOutput('strong')));
            expect((await answer(user, set.id, { questionId: q, answer: 'A full answer' })).status).toBe(200);
        }
        // q5 is left unanswered: weak.
        const res = await finish(user, set.id);
        expect(res.status).toBe(200);
        const rev = await prisma.revision.findFirstOrThrow({ where: { topicId: topic.id, cycleNumber: 1 } });
        // The three-way result stays the review's rule (one weak answer keeps it partial); the verdict is the percent's.
        expect(res.body.data).toEqual({
            result: 'partial',
            effect: { kind: 'none', nextDay: null },
            counts: { strong: 4, partial: 0, weak: 1 },
            scorePct: 80,
            passMark: 70,
            passed: true,
            review: { revisionId: rev.id },
        });
        expect(JSON.stringify(await prisma.revision.findMany({ where: { topicId: topic.id }, orderBy: { cycleNumber: 'asc' } }))).toBe(before);
        expect(await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } })).toMatchObject({ scorePct: 80, passMark: 70, passed: true, result: 'partial', finishedAt: expect.any(Date) });

        // Idempotent; then it is history: no answer, no resume.
        expect((await finish(user, set.id)).body.data).toEqual(res.body.data);
        expect((await answer(user, set.id, { questionId: 'q5', selfMark: 'didnt' })).status).toBe(409);
        const read = (await api(user).get(`/api/tests?docId=${doc.id}`)).body.data;
        expect(read).toMatchObject({ live: null, review: { revisionId: rev.id } });
        expect(read.tests[0]).toMatchObject({ id: set.id, scorePct: 80, passed: true, passMark: 70, source: 'app', agentName: null, questions: 5 });
        // The unanswered question counts as weak, and the history lists it as missed.
        expect(read.tests[0].missed).toEqual([{ question: expect.any(String), grade: 'weak', feedback: 'Not answered.' }]);
    });

    it('not passed, and no review named when none is due; a page in a lesson puts its weak spots on the lesson', async () => {
        const { user, doc, topic } = await lesson({ chainFrom: 'today' });
        fake.push(fakeMessage(sampleQuestions(5)));
        const set = (await startTest(user, { docId: doc.id })).body.data;
        fake.push(fakeMessage(gradeOutput('strong')));
        await answer(user, set.id, { questionId: 'q1', answer: 'A full answer' });
        fake.push(fakeMessage(gradeOutput('partial')));
        await answer(user, set.id, { questionId: 'q2', answer: 'Half of it' });
        const out = (await finish(user, set.id)).body.data;
        expect(out).toMatchObject({ scorePct: 30, passMark: 70, passed: false, review: null, effect: { kind: 'none', nextDay: null } });

        const page = await prisma.doc.create({ data: { userId: user.id, title: 'Next greater element', parentId: doc.id, yjsState: docJsonToYjsState(markdownToDocJson(NOTES)) } });
        fake.push(fakeMessage(sampleQuestions(5)));
        const pageSet = (await startTest(user, { docId: page.id })).body.data;
        expect(await prisma.recallSet.findUniqueOrThrow({ where: { id: pageSet.id } })).toMatchObject({ topicId: null, docId: page.id, kind: 'test' });
        await answer(user, pageSet.id, { questionId: 'q3', selfMark: 'didnt' });
        expect(await prisma.weakSpot.findMany({ where: { userId: user.id }, select: { topicId: true } })).toEqual([{ topicId: topic.id }]);
        expect((await finish(user, pageSet.id)).body.data).toMatchObject({ scorePct: 0, passed: false, review: null });
    });
});

// QUIZ_TESTS_PLAN stage 5: multiple choice. A chosen option is graded by code with no model call; the right option's
// position never leaves the server before its question is answered.
describe('multiple choice', () => {
    const storedQuestions = async (setId: string) => parseStoredQuestions((await prisma.recallSet.findUniqueOrThrow({ where: { id: setId } })).questions);

    it('the start JSON has the options and never correct; a right and a wrong choice make no model call and grade strong / weak', async () => {
        const { user, doc, topic } = await lesson({ quiz: { answers: 'choice' } });
        fake.push(fakeMessage(sampleChoiceQuestions(5)));
        const set = (await startTest(user, { docId: doc.id })).body.data;
        expect(userText(0)[1]!.split('\n').slice(-3)).toEqual(['Difficulty: medium.', CHOICE_LINE, 'Write exactly 5 questions.']);
        expect(set.answers).toBe('choice');
        expect(set.questions).toHaveLength(5);
        for (const q of set.questions) expect(q.options).toHaveLength(4);
        expect(JSON.stringify(set)).not.toContain('correct');
        expect(JSON.stringify(set)).not.toContain('answerKey');

        // Stored in the server's shuffled order; the stored position is still the right option (the sample's first).
        const stored = await storedQuestions(set.id);
        expect(set.questions.map((q: { options: string[] }) => q.options)).toEqual(stored.map((q) => q.options));
        stored.forEach((q, i) => expect(q.options![q.correct!]).toBe(sampleChoiceQuestions(5).questions[i]!.options[0]));

        const right = stored[0]!.correct!;
        const strong = await answer(user, set.id, { questionId: 'q1', choice: right });
        expect(strong.status).toBe(200);
        expect(strong.body.data).toEqual({ questionId: 'q1', grade: 'strong', feedback: '', quote: stored[0]!.sourceQuote, selfMarked: false, correct: right, choice: right });
        const wrong = (stored[1]!.correct! + 1) % 4;
        const weak = await answer(user, set.id, { questionId: 'q2', choice: wrong });
        expect(weak.body.data).toMatchObject({ grade: 'weak', selfMarked: false, correct: stored[1]!.correct, choice: wrong, quote: stored[1]!.sourceQuote });
        expect(weak.body.data.feedback).toBe(`You chose "${stored[1]!.options![wrong]}"; the answer is "${stored[1]!.options![stored[1]!.correct!]}".`);
        // No model call, no grading cost.
        expect(fake.calls).toHaveLength(1);
        expect(await prisma.aiUsage.count({ where: { userId: user.id, feature: 'recall_grade' } })).toBe(0);
        // Each attempt keeps the option's text; the weak one opened a weak spot on the lesson.
        expect(await prisma.recallAttempt.findMany({ where: { setId: set.id }, orderBy: { questionId: 'asc' }, select: { questionId: true, answer: true, grade: true, selfMark: true } })).toEqual([
            { questionId: 'q1', answer: stored[0]!.options![right], grade: 'strong', selfMark: null },
            { questionId: 'q2', answer: stored[1]!.options![wrong], grade: 'weak', selfMark: null },
        ]);
        expect(await prisma.weakSpot.findMany({ where: { userId: user.id }, select: { topicId: true } })).toEqual([{ topicId: topic.id }]);

        // 0 is a choice like any other (not a missing one).
        const zero = await answer(user, set.id, { questionId: 'q3', choice: 0 });
        expect(zero.status).toBe(200);
        expect(zero.body.data).toMatchObject({ grade: stored[2]!.correct === 0 ? 'strong' : 'weak', choice: 0 });
        // "Didn't know" is weak and says which one was right.
        expect((await answer(user, set.id, { questionId: 'q4', selfMark: 'didnt' })).body.data).toMatchObject({ grade: 'weak', selfMarked: true, correct: stored[3]!.correct, choice: null });

        // Resumed: an answered question's attempt names the right and the chosen option; the open one still has no correct.
        const again = (await startTest(user, { docId: doc.id })).body.data;
        expect(again.attempts[0]).toMatchObject({ questionId: 'q1', correct: right, choice: right });
        expect(JSON.stringify(again.questions)).not.toContain('correct');
        expect(fake.calls).toHaveLength(1);

        // Finish: the percent by code (q5 unanswered is weak).
        const strongs = 1 + (stored[2]!.correct === 0 ? 1 : 0);
        expect((await finish(user, set.id)).body.data).toMatchObject({ counts: { strong: strongs, partial: 0, weak: 5 - strongs }, scorePct: strongs * 20, passed: false });
    });

    it('a question with three options is typed: a choice for it is 400; bad choices are 400; a typed answer on a choice question is still graded', async () => {
        const { user, doc } = await lesson({ quiz: { answers: 'choice' } });
        const output = sampleChoiceQuestions(3);
        output.questions[1] = { ...output.questions[1]!, options: output.questions[1]!.options.slice(0, 3) };
        fake.push(fakeMessage(output));
        const set = (await startTest(user, { docId: doc.id })).body.data;
        expect(set.questions.map((q: { options?: string[] }) => !!q.options)).toEqual([true, false, true]);
        const typed = await answer(user, set.id, { questionId: 'q2', choice: 1 });
        expect(typed.status).toBe(400);
        expect(typed.body.code).toBe('NOT_MULTIPLE_CHOICE');
        for (const bad of [{ choice: 4 }, { choice: -1 }, { choice: 1.5 }, { choice: '1' }, { choice: 1, selfMark: 'didnt' }, { choice: 0, answer: 'x' }]) {
            expect((await answer(user, set.id, { questionId: 'q1', ...bad })).status, JSON.stringify(bad)).toBe(400);
        }
        // An app that knows no options sends a typed answer: the AI grades it as before (Q12).
        fake.push(fakeMessage(gradeOutput('strong')));
        const old = await answer(user, set.id, { questionId: 'q1', answer: 'Decreasing from bottom to top' });
        expect(old.body.data).toMatchObject({ grade: 'strong', selfMarked: false, correct: expect.any(Number) });
        expect(fake.calls).toHaveLength(2);
        expect(await prisma.recallAttempt.count({ where: { setId: set.id } })).toBe(1);
    });

    it('typed settings: options the model sends anyway are dropped, and the request asks for none', async () => {
        const { user, doc } = await lesson();
        fake.push(fakeMessage(sampleChoiceQuestions(5)));
        const set = (await startTest(user, { docId: doc.id })).body.data;
        expect(set.answers).toBe('typed');
        expect(set.questions.every((q: { options?: string[] }) => q.options === undefined)).toBe(true);
        expect(userText(0)[1]).not.toContain('Answer format');
        expect((await storedQuestions(set.id)).every((q) => q.options === undefined && q.correct === undefined)).toBe(true);
    });
});
