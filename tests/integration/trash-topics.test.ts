// The trash fix (12-18, his bug: "trashing a doc leaves its topic row on the course path ("Not scheduled"), and removing
// it needs a tap on Home"): while a lesson's doc (or a page that is a topic) is in the trash its topic is off the path,
// the statuses, the subject's topics, Today and the calendar, with its reviews left as they are; a restore brings it all
// back exactly; deleting the doc for good deletes the topic with its reviews. An agent's trash_doc and restore_doc, and
// their Undo, do the same.
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { addDays, today as todayIn } from '../../src/services/learning';
import { asAgent, createTestToken } from '../helpers/agent';
import { api, createChainRows, createLearner, createSubjectRow, createTopicRow, d } from '../helpers/learning';

const IST = 'Asia/Kolkata';

/** A subject with a lesson (Caching), a page inside it that is a topic of its own (Eviction) and another lesson (Queues), each with a review due today. */
async function setup() {
    const user = await createLearner(IST);
    const subject = await createSubjectRow(user.id, 'System Design');
    const lesson = await createTopicRow(user.id, subject.id, 'Caching');
    const page = await createTopicRow(user.id, subject.id, 'Eviction');
    await prisma.doc.update({ where: { id: page.doc.id }, data: { parentId: lesson.doc.id, position: 1 } });
    const other = await createTopicRow(user.id, subject.id, 'Queues');
    const today = todayIn(IST);
    await createChainRows(user.id, { topicId: lesson.topic.id }, addDays(today, -1));
    // The page has done history: its first review was done two days ago, its second is due today.
    await createChainRows(user.id, { topicId: page.topic.id }, addDays(today, -3), { 1: { status: 'done', completedAt: d(addDays(today, -2)) } });
    await createChainRows(user.id, { topicId: other.topic.id }, addDays(today, -1));
    const me = api(user);
    const read = {
        path: async () => (await me.get(`/api/subjects/${subject.id}/path`)).body.data as { topics: Array<{ title: string }>; total: number },
        statuses: async () => ((await me.get('/api/topics/statuses')).body.data as Array<{ topicId: string }>).map((s) => s.topicId).sort(),
        topics: async () => ((await me.get('/api/subjects')).body.data as Array<{ _id: string; topics: Array<{ _id: string }> }>).find((s) => s._id === subject.id)!.topics.map((t) => t._id).sort(),
        due: async () => {
            const r = (await me.get('/api/today')).body.data.revisions as { dueToday: Array<{ _id: string }>; overdue: Array<{ _id: string }> };
            return [...r.dueToday, ...r.overdue].map((x) => x._id).sort();
        },
        /** Today's count of topics (Home's stats). */
        counted: async () => (await me.get('/api/today')).body.data.stats.totalTopics as number,
        calendar: async () => JSON.stringify((await me.get('/api/revisions/calendar?days=30')).body.data),
        rows: async () => ({
            topics: await prisma.topic.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } }),
            revisions: await prisma.revision.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } }),
        }),
    };
    const revs = async (topicId: string) => prisma.revision.findMany({ where: { topicId }, orderBy: { cycleNumber: 'asc' } });
    const dueOf = async (topicId: string) => (await revs(topicId)).filter((r) => r.status === 'pending' && r.scheduledFor <= d(today)).map((r) => r.id);
    return { user, subject, lesson, page, other, me, read, revs, dueOf };
}

describe('a lesson in the trash', () => {
    it('leaves the path, the statuses, the counts and Today while its reviews wait; a restore brings it back exactly', async () => {
        const { lesson, page, other, me, read, revs, dueOf } = await setup();
        const before = await read.rows();
        const gone = [lesson.topic.id, page.topic.id];
        const allDue = [...(await dueOf(lesson.topic.id)), ...(await dueOf(page.topic.id)), ...(await dueOf(other.topic.id))].sort();
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Caching', 'Eviction', 'Queues']);
        expect(await read.due()).toEqual(allDue);
        expect(await read.counted()).toBe(3);

        const trashed = await me.post(`/api/docs/${lesson.doc.id}/trash`);
        expect(trashed.status).toBe(200);
        expect(trashed.body.data.pages).toBe(1);
        const path = await read.path();
        expect(path.topics.map((t) => t.title)).toEqual(['Queues']);
        expect(path.total).toBe(1);
        expect(await read.statuses()).toEqual([other.topic.id]);
        expect(await read.topics()).toEqual([other.topic.id]);
        expect(await read.due()).toEqual(await dueOf(other.topic.id));
        expect(await read.counted()).toBe(1);
        const calendar = await read.calendar();
        for (const r of [...(await revs(lesson.topic.id)), ...(await revs(page.topic.id))]) expect(calendar).not.toContain(r.id);
        for (const r of (await revs(other.topic.id)).filter((x) => x.scheduledFor > d(todayIn(IST)) && x.scheduledFor < d(addDays(todayIn(IST), 30)))) expect(calendar).toContain(r.id);
        // Nothing is lost: the reviews are as they were, the topics only archived (updatedAt kept).
        const during = await read.rows();
        expect(during.revisions).toEqual(before.revisions);
        for (const t of during.topics) {
            const was = before.topics.find((b) => b.id === t.id)!;
            expect(t).toEqual(gone.includes(t.id) ? { ...was, isArchived: true, archivedByTrash: true } : was);
        }

        const restored = await me.post(`/api/docs/${lesson.doc.id}/restore`);
        expect(restored.status).toBe(200);
        expect(await read.rows()).toEqual(before);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Caching', 'Eviction', 'Queues']);
        expect(await read.statuses()).toEqual([lesson.topic.id, page.topic.id, other.topic.id].sort());
        expect(await read.due()).toEqual(allDue);
        expect(await read.counted()).toBe(3);
    });

    it('a topic archived before stays archived; a page trashed and restored alone takes only its own topic', async () => {
        const { lesson, page, other, me, read } = await setup();
        await prisma.topic.update({ where: { id: other.topic.id }, data: { isArchived: true } });
        await me.post(`/api/docs/${other.doc.id}/trash`);
        await me.post(`/api/docs/${other.doc.id}/restore`);
        expect(await prisma.topic.findUniqueOrThrow({ where: { id: other.topic.id } })).toMatchObject({ isArchived: true, archivedByTrash: false });

        await me.post(`/api/docs/${page.doc.id}/trash`);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Caching']);
        // The lesson goes after it; restoring the lesson leaves the page (trashed on its own) in the trash, off the path.
        await me.post(`/api/docs/${lesson.doc.id}/trash`);
        await me.post(`/api/docs/${lesson.doc.id}/restore`);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Caching']);
        await me.post(`/api/docs/${page.doc.id}/restore`);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Caching', 'Eviction']);
    });

    it('deleting it for good deletes its topics with their reviews; the other lesson stays', async () => {
        const { user, lesson, page, other, me, read } = await setup();
        const otherRevisions = await prisma.revision.findMany({ where: { topicId: other.topic.id }, orderBy: { id: 'asc' } });
        await me.post(`/api/docs/${lesson.doc.id}/trash`);
        const deleted = await me.delete(`/api/docs/${lesson.doc.id}`);
        expect(deleted.status).toBe(200);
        expect(await prisma.doc.count({ where: { id: { in: [lesson.doc.id, page.doc.id] } } })).toBe(0);
        expect(await prisma.topic.count({ where: { id: { in: [lesson.topic.id, page.topic.id] } } })).toBe(0);
        expect(await prisma.revision.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } })).toEqual(otherRevisions);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Queues']);
    });

    it('an agent’s trash_doc and restore_doc, and their Undo, take the topics along', async () => {
        const { user, lesson, page, me, read } = await setup();
        const agent = asAgent((await createTestToken(user)).token, 'Claude');
        const before = await read.rows();

        const trashed = await agent.post(`/api/agent/docs/${lesson.doc.id}/trash`);
        expect(trashed.status).toBe(200);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Queues']);
        expect((await me.post(`/api/agent/edits/${trashed.body.data.editId}/undo`)).status).toBe(200);
        expect(await read.rows()).toEqual(before);

        await me.post(`/api/docs/${lesson.doc.id}/trash`);
        const restored = await agent.post(`/api/agent/docs/${lesson.doc.id}/restore`);
        expect(restored.status).toBe(200);
        expect(await read.rows()).toEqual(before);
        expect((await me.post(`/api/agent/edits/${restored.body.data.editId}/undo`)).status).toBe(200);
        expect((await read.path()).topics.map((t) => t.title)).toEqual(['Queues']);
        expect(await prisma.topic.findMany({ where: { id: { in: [lesson.topic.id, page.topic.id] } }, select: { isArchived: true, archivedByTrash: true } })).toEqual([
            { isArchived: true, archivedByTrash: true },
            { isArchived: true, archivedByTrash: true },
        ]);
    });
});
