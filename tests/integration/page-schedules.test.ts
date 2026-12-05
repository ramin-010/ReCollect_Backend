// REVISION_SCHEDULE_PLAN §5.5: a page with its own schedule, its notes, and what each review covers.
import { describe, expect, it } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { findRecallRevision, materialOf } from '../../src/services/recall/material';
import { api, createLearner, createSubjectRow } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';

type User = { id: string };

const make = async (user: User, title: string, parentId?: string): Promise<string> => {
    const res = await api(user).post('/api/docs', { title, ...(parentId ? { parentId } : {}) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data._id as string;
};

/** Files a doc and starts its reviews (with a schedule); returns the topic id. */
const schedule = async (user: User, docId: string, subjectId: string, body: Record<string, unknown> = {}) => {
    const res = await api(user).post('/api/topics', { docId, subjectId, ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as { data: { topic: { _id: string }; joined?: Array<{ topicId: string; rows: unknown[] }> } };
};

/** The text the next review of a doc's topic asks about. */
async function materialFor(user: User, docId: string): Promise<string> {
    const topic = await prisma.topic.findFirstOrThrow({ where: { docId } });
    const rev = await prisma.revision.findFirstOrThrow({ where: { topicId: topic.id }, orderBy: { cycleNumber: 'asc' } });
    const full = await findRecallRevision(user.id, rev.id);
    return (await materialOf(user.id, full!))!.body;
}

async function lessonWithPages() {
    const user = await createLearner();
    const s = await createSubjectRow(user.id, 'Networks');
    const l = await make(user, 'How the web works');
    const a = await make(user, 'DNS lookups', l);
    const a1 = await make(user, 'Resolvers', a);
    const b = await make(user, 'TLS handshakes', l);
    const lessonTopic = (await schedule(user, l, s.id)).data.topic._id;
    return { user, s, l, a, a1, b, lessonTopic };
}

describe('a page on its own schedule', () => {
    it('1-3. it leaves the lesson’s review while its own runs (with its pages), and comes back when it ends', async () => {
        const { user, s, l, a, b } = await lessonWithPages();
        expect(await materialFor(user, l)).toContain('## DNS lookups');

        const own = await schedule(user, a, s.id, { schedule: { kind: 'spaced', days: [1] } });
        const topic = await prisma.topic.findUniqueOrThrow({ where: { id: own.data.topic._id } });
        expect(topic.subjectId).toBe(s.id);
        const lesson = await materialFor(user, l);
        expect(lesson).toContain('## TLS handshakes');
        expect(lesson).not.toContain('## DNS lookups');
        expect(lesson).not.toContain('## Resolvers');
        expect(await materialFor(user, a)).toContain('## Resolvers');

        const pending = await prisma.revision.findFirstOrThrow({ where: { topicId: topic.id, status: 'pending' } });
        expect((await api(user).post(`/api/revisions/${pending.id}/complete`)).body.data.mastered).toBe(true);
        expect(await materialFor(user, l)).toContain('## DNS lookups');
        expect((await api(user).get(`/api/topics/by-doc/${b}`)).body.data.coveredBy).toBe(true);
    });

    it('2. stopping its schedule gives it back to the lesson too', async () => {
        const { user, s, l, a } = await lessonWithPages();
        const t = (await schedule(user, a, s.id)).data.topic._id;
        expect(await materialFor(user, l)).not.toContain('## DNS lookups');
        await api(user).post('/api/revisions/stop', { topicId: t });
        expect(await materialFor(user, l)).toContain('## DNS lookups');
    });

    it('4. notes written on the page move to its topic, and back to the lesson when its topic goes; notes elsewhere stay', async () => {
        const { user, s, a, a1, b, lessonTopic } = await lessonWithPages();
        const onA = await prisma.capture.create({ data: { userId: user.id, content: 'TTL', subjectId: s.id, topicId: lessonTopic, docId: a } });
        const onA1 = await prisma.capture.create({ data: { userId: user.id, content: 'Recursive', subjectId: s.id, topicId: lessonTopic, docId: a1 } });
        const onB = await prisma.capture.create({ data: { userId: user.id, content: 'Keys', subjectId: s.id, topicId: lessonTopic, docId: b } });
        const t = (await schedule(user, a, s.id)).data.topic._id;
        const topicOf = async (id: string) => (await prisma.capture.findUniqueOrThrow({ where: { id } })).topicId;
        expect([await topicOf(onA.id), await topicOf(onA1.id), await topicOf(onB.id)]).toEqual([t, t, lessonTopic]);

        // 4a. "Remove from subject": the notes go back to the lesson and show in its panel under the page.
        expect((await api(user).delete(`/api/topics/${t}`)).status).toBe(200);
        expect([await topicOf(onA.id), await topicOf(onA1.id)]).toEqual([lessonTopic, lessonTopic]);
        const panel = await api(user).get(`/api/captures?topicId=${lessonTopic}`);
        expect(panel.body.data.items ?? panel.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ _id: onA.id, page: expect.objectContaining({ title: 'DNS lookups' }) })]));
    });
});

describe('scheduling a doc whose pages have their own', () => {
    it('5. the Start step sees them; join stops their coming reviews (history stays), restore puts them back', async () => {
        const user = await createLearner();
        const s = await createSubjectRow(user.id);
        const l = await make(user, 'Course');
        const a = await make(user, 'Part A', l);
        const ta = (await schedule(user, a, s.id)).data.topic._id;
        const r1 = await prisma.revision.findFirstOrThrow({ where: { topicId: ta, status: 'pending' }, orderBy: { cycleNumber: 'asc' } });
        await api(user).post(`/api/revisions/${r1.id}/complete`);

        const before = await api(user).get(`/api/topics/by-doc/${l}`);
        expect(before.body.data.pagesOwn).toEqual([expect.objectContaining({ docId: a, title: 'Part A', topicId: ta })]);

        const started = await schedule(user, l, s.id, { pages: 'join' });
        expect(started.data.joined).toEqual([expect.objectContaining({ topicId: ta, rows: expect.any(Array) })]);
        expect(await prisma.revision.count({ where: { topicId: ta, status: 'pending' } })).toBe(0);
        expect(await prisma.revision.count({ where: { topicId: ta, status: 'done' } })).toBe(1);
        expect(await materialFor(user, l)).toContain('## Part A');

        const back = await api(user).post('/api/revisions/restore', { topicId: ta, rows: started.data.joined![0]!.rows });
        expect(back.status).toBe(200);
        expect(await prisma.revision.count({ where: { topicId: ta, status: 'pending' } })).toBe(3);
        expect(await materialFor(user, l)).not.toContain('## Part A');
    });

    it('6. a hub holding lessons can be scheduled; its lessons keep their reviews (keep is the default)', async () => {
        const user = await createLearner();
        const s = await createSubjectRow(user.id);
        const hub = await make(user, 'Hub');
        const l1 = await make(user, 'L1', hub);
        const t1 = (await schedule(user, l1, s.id)).data.topic._id;
        const res = await schedule(user, hub, s.id);
        expect(res.data.joined).toBeUndefined();
        expect(await prisma.revision.count({ where: { topicId: t1, status: 'pending' } })).toBe(4);
    });
});

describe('moves, agents, deletion and Home', () => {
    it('7. a lesson moved inside another lesson keeps its topic and reviews', async () => {
        const user = await createLearner();
        const s = await createSubjectRow(user.id);
        const x = await make(user, 'X');
        const y = await make(user, 'Y');
        await schedule(user, x, s.id);
        const ty = (await schedule(user, y, s.id)).data.topic._id;
        expect((await api(user).patch(`/api/docs/${y}`, { parentId: x })).status).toBe(200);
        expect(await prisma.revision.count({ where: { topicId: ty } })).toBe(4);
    });

    it('9. deleting a subject leaves another subject’s lesson inside its docs (lifted to the top), and undo puts it back', async () => {
        const user = await createLearner();
        const s1 = await createSubjectRow(user.id, 'One');
        const s2 = await createSubjectRow(user.id, 'Two');
        const l = await make(user, 'L');
        const p = await make(user, 'P', l);
        const q = await make(user, 'Q', l);
        await schedule(user, l, s1.id);
        await schedule(user, p, s2.id);
        const preview = await api(user).get(`/api/subjects/${s1.id}/deletion`);
        expect(preview.body.data.counts).toMatchObject({ docs: 2, pagesKept: 1 });
        const del = await api(user).delete(`/api/subjects/${s1.id}`);
        expect(del.status).toBe(200);
        const pAfter = await prisma.doc.findUniqueOrThrow({ where: { id: p } });
        expect([pAfter.parentId, pAfter.trashedAt]).toEqual([null, null]);
        expect((await prisma.doc.findUniqueOrThrow({ where: { id: q } })).trashedAt).not.toBeNull();
        expect(await prisma.revision.count({ where: { topic: { docId: p } } })).toBe(4);
        await api(user).post(`/api/subject-deletions/${del.body.data._id}/undo`);
        expect((await prisma.doc.findUniqueOrThrow({ where: { id: p } })).parentId).toBe(l);

        // The other case: a topic of the deleted subject whose doc sits inside another subject's lesson stays put.
        const m = await make(user, 'M');
        const n = await make(user, 'N', m);
        await schedule(user, m, s2.id);
        await schedule(user, n, s1.id);
        await api(user).delete(`/api/subjects/${s1.id}`);
        const nAfter = await prisma.doc.findUniqueOrThrow({ where: { id: n } });
        expect([nAfter.parentId, nAfter.trashedAt]).toEqual([m, null]);
        expect(await prisma.topic.count({ where: { docId: n } })).toBe(0);
    });

    it('10. Today names a page’s lesson on its due review', async () => {
        const { user, s, a } = await lessonWithPages();
        const t = (await schedule(user, a, s.id)).data.topic._id;
        const r = await prisma.revision.findFirstOrThrow({ where: { topicId: t }, orderBy: { cycleNumber: 'asc' } });
        await prisma.revision.update({ where: { id: r.id }, data: { scheduledFor: new Date(Date.now() - 2 * 86_400_000) } });
        const today = await api(user).get('/api/today');
        const all = [...today.body.data.revisions.overdue, ...today.body.data.revisions.dueToday];
        expect(all.find((x: { _id: string }) => x._id === r.id)).toMatchObject({ inside: 'How the web works', thenDay: expect.any(String), cycles: 4 });
    });

    it('8. an agent’s new page inside a lesson, revised on its own, is filed under the lesson’s subject', async () => {
        const { user, s, l } = await lessonWithPages();
        const agent = asAgent((await createTestToken(user)).token, 'Claude');
        const res = await agent.post('/api/agent/docs', { title: 'Cookies', markdown: 'Set-Cookie.', parentId: l, revise: true });
        expect(res.status).toBe(201);
        expect(res.body.data.subject).toMatchObject({ id: s.id });
    });
});
