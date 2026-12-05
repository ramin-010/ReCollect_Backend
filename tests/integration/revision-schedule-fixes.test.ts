// REVISION_SCHEDULE_PLAN §11, stage 1 (12-05): the review's fixes on the server. An agent's start again and its Undo
// (B5), two plans in one chain (B6), a change's Undo on a repeating chain (B7), a move's Undo on set days (B8), Done
// today's next day and mastered (B1), and starting again on the schedule it had (N3).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { addDays, today as todayIn } from '../../src/services/learning';
import { api, chainDays, createChainRows, createLearner, createSubjectRow, createTopicRow } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';

beforeAll(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
    vi.restoreAllMocks();
});

const IST = 'Asia/Kolkata';
const undo = (user: { id: string }, editId: string) => api(user).post(`/api/agent/edits/${editId}/undo`, {});
const pendingOf = (topicId: string) => prisma.revision.findFirstOrThrow({ where: { topicId, status: 'pending' }, orderBy: { cycleNumber: 'asc' } });

async function setup(schedule?: unknown) {
    const user = await createLearner(IST);
    const s = await createSubjectRow(user.id);
    const { topic, doc } = await createTopicRow(user.id, s.id, 'Caching');
    if (schedule !== undefined) expect((await api(user).post('/api/revisions/start', { topicId: topic.id, schedule })).status).toBe(201);
    const agent = asAgent((await createTestToken(user)).token, 'Claude');
    return { user, topic, doc, agent };
}

/** Makes the item's rows look as if they were made a month ago (another plan than anything made now). */
const age = (topicId: string) => prisma.revision.updateMany({ where: { topicId }, data: { createdAt: new Date(Date.now() - 30 * 86_400_000) } });

describe('B5: an agent starts a mastered doc again, then takes it back', () => {
    it('the done reviews get their total and the doc its rule back: mastered again', async () => {
        const { user, topic, agent } = await setup();
        const done = { status: 'done' as const, completedAt: new Date() };
        await createChainRows(user.id, { topicId: topic.id }, addDays(todayIn(IST), -30), { 1: done, 2: done, 3: done, 4: done });
        const started = await agent.post('/api/revisions/start', { topicId: topic.id, schedule: { kind: 'every', days: 7 } });
        expect(started.status).toBe(201);
        expect((await prisma.revision.findMany({ where: { topicId: topic.id } })).every((r) => r.cycles === null)).toBe(true);
        expect((await undo(user, started.body.data.editId)).status).toBe(200);
        const rows = await prisma.revision.findMany({ where: { topicId: topic.id } });
        expect(rows).toHaveLength(4);
        expect(rows.every((r) => r.cycles === 4 && r.status === 'done')).toBe(true);
        expect((await prisma.topic.findUniqueOrThrow({ where: { id: topic.id } })).schedule).toBeNull();
        const status = await api(user).get(`/api/topics/by-doc/${topic.docId}`);
        expect(status.body.data.nextAction).toMatchObject({ kind: 'completed', stopped: false });
    });
});

describe('B6: a review moves only the later reviews of its own plan', () => {
    it('1, 3 done, then Revise again with 7, 21: unticking and ticking review 2 again leaves the new reviews where they are', async () => {
        const { user, topic } = await setup({ kind: 'spaced', days: [1, 3] });
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        const second = await pendingOf(topic.id);
        await api(user).post(`/api/revisions/${second.id}/complete`);
        await age(topic.id);
        expect((await api(user).post('/api/revisions/start', { topicId: topic.id, schedule: { kind: 'spaced', days: [7, 21] } })).status).toBe(201);
        const before = (await chainDays({ topicId: topic.id })).slice(2);
        expect(before).toEqual([`3:${addDays(todayIn(IST), 7)}:pending`, `4:${addDays(todayIn(IST), 21)}:pending`]);
        expect((await api(user).post(`/api/revisions/${second.id}/uncomplete`)).status).toBe(200);
        expect((await api(user).post(`/api/revisions/${second.id}/complete`)).status).toBe(200);
        expect((await chainDays({ topicId: topic.id })).slice(2)).toEqual(before);
    });

    it('the same plan still moves together: review 1 done three days late moves 2, 3 and 4', async () => {
        const { user, topic } = await setup();
        const today = todayIn(IST);
        await createChainRows(user.id, { topicId: topic.id }, addDays(today, -4));
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        expect((await chainDays({ topicId: topic.id })).slice(1)).toEqual([`2:${addDays(today, 2)}:pending`, `3:${addDays(today, 6)}:pending`, `4:${addDays(today, 20)}:pending`]);
    });
});

describe('B7: a change taken back on a stopped repeating chain', () => {
    it('the done reviews stay repeating (null), never 4', async () => {
        const { user, topic, agent } = await setup({ kind: 'every', days: 7 });
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        await api(user).post(`/api/revisions/${(await pendingOf(topic.id)).id}/complete`);
        expect((await api(user).post('/api/revisions/stop', { topicId: topic.id })).status).toBe(200);
        const changed = await agent.put('/api/revisions/schedule', { topicId: topic.id, schedule: { kind: 'spaced', days: [1] } });
        expect(changed.status).toBe(200);
        expect((await undo(user, changed.body.data.editId)).status).toBe(200);
        const rows = await prisma.revision.findMany({ where: { topicId: topic.id } });
        expect(rows).toHaveLength(4);
        expect(rows.every((r) => r.cycles === null)).toBe(true);
    });
});

describe('B8: an agent’s move on set days, taken back', () => {
    it('the review goes back and so does the one the move pushed', async () => {
        const today = todayIn(IST);
        const { user, topic, agent } = await setup({ kind: 'dates', dates: [addDays(today, 2), addDays(today, 3), addDays(today, 30)] });
        const moved = await agent.post(`/api/revisions/${(await pendingOf(topic.id)).id}/reschedule`, { day: addDays(today, 3) });
        expect(moved.status).toBe(200);
        expect(await chainDays({ topicId: topic.id })).toEqual([`1:${addDays(today, 3)}:pending`, `2:${addDays(today, 4)}:pending`, `3:${addDays(today, 30)}:pending`]);
        expect((await undo(user, moved.body.data.editId)).status).toBe(200);
        expect(await chainDays({ topicId: topic.id })).toEqual([`1:${addDays(today, 2)}:pending`, `2:${addDays(today, 3)}:pending`, `3:${addDays(today, 30)}:pending`]);
    });
});

describe('B1: Done today says when it comes back, and mastered only when it is', () => {
    it('after the first of two: its next day; after the last: mastered; a pending one carries its schedule in words', async () => {
        const { user, topic } = await setup({ kind: 'spaced', days: [1, 4] });
        const first = await pendingOf(topic.id);
        const next = await api(user).get('/api/today');
        const pendingItem = [...next.body.data.revisions.dueToday, ...next.body.data.revisions.overdue].find((r: { _id: string }) => r._id === first.id);
        // Not due yet (tomorrow): it is on no list; tick it anyway (early).
        expect(pendingItem).toBeUndefined();
        await api(user).post(`/api/revisions/${first.id}/complete`);
        const t1 = await api(user).get('/api/today');
        const d1 = t1.body.data.revisions.doneToday.find((r: { _id: string }) => r._id === first.id);
        const second = await pendingOf(topic.id);
        expect(d1).toMatchObject({ thenDay: second.scheduledFor.toISOString().slice(0, 10), mastered: false });
        expect(t1.body.data.plan.doneToday.find((r: { _id: string }) => r._id === first.id)).toMatchObject({ mastered: false });
        await api(user).post(`/api/revisions/${second.id}/complete`);
        const t2 = await api(user).get('/api/today');
        expect(t2.body.data.revisions.doneToday.find((r: { _id: string }) => r._id === second.id)).toMatchObject({ thenDay: null, mastered: true });
    });

    it('a due review carries its schedule and words', async () => {
        const { user, topic } = await setup();
        await prisma.topic.update({ where: { id: topic.id }, data: { schedule: { kind: 'every', days: 14 } } });
        await prisma.revision.create({ data: { userId: user.id, topicId: topic.id, cycleNumber: 1, intervalDays: 0, scheduledFor: new Date(`${todayIn(IST)}T00:00:00Z`), cycles: null } });
        const t = await api(user).get('/api/today');
        const item = t.body.data.revisions.dueToday.find((r: { itemId: string }) => r.itemId === topic.id);
        expect(item).toMatchObject({ schedule: { kind: 'every', days: 14 }, scheduleText: 'every 14 days' });
    });
});

describe('N3: start again on the schedule it had', () => {
    it('resume after a stop uses the kept rule; set days all passed fall back to the default', async () => {
        const { user, topic } = await setup({ kind: 'weekly', weekdays: [1, 4] });
        await api(user).post('/api/revisions/stop', { topicId: topic.id });
        const again = await api(user).post('/api/revisions/start', { topicId: topic.id, resume: true });
        expect(again.status).toBe(201);
        expect(again.body.data).toMatchObject({ resumed: true, scheduleText: 'every Monday and Thursday' });
        expect(again.body.data.chain.filter((r: { status: string }) => r.status === 'pending')).toEqual([expect.objectContaining({ cycles: null })]);

        await api(user).post('/api/revisions/stop', { topicId: topic.id });
        await prisma.topic.update({ where: { id: topic.id }, data: { schedule: { kind: 'dates', dates: ['2026-01-05'] } } });
        const fallback = await api(user).post('/api/revisions/start', { topicId: topic.id, resume: true });
        expect(fallback.status).toBe(201);
        expect(fallback.body.data).toMatchObject({ resumed: false, scheduleText: '1, 3, 7 and 21 days' });
    });

    it('a doc never on revision: resume is the default', async () => {
        const { user, topic } = await setup();
        const res = await api(user).post('/api/revisions/start', { topicId: topic.id, resume: true });
        expect(res.status).toBe(201);
        expect(res.body.data).toMatchObject({ resumed: false });
    });
});

describe('N2: a note’s revision, read for its edit dialog', () => {
    it('its coming review and schedule; nothing coming after a stop; another user’s note is 404', async () => {
        const user = await createLearner(IST);
        const made = await api(user).post('/api/captures', { title: 'Status codes', content: '200, 301, 404', revise: true, schedule: { kind: 'every', days: 7 } });
        expect(made.status).toBe(201);
        const id = made.body.data.capture?._id ?? made.body.data._id;
        const read = await api(user).get(`/api/captures/${id}/revision`);
        expect(read.status).toBe(200);
        expect(read.body.data).toMatchObject({ next: { cycleNumber: 1, cycles: null }, done: 0, schedule: { kind: 'every', days: 7 }, scheduleText: 'every 7 days' });
        expect((await api(user).post('/api/revisions/stop', { captureId: id })).status).toBe(200);
        expect((await api(user).get(`/api/captures/${id}/revision`)).body.data.next).toBeNull();
        const stranger = await createLearner();
        expect((await api(stranger).get(`/api/captures/${id}/revision`)).status).toBe(404);
    });
});
