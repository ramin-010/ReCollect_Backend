// QUIZ_TESTS_PLAN stage 6 (§4.6, §5.2's subject half): the app's own exam on a subject's lessons, through the real app
// and Postgres with a fake Claude (tests/helpers/claude.ts; no real AI call). The lessons are the done ones in path order
// unless topicIds chooses; fewer than two with notes is 422; answers are held until the end (Q6) and a typed one is
// graded without the notes; finishing gives each lesson's row and every answer; weak spots land on each question's
// lesson. Also the scoring hole stage 5 found: in a test or an exam the first answer to a question stands (409
// ALREADY_ANSWERED, before any model call), while a review's re-answer still replaces its attempt.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { addDays, today as todayIn } from '../../src/services/learning';
import { docJsonToYjsState } from '../../src/services/docs/docContent';
import { markdownToDocJson } from '../../src/services/docs/markdown/docMarkdown';
import { setAiClientForTests } from '../../src/services/claude/client';
import { CHOICE_LINE } from '../../src/services/recall/prompts';
import { parseStoredQuestions } from '../../src/services/recall/output';
import { api, createChainRows, createLearner, createSubjectRow } from '../helpers/learning';
import { FakeClaude, fakeMessage, gradeOutput, sampleChoiceQuestions, sampleExamQuestions, sampleQuestions } from '../helpers/claude';

const IST = 'Asia/Kolkata';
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

const notes = (topic: string) => `## ${topic}

${topic} is a lesson with enough notes to ask about. The first idea of ${topic} is the one a learner must not forget, and the second idea explains why the first one holds.

## Pitfalls

The usual mistake with ${topic} is to skip the edge cases.`;

type Status = 'planned' | 'in_progress' | 'done' | 'skipped';

/** A subject (with these quiz settings) and its lessons: a doc each and its topic, at these places on the path. */
async function subjectWith(lessons: Array<{ title: string; status: Status; place: number; md?: string }>, quiz?: Record<string, string | number>) {
    const user = await createLearner(IST);
    const subject = await createSubjectRow(user.id, 'System Design');
    if (quiz) await prisma.subject.update({ where: { id: subject.id }, data: { quizSettings: quiz } });
    const rows: Array<{ title: string; docId: string; topicId: string }> = [];
    for (const l of lessons) {
        const doc = await prisma.doc.create({ data: { userId: user.id, title: l.title, yjsState: docJsonToYjsState(markdownToDocJson(l.md ?? notes(l.title))) } });
        const topic = await prisma.topic.create({ data: { userId: user.id, subjectId: subject.id, docId: doc.id, title: l.title, status: l.status, sortOrder: l.place } });
        rows.push({ title: l.title, docId: doc.id, topicId: topic.id });
    }
    const by = (title: string) => rows.find((r) => r.title === title)!;
    return { user, subject, rows, by };
}

const start = (user: { id: string }, body: object) => api(user).post('/api/tests', body);
const answer = (user: { id: string }, setId: string, body: object) => api(user).post(`/api/recall/sets/${setId}/answer`, body);
const finish = (user: { id: string }, setId: string) => api(user).post(`/api/recall/sets/${setId}/finish`);
const userText = (i: number) => (fake.calls[i]!.messages[0]!.content as Array<{ text: string }>).map((b) => b.text);

describe('POST /api/tests { subjectId }: the lessons and the request', () => {
    it('default lessons: the done ones in path order; a short one is left out; the task, the settings, each question’s lesson', async () => {
        // Places out of creation order: the path reads Caching (1), Queues (2), Sharding (3), CDN (4), Short (5).
        const { user, subject, by } = await subjectWith([
            { title: 'Sharding', status: 'done', place: 3 },
            { title: 'Caching', status: 'done', place: 1 },
            { title: 'CDN', status: 'planned', place: 4 },
            { title: 'Queues', status: 'in_progress', place: 2 },
            { title: 'Short', status: 'done', place: 5, md: 'Just a line.' },
        ]);
        fake.push(fakeMessage(sampleExamQuestions(6, ['L1', 'L2', 'L1', 'L2', 'L9', 'L2'])));
        const res = await start(user, { subjectId: subject.id });
        expect(res.status).toBe(200);
        const set = res.body.data;
        expect(set).toMatchObject({ kind: 'exam', feedback: 'end', passMark: 70, docId: null, revisionId: '', docTitle: 'System Design', subject: { _id: subject.id, name: 'System Design' } });
        expect(set.lessons).toEqual([
            { docId: by('Caching').docId, title: 'Caching', cut: false },
            { docId: by('Sharding').docId, title: 'Sharding', cut: false },
        ]);
        expect(set.leftOut).toEqual(['Short']);
        expect(set.questions).toHaveLength(6);
        // A question carries no lesson, key, quote or right option (the lessons are listed apart, without questions).
        expect(JSON.stringify(set.questions)).not.toMatch(/answerKey|docId|sourceQuote|correct/);

        // One call: the done lessons as L1, L2 in path order (cached), then the exam's task with its settings.
        expect(fake.calls).toHaveLength(1);
        const [block, task] = userText(0);
        expect(block!.indexOf('<doc id="L1">\n<title>Caching</title>')).toBe(0);
        expect(block).toContain('<doc id="L2">\n<title>Sharding</title>');
        expect(block).not.toContain('Queues');
        expect(block).not.toContain('CDN');
        expect(task!.startsWith('This is an exam on the subject "System Design": 2 lessons')).toBe(true);
        expect(task!.split('\n').slice(-2)).toEqual(['Difficulty: hard.', 'Write exactly 15 questions.']);
        expect(task).toContain('There are no earlier exams on this subject.');

        // Stored: kind exam, no doc, each question's lesson (L9 names no lesson: none).
        const row = await prisma.recallSet.findFirstOrThrow({ where: { userId: user.id } });
        expect(row).toMatchObject({ kind: 'exam', source: 'app', docId: null, topicId: null, subjectId: subject.id, revisionId: null, passMark: 70, finishedAt: null });
        expect(parseStoredQuestions(row.questions).map((q) => q.docId ?? null)).toEqual([by('Caching').docId, by('Sharding').docId, by('Caching').docId, by('Sharding').docId, null, by('Sharding').docId]);
        expect(await prisma.aiUsage.count({ where: { userId: user.id, feature: 'recall_questions' } })).toBe(1);
        expect((await api(user).get(`/api/tests/summary?subjectId=${subject.id}`)).body.data.liveExam).toBe(row.id);
    });

    it('topicIds chooses (any status; another subject’s or an unknown id is ignored); choice and the exam count follow the settings', async () => {
        const { user, subject, by } = await subjectWith(
            [
                { title: 'Caching', status: 'done', place: 1 },
                { title: 'Queues', status: 'planned', place: 2 },
                { title: 'Sharding', status: 'in_progress', place: 3 },
            ],
            { examCount: 8, answers: 'choice', difficulty: 'medium' }
        );
        const other = await subjectWith([{ title: 'Elsewhere', status: 'done', place: 1 }]);
        fake.push(fakeMessage(sampleExamQuestions(8, ['L1', 'L2'], { choice: true })));
        const res = await start(user, { subjectId: subject.id, topicIds: [by('Sharding').topicId, by('Queues').topicId, other.by('Elsewhere').topicId, 'cmnotatopic000000000000000'] });
        expect(res.status).toBe(200);
        expect(res.body.data.lessons.map((l: { title: string }) => l.title)).toEqual(['Queues', 'Sharding']);
        expect(res.body.data.answers).toBe('choice');
        expect(userText(0)[1]!.split('\n').slice(-3)).toEqual(['Difficulty: medium.', CHOICE_LINE, 'Write exactly 8 questions.']);
        expect(userText(0)[0]).not.toContain('Caching');
    });

    it('fewer than two lessons with notes is 422 NOT_ENOUGH_LESSONS, with no call; another person’s subject is 404', async () => {
        const { user, subject } = await subjectWith([
            { title: 'Caching', status: 'done', place: 1 },
            { title: 'Short', status: 'done', place: 2, md: 'Just a line.' },
            { title: 'Queues', status: 'planned', place: 3 },
        ]);
        const res = await start(user, { subjectId: subject.id });
        expect(res.status).toBe(422);
        expect(res.body.code).toBe('NOT_ENOUGH_LESSONS');
        expect(res.body.message).toBe('An exam needs two lessons with notes. Test the lesson instead.');
        expect(fake.calls).toHaveLength(0);
        const stranger = await createLearner(IST);
        expect((await start(stranger, { subjectId: subject.id })).status).toBe(404);
        // Exactly one of docId and subjectId.
        expect((await start(user, { subjectId: subject.id, docId: subject.id })).status).toBe(400);
    });
});

describe('answering an exam: held until the end', () => {
    it('a typed answer is held and graded without the notes; a choice is held with no call; the first answer stands; a resume shows nothing of the grades', async () => {
        const { user, subject, by } = await subjectWith(
            [
                { title: 'Caching', status: 'done', place: 1 },
                { title: 'Sharding', status: 'done', place: 2 },
            ],
            { answers: 'choice' }
        );
        // q1 and q3 typed (three options fall back to typed), q2 and q4 multiple choice.
        const output = sampleExamQuestions(4, ['L1', 'L2'], { choice: true });
        for (const i of [0, 2]) output.questions[i] = { ...output.questions[i]!, options: output.questions[i]!.options.slice(0, 3) };
        fake.push(fakeMessage(output));
        const set = (await start(user, { subjectId: subject.id })).body.data;
        expect(set.questions.map((q: { options?: string[] }) => !!q.options)).toEqual([false, true, false, true]);

        fake.push(fakeMessage(gradeOutput('partial', 'You left out the second idea.', 'the second idea explains why the first one holds')));
        const typed = await answer(user, set.id, { questionId: 'q1', answer: 'The first idea is the one to keep.' });
        expect(typed.status).toBe(200);
        expect(typed.body.data).toEqual({ questionId: 'q1', held: true });
        // The grading request carries no lesson's notes: the question, its key and quote only.
        expect(fake.calls).toHaveLength(2);
        const [gradeBlock, gradeTask] = userText(1);
        expect(gradeBlock).toBe('<doc>\n(The notes are no longer available.)\n</doc>');
        expect(gradeTask).toContain('<learner_answer>');
        expect(JSON.stringify(fake.calls[1]!.messages)).not.toContain('is a lesson with enough notes');

        const stored = parseStoredQuestions((await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } })).questions);
        const wrong = (stored[1]!.correct! + 1) % 4;
        const choice = await answer(user, set.id, { questionId: 'q2', choice: wrong });
        expect(choice.body.data).toEqual({ questionId: 'q2', held: true });
        expect((await answer(user, set.id, { questionId: 'q3', selfMark: 'didnt' })).body.data).toEqual({ questionId: 'q3', held: true });
        expect((await answer(user, set.id, { questionId: 'q4', selfMark: 'knew' })).body.code).toBe('NO_SELF_MARK');
        expect(fake.calls).toHaveLength(2);
        expect(await prisma.recallAttempt.findMany({ where: { setId: set.id }, orderBy: { questionId: 'asc' }, select: { questionId: true, grade: true } })).toEqual([
            { questionId: 'q1', grade: 'partial' },
            { questionId: 'q2', grade: 'weak' },
            { questionId: 'q3', grade: 'weak' },
        ]);

        // The first answer stands: a second answer (typed, a choice, a self-mark) is 409 with no model call.
        for (const again of [{ questionId: 'q1', answer: 'Another try' }, { questionId: 'q2', choice: stored[1]!.correct }, { questionId: 'q3', selfMark: 'didnt' }]) {
            const res = await answer(user, set.id, again);
            expect(res.status, JSON.stringify(again)).toBe(409);
            expect(res.body.code).toBe('ALREADY_ANSWERED');
        }
        expect(fake.calls).toHaveLength(2);
        expect((await prisma.recallAttempt.findFirstOrThrow({ where: { setId: set.id, questionId: 'q2' } })).grade).toBe('weak');

        // Weak spots on each question's lesson: q2 is Sharding's (L2), q3 Caching's (L1).
        const spots = await prisma.weakSpot.findMany({ where: { userId: user.id }, select: { topicId: true }, orderBy: { createdAt: 'asc' } });
        expect(spots.map((s) => s.topicId).sort()).toEqual([by('Caching').topicId, by('Sharding').topicId].sort());

        // Resumed: the same set, answered questions held, nothing of the grades, the feedback, the quotes or the right option.
        const again = await start(user, { subjectId: subject.id });
        expect(again.body.data.id).toBe(set.id);
        expect(again.body.data.attempts).toEqual([
            { questionId: 'q1', held: true },
            { questionId: 'q2', held: true },
            { questionId: 'q3', held: true },
        ]);
        expect(JSON.stringify([again.body.data.attempts, again.body.data.questions])).not.toMatch(/"grade"|"feedback"|"quote"|"correct"|"choice"|"selfMarked"/);
        expect(again.body.data.feedback).toBe('end');
        expect(fake.calls).toHaveLength(2);
    });

    it('finish: the percent, each lesson’s row in path order, every answer with its grade; review null; idempotent; weak spots stay', async () => {
        const { user, subject, by } = await subjectWith(
            [
                { title: 'Sharding', status: 'done', place: 2 },
                { title: 'Caching', status: 'done', place: 1 },
            ],
            { answers: 'choice', passMark: 60 }
        );
        // Questions name L2 (Sharding) first, so the rows' path order is not the questions' order.
        fake.push(fakeMessage(sampleExamQuestions(4, ['L2', 'L1'], { choice: true })));
        const set = (await start(user, { subjectId: subject.id })).body.data;
        const stored = parseStoredQuestions((await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } })).questions);
        await answer(user, set.id, { questionId: 'q1', choice: stored[0]!.correct });
        await answer(user, set.id, { questionId: 'q2', choice: stored[1]!.correct });
        await answer(user, set.id, { questionId: 'q3', selfMark: 'didnt' });
        // q4 is left unanswered: weak.
        const res = await finish(user, set.id);
        expect(res.status).toBe(200);
        const out = res.body.data;
        expect(out).toMatchObject({ result: 'weak', effect: { kind: 'none', nextDay: null }, counts: { strong: 2, partial: 0, weak: 2 }, scorePct: 50, passMark: 60, passed: false, review: null });
        expect(out.lessons).toEqual([
            { docId: by('Caching').docId, title: 'Caching', counts: { strong: 1, partial: 0, weak: 1 }, scorePct: 50 },
            { docId: by('Sharding').docId, title: 'Sharding', counts: { strong: 1, partial: 0, weak: 1 }, scorePct: 50 },
        ]);
        expect(out.answers).toEqual([
            { questionId: 'q1', docId: by('Sharding').docId, answered: true, answer: stored[0]!.options![stored[0]!.correct!], grade: 'strong', feedback: '', quote: stored[0]!.sourceQuote, correct: stored[0]!.correct, choice: stored[0]!.correct },
            { questionId: 'q2', docId: by('Caching').docId, answered: true, answer: stored[1]!.options![stored[1]!.correct!], grade: 'strong', feedback: '', quote: stored[1]!.sourceQuote, correct: stored[1]!.correct, choice: stored[1]!.correct },
            { questionId: 'q3', docId: by('Sharding').docId, answered: true, answer: null, grade: 'weak', feedback: '', quote: stored[2]!.sourceQuote, correct: stored[2]!.correct, choice: null },
            { questionId: 'q4', docId: by('Caching').docId, answered: false, answer: null, grade: 'weak', feedback: 'Not answered.', quote: stored[3]!.sourceQuote, correct: stored[3]!.correct, choice: null },
        ]);
        expect(await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } })).toMatchObject({ scorePct: 50, passMark: 60, passed: false, finishedAt: expect.any(Date) });
        // Idempotent (the stored outcome keeps its rows and answers); then history: no answer, a new start writes a new exam.
        expect((await finish(user, set.id)).body.data).toEqual(out);
        expect((await answer(user, set.id, { questionId: 'q4', selfMark: 'didnt' })).body.code).toBe('FINISHED');
        const summary = (await api(user).get(`/api/tests/summary?subjectId=${subject.id}`)).body.data;
        expect(summary.liveExam).toBeNull();
        expect(summary.exams[0]).toMatchObject({ id: set.id, scorePct: 50, passed: false, passMark: 60, questions: 4, source: 'app', agentName: null });
        // Its questions are the next exam's earlier ones (not repeated).
        fake.push(fakeMessage(sampleExamQuestions(4, ['L1', 'L2'])));
        expect((await start(user, { subjectId: subject.id })).body.data.id).not.toBe(set.id);
        expect(userText(1)[1]).toContain("Questions from this subject's last exams");
    });

    it('a typed exam answer whose grading fails stores nothing, so trying again is allowed', async () => {
        const { user, subject } = await subjectWith([
            { title: 'Caching', status: 'done', place: 1 },
            { title: 'Sharding', status: 'done', place: 2 },
        ]);
        fake.push(fakeMessage(sampleExamQuestions(3, ['L1', 'L2'])));
        const set = (await start(user, { subjectId: subject.id })).body.data;
        fake.push(fakeMessage('not json'));
        expect((await answer(user, set.id, { questionId: 'q1', answer: 'Keep the first idea.' })).status).toBe(502);
        expect(await prisma.recallAttempt.count({ where: { setId: set.id } })).toBe(0);
        fake.push(fakeMessage(gradeOutput('strong')));
        expect((await answer(user, set.id, { questionId: 'q1', answer: 'Keep the first idea.' })).body.data).toEqual({ questionId: 'q1', held: true });
    });

    it('fresh writes a new exam in place of the unfinished one (its answers go); a failed fresh keeps it', async () => {
        const { user, subject } = await subjectWith([
            { title: 'Caching', status: 'done', place: 1 },
            { title: 'Sharding', status: 'done', place: 2 },
        ]);
        fake.push(fakeMessage(sampleExamQuestions(3, ['L1', 'L2'])));
        const first = (await start(user, { subjectId: subject.id })).body.data;
        await answer(user, first.id, { questionId: 'q1', selfMark: 'didnt' });
        fake.push(fakeMessage('Here are some questions!'));
        expect((await start(user, { subjectId: subject.id, fresh: true })).status).toBe(502);
        expect((await prisma.recallSet.findMany({ where: { userId: user.id }, select: { id: true } })).map((s) => s.id)).toEqual([first.id]);
        fake.push(fakeMessage(sampleExamQuestions(3, ['L1', 'L2'])));
        const fresh = (await start(user, { subjectId: subject.id, fresh: true })).body.data;
        expect(fresh.id).not.toBe(first.id);
        expect(fresh.attempts).toEqual([]);
        expect((await prisma.recallSet.findMany({ where: { userId: user.id }, select: { id: true } })).map((s) => s.id)).toEqual([fresh.id]);
    });
});

// The scoring hole stage 5 found: once the right answer is shown, a second request could turn a wrong answer right.
describe('the first answer stands in a test; a review still replaces', () => {
    async function lesson() {
        const user = await createLearner(IST);
        const subject = await createSubjectRow(user.id);
        const doc = await prisma.doc.create({ data: { userId: user.id, title: 'Monotonic stack', yjsState: docJsonToYjsState(markdownToDocJson(notes('Monotonic stack'))) } });
        const topic = await prisma.topic.create({ data: { userId: user.id, subjectId: subject.id, docId: doc.id, title: 'Monotonic stack' } });
        return { user, subject, doc, topic };
    }

    it('a test: a choice once checked cannot be changed, nor a typed answer re-graded (409 ALREADY_ANSWERED, no call)', async () => {
        const { user, subject, doc } = await lesson();
        await prisma.subject.update({ where: { id: subject.id }, data: { quizSettings: { answers: 'choice' } } });
        fake.push(fakeMessage(sampleChoiceQuestions(3)));
        const set = (await start(user, { docId: doc.id })).body.data;
        const stored = parseStoredQuestions((await prisma.recallSet.findUniqueOrThrow({ where: { id: set.id } })).questions);
        const wrong = (stored[0]!.correct! + 1) % 4;
        const first = await answer(user, set.id, { questionId: 'q1', choice: wrong });
        expect(first.body.data).toMatchObject({ grade: 'weak', correct: stored[0]!.correct });
        // The right option is now known: choosing it again is refused, and the weak answer stands.
        const second = await answer(user, set.id, { questionId: 'q1', choice: stored[0]!.correct });
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('ALREADY_ANSWERED');
        expect((await answer(user, set.id, { questionId: 'q1', answer: stored[0]!.options![stored[0]!.correct!] })).body.code).toBe('ALREADY_ANSWERED');
        expect(fake.calls).toHaveLength(1);
        expect((await prisma.recallAttempt.findFirstOrThrow({ where: { setId: set.id, questionId: 'q1' } })).grade).toBe('weak');
        expect((await finish(user, set.id)).body.data.counts).toEqual({ strong: 0, partial: 0, weak: 3 });
    });

    it('a review: re-answering still replaces the attempt, as before', async () => {
        const { user, topic } = await lesson();
        const [rev] = await createChainRows(user.id, { topicId: topic.id }, addDays(todayIn(IST), -1));
        fake.push(fakeMessage(sampleQuestions(3)));
        const set = (await api(user).post('/api/recall/start', { revisionId: rev!.id })).body.data;
        expect((await answer(user, set.id, { questionId: 'q1', selfMark: 'didnt' })).body.data).toMatchObject({ grade: 'weak' });
        const again = await answer(user, set.id, { questionId: 'q1', selfMark: 'knew' });
        expect(again.status).toBe(200);
        expect(again.body.data).toMatchObject({ grade: 'strong' });
        expect(await prisma.recallAttempt.findMany({ where: { setId: set.id }, select: { grade: true } })).toEqual([{ grade: 'strong' }]);
    });
});
