// REVISION_SCHEDULE_PLAN §4.7: schedules the user chooses, through the API.
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { addDays, nextOccurrence, today as todayIn } from '../../src/services/learning';
import { api, chainDays, createLearner, createSubjectRow, createTopicRow } from '../helpers/learning';

const IST = 'Asia/Kolkata';

async function scheduledTopic(schedule?: unknown, extra: Record<string, unknown> = {}) {
    const user = await createLearner(IST, extra);
    const s = await createSubjectRow(user.id);
    const { topic, doc } = await createTopicRow(user.id, s.id);
    const res = await api(user).post('/api/revisions/start', { topicId: topic.id, ...(schedule !== undefined ? { schedule } : {}) });
    return { user, topic, doc, res };
}

const pendingOf = (topicId: string) => prisma.revision.findFirstOrThrow({ where: { topicId, status: 'pending' }, orderBy: { cycleNumber: 'asc' } });

describe('starting', () => {
    it('1. no schedule and no default: the standard four, cycles 4, the topic’s rule null', async () => {
        const { topic, res } = await scheduledTopic();
        expect(res.status).toBe(201);
        const today = todayIn(IST);
        expect(res.body.data.chain.map((r: { scheduledFor: string; cycles: number }) => [r.scheduledFor, r.cycles])).toEqual(
            [1, 3, 7, 21].map((n) => [addDays(today, n), 4])
        );
        expect((await prisma.topic.findUniqueOrThrow({ where: { id: topic.id } })).schedule).toBeNull();
    });

    it('2. the user’s default (weekly Monday) is used when none is chosen', async () => {
        const { topic, res } = await scheduledTopic(undefined, { revisionSchedule: { kind: 'weekly', weekdays: [1] } });
        expect(res.body.data.chain).toEqual([expect.objectContaining({ scheduledFor: nextOccurrence({ kind: 'weekly', weekdays: [1] }, todayIn(IST)), cycles: null, cycleNumber: 1 })]);
        expect((await prisma.topic.findUniqueOrThrow({ where: { id: topic.id } })).schedule).toEqual({ kind: 'weekly', weekdays: [1] });
    });

    it('9. a bad schedule is 400 with a sentence; another user’s item is 404', async () => {
        const { user, topic } = await scheduledTopic({ kind: 'spaced', days: [1] });
        const bad = await api(user).post('/api/revisions/start', { topicId: topic.id, schedule: { kind: 'spaced', days: [3, 1] } });
        expect(bad.status).toBe(400);
        expect(bad.body).toMatchObject({ code: 'BAD_SCHEDULE', message: expect.stringContaining('go up') });
        const stranger = await createLearner();
        expect((await api(stranger).put('/api/revisions/schedule', { topicId: topic.id, schedule: { kind: 'every', days: 7 } })).status).toBe(404);
        expect((await api(stranger).post('/api/revisions/stop', { topicId: topic.id })).status).toBe(404);
    });
});

describe('completing', () => {
    it('3. spaced [1, 4]: the second done is mastered and Today counts it mastered', async () => {
        const { user, topic } = await scheduledTopic({ kind: 'spaced', days: [1, 4] });
        const first = await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        expect(first.body.data.mastered).toBe(false);
        const second = await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        expect(second.body.data.mastered).toBe(true);
        expect((await api(user).get('/api/today')).body.data.stats).toMatchObject({ mastered: 1 });
    });

    it('4. repeating: done makes the next; Unmark takes it back; a later done review blocks the undo', async () => {
        const { user, topic } = await scheduledTopic({ kind: 'every', days: 7 });
        const r1 = await pendingOf(topic.id);
        const done = await api(user).post(`/api/revisions/${r1.id}/complete`);
        expect(done.status).toBe(200);
        expect(done.body.data.mastered).toBe(false);
        expect(await chainDays({ topicId: topic.id })).toEqual([`1:${r1.scheduledFor.toISOString().slice(0, 10)}:done`, `2:${addDays(todayIn(IST), 7)}:pending`]);
        expect((await api(user).post(`/api/revisions/${r1.id}/uncomplete`)).status).toBe(200);
        expect(await prisma.revision.count({ where: { topicId: topic.id } })).toBe(1);
        await api(user).post(`/api/revisions/${r1.id}/complete`);
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        const blocked = await api(user).post(`/api/revisions/${r1.id}/uncomplete`);
        expect(blocked.status).toBe(409);
        expect(blocked.body.code).toBe('LATER_CYCLE_DONE');
    });

    it('7. on set dates, moving review 1 onto review 2’s day pushes review 2 by a day', async () => {
        const today = todayIn(IST);
        const { user, topic } = await scheduledTopic({ kind: 'dates', dates: [addDays(today, 2), addDays(today, 3), addDays(today, 30)] });
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/reschedule`, { day: addDays(today, 3) });
        expect(await chainDays({ topicId: topic.id })).toEqual([`1:${addDays(today, 3)}:pending`, `2:${addDays(today, 4)}:pending`, `3:${addDays(today, 30)}:pending`]);
    });
});

describe('changing, stopping, starting again', () => {
    it('5. a change replaces the coming reviews and keeps the done one (its total follows); an open question set goes', async () => {
        const { user, topic } = await scheduledTopic();
        const r1 = await pendingOf(topic.id);
        await api(user).post(`/api/revisions/${r1.id}/complete`);
        const r2 = await pendingOf(topic.id);
        await prisma.recallSet.create({ data: { userId: user.id, revisionId: r2.id, cycleNumber: 2, status: 'pending', model: 'test', questions: [] } });
        const res = await api(user).put('/api/revisions/schedule', { topicId: topic.id, schedule: { kind: 'spaced', days: [5, 10] } });
        expect(res.status).toBe(200);
        const today = todayIn(IST);
        expect(res.body.data.chain.map((r: { cycleNumber: number; status: string; cycles: number; scheduledFor: string }) => [r.cycleNumber, r.status, r.cycles])).toEqual([
            [1, 'done', 3],
            [2, 'pending', 3],
            [3, 'pending', 3],
        ]);
        expect(res.body.data.chain[1].scheduledFor).toBe(addDays(today, 5));
        expect(await prisma.recallSet.count({ where: { revisionId: r2.id } })).toBe(0);
        expect((await api(user).put('/api/revisions/schedule', { topicId: (await createTopicRow(user.id, topic.subjectId, 'New')).topic.id, schedule: { kind: 'every', days: 7 } })).body.code).toBe('NOT_STARTED');
    });

    it('6. stop then restore gives the same days back; stop then start again numbers on after the done ones', async () => {
        const { user, topic } = await scheduledTopic();
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        const before = await chainDays({ topicId: topic.id });
        const stopped = await api(user).post('/api/revisions/stop', { topicId: topic.id });
        expect(stopped.body.data).toMatchObject({ removed: 3, kept: 1 });
        const status = await api(user).get(`/api/topics/by-doc/${topic.docId}`);
        expect(status.body.data.nextAction).toEqual({ kind: 'completed', stopped: true });
        expect((await api(user).post('/api/revisions/stop', { topicId: topic.id })).body.code).toBe('NOTHING_COMING');
        await api(user).post('/api/revisions/restore', { topicId: topic.id, rows: stopped.body.data.rows });
        expect(await chainDays({ topicId: topic.id })).toEqual(before);

        await api(user).post('/api/revisions/stop', { topicId: topic.id });
        const again = await api(user).post('/api/revisions/start', { topicId: topic.id, schedule: { kind: 'spaced', days: [2] } });
        expect(again.status).toBe(201);
        expect(again.body.data.chain.map((r: { cycleNumber: number; status: string; cycles: number }) => [r.cycleNumber, r.status, r.cycles])).toEqual([
            [1, 'done', 2],
            [2, 'pending', 2],
        ]);
    });
});

describe('captures and settings', () => {
    it('8. a note revised every 7 days', async () => {
        const user = await createLearner(IST);
        const res = await api(user).post('/api/captures', { content: 'A thought', revise: true, schedule: { kind: 'every', days: 7 } });
        expect(res.status).toBe(201);
        expect(res.body.data.chain).toEqual([expect.objectContaining({ cycles: null, scheduledFor: addDays(todayIn(IST), 7) })]);
        const captureId = res.body.data.capture._id;
        const pending = await prisma.revision.findFirstOrThrow({ where: { captureId, status: 'pending' } });
        await api(user).post(`/api/revisions/${pending.id}/complete`);
        expect(await prisma.revision.count({ where: { captureId, status: 'pending' } })).toBe(1);
    });

    it('the default schedule saves, reads back with its words, and refuses set dates', async () => {
        const user = await createLearner(IST);
        const saved = await api(user).patch('/api/learning/settings', { revisionSchedule: { kind: 'monthly', day: 15 } });
        expect(saved.body.data).toMatchObject({ revisionSchedule: { kind: 'monthly', day: 15 }, revisionScheduleText: 'the 15th of every month' });
        expect((await api(user).patch('/api/learning/settings', { revisionSchedule: { kind: 'dates', dates: [addDays(todayIn(IST), 3)] } })).status).toBe(400);
        const cleared = await api(user).patch('/api/learning/settings', { revisionSchedule: null });
        expect(cleared.body.data.revisionScheduleText).toBe('1, 3, 7 and 21 days');
    });
});

describe('older clients', () => {
    it('10. start and file-and-start without a schedule behave as before; answers keep cycleNumber and intervalDays', async () => {
        const user = await createLearner(IST);
        const s = await createSubjectRow(user.id);
        const doc = await prisma.doc.create({ data: { userId: user.id, title: 'Heaps' } });
        const res = await api(user).post('/api/topics', { docId: doc.id, subjectId: s.id, startRevisions: true });
        expect(res.status).toBe(201);
        expect(res.body.data.chain.map((r: { cycleNumber: number; intervalDays: number }) => [r.cycleNumber, r.intervalDays])).toEqual([
            [1, 1],
            [2, 3],
            [3, 7],
            [4, 21],
        ]);
        const statuses = await api(user).get('/api/topics/statuses');
        expect(statuses.body.data[0]).toMatchObject({ state: 'early', repeats: false, stopped: false });
    });
});
