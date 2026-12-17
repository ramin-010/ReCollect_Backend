// QUIZ_TESTS_PLAN stage 3 (§4.4, §4.7, §5.3): a test or an exam a chat asked and scored, recorded through the token API
// (POST /api/agent/tests, record_test), and its readers: a doc's tests, a subject's summary, the recall route's tests
// and the path's marks. No AI call anywhere: the agent's grades are the input; the percent and the verdict are Kaaga's.
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { addDays, today as todayIn } from '../../src/services/learning';
import { coachWindow } from '../../src/services/coach/evidence';
import { loadCoachRows } from '../../src/services/coach/coach.service';
import { getStand } from '../../src/services/mirror/stand.service';
import { recordAgentTest } from '../../src/services/recall/tests.service';
import { api, chainDays, createChainRows, createLearner, createSubjectRow, createTopicRow } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';

type User = { id: string };
type Grade = 'strong' | 'partial' | 'weak';
const IST = 'Asia/Kolkata';

async function setup() {
    const user = await createLearner(IST);
    const agent = asAgent((await createTestToken(user)).token, 'Claude');
    return { user, agent };
}

const q = (prompt: string, grade: Grade, extra: Record<string, string> = {}) => ({ prompt, answer: `My answer to ${prompt}`, grade, feedback: grade === 'strong' ? '' : `Missed a point on ${prompt}`, ...extra });

/** The brief's sitting: 8 questions, two partial and one weak (6 of 8, so 75%). */
const eight = (weak = 'What does the C in CAP stand for?') => [
    q('Q1 partitions', 'strong'),
    q('Q2 consistency', 'partial'),
    q('Q3 availability', 'strong'),
    q(weak, 'weak'),
    q('Q5 trade-offs', 'strong'),
    q('Q6 PACELC', 'partial'),
    q('Q7 examples', 'strong'),
    q('Q8 quorum', 'strong'),
];

const undo = (user: User, editId: string) => api(user).post(`/api/agent/edits/${editId}/undo`);
/** An instant on a local (IST) day. */
const at = (day: string, time = '12:00') => new Date(`${day}T${time}:00+05:30`);

describe('a test a chat ran, recorded (QUIZ_TESTS_PLAN stage 3)', () => {
    it("a lesson's test: 75% passes the mark of 70; stored as the agent's, a weak spot on the lesson, logged; every reader shows it", async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc, topic } = await createTopicRow(user.id, subject.id, 'CAP Theorem');

        const res = await agent.post('/api/agent/tests', { docId: doc.id, questions: eight() });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        const t = res.body.data;
        expect(t).toMatchObject({
            kind: 'test',
            title: 'CAP Theorem',
            docId: doc.id,
            subject: { _id: subject.id, name: 'System Design' },
            questions: 8,
            counts: { strong: 5, partial: 2, weak: 1 },
            scorePct: 75,
            passMark: 70,
            passed: true,
            weak: ['What does the C in CAP stand for?'],
            review: null,
        });
        expect(t.settings).toMatchObject({ count: 5, passMark: 70 });

        const set = await prisma.recallSet.findUniqueOrThrow({ where: { id: t.id }, include: { attempts: { orderBy: { questionId: 'asc' } } } });
        expect(set).toMatchObject({ kind: 'test', source: 'agent', agentName: 'Claude', model: 'agent', status: 'ready', docId: doc.id, topicId: topic.id, subjectId: subject.id, revisionId: null, cycleNumber: 0, scorePct: 75, passMark: 70, passed: true, result: 'partial' });
        expect(set.finishedAt).not.toBeNull();
        expect(set.settings).toMatchObject({ count: 5, passMark: 70 });
        expect(set.outcome).toEqual({ result: 'partial', effect: { kind: 'none', nextDay: null }, counts: { strong: 5, partial: 2, weak: 1 }, scorePct: 75, passMark: 70, passed: true, review: null });
        expect(set.attempts).toHaveLength(8);
        expect(set.attempts[1]).toMatchObject({ questionId: 'q2', answer: 'My answer to Q2 consistency', grade: 'partial', feedback: 'Missed a point on Q2 consistency', selfMark: null });

        expect(await prisma.weakSpot.findMany({ where: { userId: user.id }, select: { topicId: true, subjectId: true, text: true, status: true, source: true } })).toEqual([
            { topicId: topic.id, subjectId: null, text: 'What does the C in CAP stand for?', status: 'open', source: 'recall' },
        ]);
        // Logged without a doc: a recorded test changes no doc ("From agents" lists changed docs).
        expect(await prisma.agentEdit.findUniqueOrThrow({ where: { id: t.editId }, select: { kind: true, entityId: true, docId: true, agentName: true, summary: true } })).toEqual({
            kind: 'test_record',
            entityId: t.id,
            docId: null,
            agentName: 'Claude',
            summary: 'Recorded a test on "CAP Theorem": 75%, passed (pass mark 70%, 8 questions)',
        });

        // The doc's tests, with the questions missed in their order.
        const read = await agent.get(`/api/tests?docId=${doc.id}`);
        expect(read.status, JSON.stringify(read.body)).toBe(200);
        expect(read.body.data).toMatchObject({ doc: { _id: doc.id, title: 'CAP Theorem' }, subject: { _id: subject.id, name: 'System Design' }, live: null, review: null });
        expect(read.body.data.settings).toMatchObject({ count: 5, passMark: 70 });
        expect(read.body.data.tests).toEqual([
            {
                id: t.id,
                kind: 'test',
                at: set.finishedAt!.toISOString(),
                scorePct: 75,
                passed: true,
                passMark: 70,
                counts: { strong: 5, partial: 2, weak: 1 },
                questions: 8,
                source: 'agent',
                agentName: 'Claude',
                missed: [
                    { question: 'Q2 consistency', grade: 'partial', feedback: 'Missed a point on Q2 consistency' },
                    { question: 'What does the C in CAP stand for?', grade: 'weak', feedback: 'Missed a point on What does the C in CAP stand for?' },
                    { question: 'Q6 PACELC', grade: 'partial', feedback: 'Missed a point on Q6 PACELC' },
                ],
            },
        ]);
        // The recall route (get_quiz_results): the test beside the review sittings, which stay reviews only.
        const recall = await agent.get(`/api/topics/${topic.id}/recall`);
        expect(recall.status).toBe(200);
        expect(recall.body.data.tests.map((x: { id: string }) => x.id)).toEqual([t.id]);
        expect(recall.body.data.sets).toEqual([]);
        expect((await agent.get(`/api/topics/${doc.id}/recall?by=doc`)).body.data.tests).toHaveLength(1);
        // The path (get_path's marks).
        const path = await agent.get(`/api/subjects/${subject.id}/path`);
        expect(path.body.data.topics[0].test).toEqual({ scorePct: 75, passed: true, at: set.finishedAt!.toISOString() });
    });

    it("an exam on a subject (by name): each question's lesson, weak spots on it or on the subject, a share per lesson; a docId of no lesson is kept without one", async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const a = await createTopicRow(user.id, subject.id, 'Caching');
        const b = await createTopicRow(user.id, subject.id, 'Sharding');
        const loose = await prisma.doc.create({ data: { userId: user.id, title: 'Loose doc' } });

        const res = await agent.post('/api/agent/tests', {
            subject: 'system design',
            questions: [
                q('What is cache-aside?', 'strong', { docId: a.doc.id }),
                q('When does write-through hurt?', 'weak', { docId: a.doc.id }),
                q('Pick a shard key for chats', 'partial', { docId: b.doc.id }),
                q('What is a hot shard?', 'strong', { docId: b.doc.id }),
                q('A question from elsewhere', 'weak', { docId: loose.id }),
            ],
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        // 2 strong, 1 partial, 2 weak: 2½ of 5 = 50%.
        expect(res.body.data).toMatchObject({
            kind: 'exam',
            title: 'System Design',
            docId: null,
            subject: { _id: subject.id, name: 'System Design' },
            scorePct: 50,
            passMark: 70,
            passed: false,
            review: null,
            notLessons: [loose.id],
            lessons: [
                { docId: a.doc.id, title: 'Caching', counts: { strong: 1, partial: 0, weak: 1 }, scorePct: 50 },
                { docId: b.doc.id, title: 'Sharding', counts: { strong: 1, partial: 1, weak: 0 }, scorePct: 75 },
            ],
        });
        const set = await prisma.recallSet.findUniqueOrThrow({ where: { id: res.body.data.id } });
        expect(set).toMatchObject({ kind: 'exam', subjectId: subject.id, docId: null, topicId: null, revisionId: null, passed: false });
        expect((set.questions as Array<{ docId?: string }>).map((x) => x.docId ?? null)).toEqual([a.doc.id, a.doc.id, b.doc.id, b.doc.id, null]);
        expect(await prisma.weakSpot.findMany({ where: { userId: user.id }, orderBy: { text: 'asc' }, select: { topicId: true, subjectId: true, text: true } })).toEqual([
            { topicId: null, subjectId: subject.id, text: 'A question from elsewhere' },
            { topicId: a.topic.id, subjectId: null, text: 'When does write-through hurt?' },
        ]);
        const sum = await agent.get(`/api/tests/summary?subjectId=${subject.id}`);
        expect(sum.status, JSON.stringify(sum.body)).toBe(200);
        expect(sum.body.data.exams).toEqual([{ id: set.id, at: set.finishedAt!.toISOString(), scorePct: 50, passed: false, passMark: 70, questions: 5, source: 'agent', agentName: 'Claude' }]);
        // An exam is no lesson's test.
        expect(sum.body.data.lessons.map((l: { latest: unknown }) => l.latest)).toEqual([null, null]);
    });

    it('exactly one of docId and subject; 1 to 40 questions; grades as words; a doc they cannot read is 404; a token without learning:write is refused', async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'DSA');
        const { doc } = await createTopicRow(user.id, subject.id, 'Binary search');
        const stranger = await createLearner(IST);
        const theirs = await prisma.doc.create({ data: { userId: stranger.id, title: 'Private' } });
        const one = [q('One', 'strong')];

        for (const body of [
            { docId: doc.id, subject: 'DSA', questions: one },
            { questions: one },
            { docId: doc.id, questions: [] },
            { docId: doc.id, questions: Array.from({ length: 41 }, (_, i) => q(`Q${i}`, 'strong')) },
            { docId: doc.id, questions: [{ prompt: 'One', grade: 'good' }] },
            { docId: doc.id, questions: [{ prompt: '  ', grade: 'weak' }] },
            { docId: doc.id, questions: [{ prompt: 'x'.repeat(401), grade: 'weak' }] },
        ]) {
            const res = await agent.post('/api/agent/tests', body);
            expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
        }
        expect((await agent.post('/api/agent/tests', { docId: theirs.id, questions: one })).status).toBe(404);
        expect((await agent.post('/api/agent/tests', { subject: 'Physics', questions: one })).status).toBe(404);
        expect((await agent.get(`/api/tests?docId=${theirs.id}`)).status).toBe(404);
        expect((await agent.get('/api/tests/summary?subjectId=nope')).status).toBe(404);

        const reader = asAgent((await createTestToken(user, ['read'])).token, 'Reader');
        const refused = await reader.post('/api/agent/tests', { docId: doc.id, questions: one });
        expect(refused.status).toBe(403);
        expect((await reader.get(`/api/tests?docId=${doc.id}`)).status).toBe(200);
        expect((await reader.get(`/api/tests/summary?subjectId=${subject.id}`)).status).toBe(200);
        expect(await prisma.recallSet.count({ where: { userId: user.id } })).toBe(0);
    });

    it("the mark is kept on the sitting: a later change of the subject's mark rewrites nothing, and the next test is judged by the new one", async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc } = await createTopicRow(user.id, subject.id, 'CAP Theorem');
        const first = (await agent.post('/api/agent/tests', { docId: doc.id, questions: eight() })).body.data;
        expect(first).toMatchObject({ scorePct: 75, passMark: 70, passed: true });

        expect((await api(user).patch(`/api/subjects/${subject.id}`, { quizSettings: { passMark: 80, count: 8 } })).status).toBe(200);
        const read = (await agent.get(`/api/tests?docId=${doc.id}`)).body.data;
        expect(read.settings).toMatchObject({ passMark: 80, count: 8 });
        expect(read.tests[0]).toMatchObject({ id: first.id, scorePct: 75, passMark: 70, passed: true });

        const second = (await agent.post('/api/agent/tests', { docId: doc.id, questions: eight() })).body.data;
        expect(second).toMatchObject({ scorePct: 75, passMark: 80, passed: false });
        expect(second.settings.count).toBe(8);
        const after = (await agent.get(`/api/tests?docId=${doc.id}`)).body.data.tests;
        expect(after.map((x: { id: string; passed: boolean }) => [x.id, x.passed])).toEqual([
            [second.id, false],
            [first.id, true],
        ]);
    });

    it('Undo: the sitting goes, with the weak spots it made that are still open; one he cleared since stays; one open before stays; one it opened again is cleared again', async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc, topic } = await createTopicRow(user.id, subject.id, 'CAP Theorem');
        const spot = (text: string, status: 'open' | 'cleared', clearedAt: Date | null = null) =>
            prisma.weakSpot.create({ data: { userId: user.id, topicId: topic.id, text, textKey: text.toLowerCase(), status, clearedAt, source: 'session' } });
        const openBefore = await spot('Old open', 'open');
        const clearedBefore = await spot('Old cleared', 'cleared', new Date('2026-12-01T10:00:00Z'));

        const res = await agent.post('/api/agent/tests', {
            docId: doc.id,
            questions: [q('Old open', 'weak'), q('Old cleared', 'weak'), q('New one', 'weak'), q('Another new', 'weak'), q('Fine', 'strong')],
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        expect(res.body.data).toMatchObject({ scorePct: 20, passed: false });
        const status = async () =>
            Object.fromEntries((await prisma.weakSpot.findMany({ where: { userId: user.id }, select: { text: true, status: true, clearedAt: true } })).map((w) => [w.text, `${w.status}${w.clearedAt ? ` ${w.clearedAt.toISOString().slice(0, 10)}` : ''}`]));
        expect(await status()).toEqual({ 'Old open': 'open', 'Old cleared': 'open', 'New one': 'open', 'Another new': 'open' });
        // He clears one of the new ones in the app meanwhile.
        await prisma.weakSpot.updateMany({ where: { userId: user.id, text: 'Another new' }, data: { status: 'cleared', clearedAt: new Date('2026-12-18T09:00:00Z') } });

        const undone = await undo(user, res.body.data.editId);
        expect(undone.status, JSON.stringify(undone.body)).toBe(200);
        expect(await prisma.recallSet.findUnique({ where: { id: res.body.data.id } })).toBeNull();
        expect(await prisma.recallAttempt.count({ where: { setId: res.body.data.id } })).toBe(0);
        expect(await status()).toEqual({ 'Old open': 'open', 'Old cleared': 'cleared 2026-12-01', 'Another new': 'cleared 2026-12-18' });
        expect((await prisma.weakSpot.findUniqueOrThrow({ where: { id: openBefore.id } })).status).toBe('open');
        expect((await prisma.weakSpot.findUniqueOrThrow({ where: { id: clearedBefore.id } })).clearedAt).toEqual(new Date('2026-12-01T10:00:00Z'));
        expect((await agent.get(`/api/tests?docId=${doc.id}`)).body.data.tests).toEqual([]);
        expect((await prisma.agentEdit.findUniqueOrThrow({ where: { id: res.body.data.editId } })).undoneAt).not.toBeNull();
    });

    it('the summary: lessons in path order with their latest test (a newer fail outlives an older pass); passed and testable', async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const lesson = async (title: string, status: 'planned' | 'in_progress' | 'done' | 'skipped', sortOrder: number) => {
            const t = await createTopicRow(user.id, subject.id, title);
            await prisma.topic.update({ where: { id: t.topic.id }, data: { status, sortOrder } });
            return t;
        };
        const c = await lesson('C planned', 'planned', 3);
        const a = await lesson('A done', 'done', 1);
        const e = await lesson('E skipped', 'skipped', 4);
        const b = await lesson('B in progress', 'in_progress', 2);
        await prisma.topic.create({ data: { userId: user.id, subjectId: subject.id, title: 'D no doc', status: 'done', sortOrder: 5 } });

        const pass = (docId: string) => agent.post('/api/agent/tests', { docId, questions: eight() });
        const failAll = (docId: string) => agent.post('/api/agent/tests', { docId, questions: [q('One', 'weak'), q('Two', 'weak')] });
        expect((await pass(a.doc.id)).status).toBe(201);
        const aFail = (await failAll(a.doc.id)).body.data;
        const bPass = (await pass(b.doc.id)).body.data;
        const cPass = (await pass(c.doc.id)).body.data;

        const sum = (await agent.get(`/api/tests/summary?subjectId=${subject.id}`)).body.data;
        expect(sum.subject).toEqual({ _id: subject.id, name: 'System Design' });
        expect(sum.settings).toMatchObject({ passMark: 70 });
        expect(sum.lessons.map((l: { title: string; status: string; latest: { id: string; passed: boolean; scorePct: number } | null }) => [l.title, l.status, l.latest && [l.latest.id, l.latest.passed, l.latest.scorePct]])).toEqual([
            ['A done', 'done', [aFail.id, false, 0]],
            ['B in progress', 'in_progress', [bPass.id, true, 75]],
            ['C planned', 'planned', [cPass.id, true, 75]],
            ['E skipped', 'skipped', null],
        ]);
        // Passed: B and C. Testable: A and B (done, in progress) and C (tested already), never E untested.
        expect([sum.passed, sum.testable]).toEqual([2, 3]);
        expect(sum.lessons[0].latest).toMatchObject({ source: 'agent', agentName: 'Claude' });
        expect(sum.exams).toEqual([]);
        // The path gives each lesson its latest too.
        const path = (await agent.get(`/api/subjects/${subject.id}/path`)).body.data;
        expect(path.topics.map((t: { title: string; test: { passed: boolean } | null }) => [t.title, t.test?.passed ?? null])).toEqual([
            ['A done', false],
            ['B in progress', true],
            ['C planned', true],
            ['E skipped', null],
            ['D no doc', null],
        ]);
    });

    it("a due review is named (the doc's own, due today or earlier), and a test moves no review", async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc, topic } = await createTopicRow(user.id, subject.id, 'CAP Theorem');
        const today = todayIn(IST);
        const chain = await createChainRows(user.id, { topicId: topic.id }, addDays(today, -1)); // review 1 due today
        const before = await chainDays({ topicId: topic.id });
        const topicBefore = await prisma.topic.findUniqueOrThrow({ where: { id: topic.id } });

        const res = await agent.post('/api/agent/tests', { docId: doc.id, questions: eight() });
        expect(res.body.data.review).toEqual({ revisionId: chain[0]!.id });
        expect((await agent.get(`/api/tests?docId=${doc.id}`)).body.data.review).toEqual({ revisionId: chain[0]!.id });
        expect(await chainDays({ topicId: topic.id })).toEqual(before);
        expect(await prisma.topic.findUniqueOrThrow({ where: { id: topic.id } })).toEqual(topicBefore);
    });

    it('a doc in no subject: the defaults, no weak spot anywhere; a page in a lesson: its weak spot on the lesson', async () => {
        const { user, agent } = await setup();
        const loose = await prisma.doc.create({ data: { userId: user.id, title: 'Loose' } });
        const alone = (await agent.post('/api/agent/tests', { docId: loose.id, questions: [q('Lost', 'weak'), q('Kept', 'strong')] })).body.data;
        expect(alone).toMatchObject({ subject: null, passMark: 70, scorePct: 50, passed: false, weak: ['Lost'] });
        expect(await prisma.weakSpot.count({ where: { userId: user.id } })).toBe(0);
        expect(await prisma.recallSet.findUniqueOrThrow({ where: { id: alone.id } })).toMatchObject({ topicId: null, subjectId: null });

        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc, topic } = await createTopicRow(user.id, subject.id, 'Caching');
        const page = await prisma.doc.create({ data: { userId: user.id, title: 'Eviction', parentId: doc.id } });
        const onPage = (await agent.post('/api/agent/tests', { docId: page.id, questions: [q('LRU vs LFU', 'weak')] })).body.data;
        expect(onPage.subject).toEqual({ _id: subject.id, name: 'System Design' });
        expect(await prisma.recallSet.findUniqueOrThrow({ where: { id: onPage.id } })).toMatchObject({ topicId: null, subjectId: subject.id, docId: page.id });
        expect(await prisma.weakSpot.findMany({ where: { userId: user.id }, select: { topicId: true, text: true } })).toEqual([{ topicId: topic.id, text: 'LRU vs LFU' }]);
        // A page's test is the page's, not its lesson's.
        expect((await agent.get(`/api/tests?docId=${page.id}`)).body.data.tests).toHaveLength(1);
        expect((await agent.get(`/api/tests?docId=${doc.id}`)).body.data.tests).toHaveLength(0);
    });

    it("the coach's week and Where you stand count review sittings only", async () => {
        const user = await createLearner(IST);
        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc, topic } = await createTopicRow(user.id, subject.id, 'CAP Theorem');
        const today = todayIn(IST);
        const yesterday = at(addDays(today, -1));
        await recordAgentTest({ userId: user.id, agentName: 'Claude', tokenId: null }, { docId: doc.id, questions: eight() }, yesterday);
        await recordAgentTest({ userId: user.id, agentName: 'Claude', tokenId: null }, { subject: subject.id, questions: eight() }, yesterday);
        // One review sitting beside them, so the zero below is the filter's, not an empty table's.
        const [rev] = await createChainRows(user.id, { topicId: topic.id }, addDays(today, -2));
        await prisma.recallSet.create({
            data: {
                userId: user.id,
                revisionId: rev!.id,
                docId: doc.id,
                cycleNumber: 1,
                questions: [{ id: 'q1', kind: 'recall', prompt: 'P', answerKey: 'K', sourceQuote: '' }],
                status: 'ready',
                model: 'test',
                finishedAt: yesterday,
                result: 'strong',
                attempts: { create: [{ questionId: 'q1', grade: 'strong', createdAt: yesterday }] },
            },
        });
        const rows = await loadCoachRows(user.id, { today, tz: IST }, coachWindow(today));
        expect(rows.recall).toHaveLength(1);
        expect(rows.recall[0]!.result).toBe('strong');
        const stand = await getStand(user.id);
        expect(stand.periods.week.current.recall).toEqual({ sets: 1, strong: 1, partial: 0, weak: 0 });
        expect(await prisma.recallSet.count({ where: { userId: user.id } })).toBe(3);
    });

    it('deleting the subject takes its tests and exams; undoing it brings them back with their answers', async () => {
        const { user, agent } = await setup();
        const subject = await createSubjectRow(user.id, 'System Design');
        const { doc } = await createTopicRow(user.id, subject.id, 'CAP Theorem');
        const other = await createSubjectRow(user.id, 'Other');
        const kept = await createTopicRow(user.id, other.id, 'Elsewhere');
        await agent.post('/api/agent/tests', { docId: doc.id, questions: eight() });
        await agent.post('/api/agent/tests', { subject: subject.id, questions: [q('Exam one', 'strong', { docId: doc.id }), q('Exam two', 'partial', { docId: doc.id })] });
        const elsewhere = (await agent.post('/api/agent/tests', { docId: kept.doc.id, questions: [q('Other', 'strong')] })).body.data;
        const testsBefore = (await agent.get(`/api/tests?docId=${doc.id}`)).body.data.tests;
        const summaryBefore = (await agent.get(`/api/tests/summary?subjectId=${subject.id}`)).body.data;
        expect(testsBefore[0].missed).toHaveLength(3);

        const deleted = await api(user).delete(`/api/subjects/${subject.id}`);
        expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
        expect(await prisma.recallSet.findMany({ where: { userId: user.id }, select: { id: true } })).toEqual([{ id: elsewhere.id }]);
        expect(await prisma.recallAttempt.count({ where: { set: { userId: user.id } } })).toBe(1);

        const back = await api(user).post(`/api/subject-deletions/${deleted.body.data._id}/undo`);
        expect(back.status, JSON.stringify(back.body)).toBe(200);
        expect((await agent.get(`/api/tests?docId=${doc.id}`)).body.data.tests).toEqual(testsBefore);
        expect((await agent.get(`/api/tests/summary?subjectId=${subject.id}`)).body.data).toEqual(summaryBefore);
    });
});
