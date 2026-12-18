// TIME_TRUTH_PLAN stage 3: a row keeps when its time happened (spans), the hook names its day and the server picks
// that day's row under the chat's key, an agent's checkpoint never estimates over the hook's time, and the hook can
// take back a row it sent.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/db/prisma';
import { upsertSessionByKey } from '../../src/services/learningDb/sessions.service';
import { addDays, today as todayIn } from '../../src/services/learning';
import { createTestUser } from '../helpers/auth';
import { asAgent, createTestToken } from '../helpers/agent';

const TZ = 'Asia/Kolkata';
/** 10:00 IST on a day, as ISO, plus minutes. */
const ist = (day: string, minutes = 0) => new Date(Date.parse(`${day}T04:30:00Z`) + minutes * 60_000).toISOString();
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);

afterEach(() => vi.useRealTimers());
/** The server's clock at a moment (only Date is faked; real timers again after each test). */
const serverClockAt = (at: Date) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at);
};

async function hookFor() {
    const user = await createTestUser();
    const { token } = await createTestToken(user, ['read', 'sessions:write'], 'Claude Code hook');
    return { user, hook: asAgent(token, 'Claude Code hook') };
}

const piece = (day: string, from: number, to: number, extra: Record<string, unknown> = {}) => ({
    source: 'hook',
    kindIfNew: 'build',
    project: 'second_brain',
    localDay: day,
    tz: TZ,
    startedAt: ist(day, from),
    endedAt: ist(day, to),
    minutes: to - from,
    spans: [[sec(ist(day, from)), sec(ist(day, to))]],
    ...extra,
});

describe('the hook names its day; the server picks the day’s row', () => {
    it('one key, two days: the first day keeps the key, the second is <key>:dYYYYMMDD; a second send replaces', async () => {
        const { user, hook } = await hookFor();
        const d2 = todayIn(TZ);
        const d1 = addDays(d2, -1);
        expect((await hook.put('/api/sessions/by-key/cc_a', piece(d1, 0, 50))).status).toBe(200);
        const r2 = await hook.put('/api/sessions/by-key/cc_a', piece(d2, 0, 30));
        expect(r2.body.data.session).toMatchObject({ key: `cc_a:d${d2.replace(/-/g, '')}`, day: d2, minutes: 30, timedBy: 'hook' });
        await hook.put('/api/sessions/by-key/cc_a', piece(d2, 0, 45));
        const rows = await prisma.workSession.findMany({ where: { userId: user.id }, orderBy: { day: 'asc' }, select: { key: true, minutes: true, spans: true } });
        expect(rows).toEqual([
            { key: 'cc_a', minutes: 50, spans: [[sec(ist(d1, 0)), sec(ist(d1, 50))]] },
            { key: `cc_a:d${d2.replace(/-/g, '')}`, minutes: 45, spans: [[sec(ist(d2, 0)), sec(ist(d2, 45))]] },
        ]);
    });

    it('the later day sent first: still one row a day', async () => {
        const { user, hook } = await hookFor();
        const d2 = todayIn(TZ);
        const d1 = addDays(d2, -1);
        await hook.put('/api/sessions/by-key/cc_b', piece(d2, 0, 20));
        await hook.put('/api/sessions/by-key/cc_b', piece(d1, 0, 40));
        const rows = await prisma.workSession.findMany({ where: { userId: user.id }, orderBy: { day: 'asc' }, select: { key: true, minutes: true } });
        expect(rows).toEqual([
            { key: `cc_b:d${d1.replace(/-/g, '')}`, minutes: 40 },
            { key: 'cc_b', minutes: 20 },
        ]);
    });

    it('a day two days off the time it covers is not believed: the server’s own day is used', async () => {
        const { hook } = await hookFor();
        const d = todayIn(TZ);
        const res = await hook.put('/api/sessions/by-key/cc_c', { ...piece(d, 0, 10), localDay: addDays(d, -3) });
        expect(res.body.data.session.day).toBe(d);
    });

    it('an older hook (no day, no spans) writes as before', async () => {
        const { hook } = await hookFor();
        const res = await hook.put('/api/sessions/by-key/cc_old', { source: 'hook', kindIfNew: 'build', project: 'p', minutes: 12 });
        expect(res.body.data.session).toMatchObject({ key: 'cc_old', minutes: 12, spans: null, timedBy: null });
    });
});

describe('the hook and an agent write one row', () => {
    it('an agent’s checkpoint on the hook’s key the same day: the same row, its title and next step, the hook’s time kept', async () => {
        const { user, hook } = await hookFor();
        const d = todayIn(TZ);
        const sent = await hook.put('/api/sessions/by-key/cc_d', piece(d, 0, 30));
        const chat = asAgent((await createTestToken(user)).token, 'Claude Code');
        const res = await chat.put('/api/sessions/by-key/cc_d', { title: 'The spans', nextStep: 'Stage 4' });
        expect(res.body.data.session).toMatchObject({ key: 'cc_d', title: 'The spans', nextStep: 'Stage 4', minutes: 30, endedAt: sent.body.data.session.endedAt, timedBy: 'hook' });
        expect(await prisma.workSession.count({ where: { userId: user.id } })).toBe(1);
    });

    it('a checkpoint made the row first: the hook takes it over with its earlier start, its time and its spans', async () => {
        const { user, hook } = await hookFor();
        const d = todayIn(TZ);
        const chat = asAgent((await createTestToken(user)).token, 'Claude Code');
        // The checkpoint starts the row at the server's clock, and the hook's 10:00 start replaces it only when earlier:
        // the server runs at 10:30 IST that day, so it holds at any hour (on the real clock it failed before 10:00 IST).
        serverClockAt(new Date(ist(d, 30)));
        await chat.put('/api/sessions/by-key/cc_e', { title: 'Started', project: 'second_brain' });
        const res = await hook.put('/api/sessions/by-key/cc_e', piece(d, 0, 25));
        expect(res.body.data.session).toMatchObject({ title: 'Started', minutes: 25, startedAt: ist(d, 0), timedBy: 'hook' });
    });

    it('an agent’s own row keeps no spans (one span by its end and minutes), only that the agent keeps its time', async () => {
        const user = await createTestUser();
        const writer = { userId: user.id, actor: { userId: user.id, agentName: 'ChatGPT', tokenId: null } };
        const out = await upsertSessionByKey(writer, 'cc_f', { title: 'One', minutes: 20 });
        expect(out.session).toMatchObject({ minutes: 20, spans: null, timedBy: 'agent' });
    });
});

describe('spans are cleaned', () => {
    it('broken spans are dropped, 300 become 200, and the cut is named', async () => {
        const { hook } = await hookFor();
        const d = todayIn(TZ);
        const base = sec(ist(d, 0));
        const spans = Array.from({ length: 300 }, (_, i) => [base + i * 120, base + i * 120 + 60]);
        const res = await hook.put('/api/sessions/by-key/cc_g', { ...piece(d, 0, 600), minutes: 300, spans: [...spans, [base + 5, base + 5]] });
        expect(res.status).toBe(200);
        expect(res.body.data.session.spans).toHaveLength(200);
        expect(res.body.data.cut).toContain('spans');
    });
});

describe('the hook takes back a row it sent', () => {
    it('a row only the hook wrote is deleted; one with a next step loses only its time; only the hook may', async () => {
        const { user, hook } = await hookFor();
        const d = todayIn(TZ);
        await hook.put('/api/sessions/by-key/cc_h', piece(d, 0, 20));
        await hook.put('/api/sessions/by-key/cc_i', piece(d, 0, 20));
        const chat = asAgent((await createTestToken(user)).token, 'Claude Code');
        await chat.put('/api/sessions/by-key/cc_i', { nextStep: 'Keep me' });

        expect((await chat.put('/api/sessions/by-key/cc_h', { retire: true, localDay: d })).status).toBe(400);
        expect((await hook.put('/api/sessions/by-key/cc_h', { source: 'hook', retire: true, localDay: d })).body.data).toEqual({ retired: true });
        expect((await hook.put('/api/sessions/by-key/cc_i', { source: 'hook', retire: true, localDay: d })).body.data).toEqual({ retired: true });
        expect((await hook.put('/api/sessions/by-key/cc_none', { source: 'hook', retire: true, localDay: d })).body.data).toEqual({ retired: false });
        const rows = await prisma.workSession.findMany({ where: { userId: user.id }, select: { key: true, minutes: true, nextStep: true, spans: true } });
        expect(rows).toEqual([{ key: 'cc_i', minutes: 0, nextStep: 'Keep me', spans: [] }]);
    });
});

describe('GET /api/sessions/keys (the hook’s one rebuild)', () => {
    it('lists one chat’s rows by key prefix: day, writer, and whether each has spans; only the user’s own', async () => {
        const { user, hook } = await hookFor();
        const d = todayIn(TZ);
        await hook.put('/api/sessions/by-key/cc_z', piece(d, 0, 20));
        await hook.put('/api/sessions/by-key/cc_z:r1', { source: 'hook', kindIfNew: 'build', project: 'p', minutes: 5 });
        const other = await hookFor();
        await other.hook.put('/api/sessions/by-key/cc_z:r2', { source: 'hook', kindIfNew: 'build', project: 'p', minutes: 5 });
        const res = await hook.get('/api/sessions/keys?prefix=cc_z');
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([
            { key: 'cc_z', day: d, source: 'hook', spans: true, project: 'second_brain' },
            { key: 'cc_z:r1', day: d, source: 'hook', spans: false, project: 'p' },
        ]);
        expect((await hook.get('/api/sessions/keys?prefix=cc')).status).toBe(400);
        void user;
    });
});

describe('review fixes (12-04)', () => {
    it('F2: an agent that sends minutes and an end on a hook-timed row changes neither, and the cut names it', async () => {
        const { user, hook } = await hookFor();
        const d = todayIn(TZ);
        const sent = await hook.put('/api/sessions/by-key/cc_m', piece(d, 0, 30));
        const chat = asAgent((await createTestToken(user)).token, 'Claude Code');
        const res = await chat.put('/api/sessions/by-key/cc_m', { title: 'Mine', minutes: 90, endedAt: new Date().toISOString() });
        expect(res.body.data.session).toMatchObject({ title: 'Mine', minutes: 30, endedAt: sent.body.data.session.endedAt, timedBy: 'hook' });
        expect(res.body.data.cut).toContain('minutes');
    });

    it('F2: their own minutes in the app clear the spans; an agent then estimates nothing over them; the rebuild leaves the row', async () => {
        const { user, hook } = await hookFor();
        const d = todayIn(TZ);
        const sent = await hook.put('/api/sessions/by-key/cc_n', piece(d, 0, 30));
        const id = sent.body.data.session._id as string;
        const { updateSession } = await import('../../src/services/learningDb/sessions.service');
        const edited = await updateSession(user.id, id, { minutes: 45 });
        expect(edited).toMatchObject({ minutes: 45, spans: null, timedBy: 'user' });
        const chat = asAgent((await createTestToken(user)).token, 'Claude Code');
        const res = await chat.put('/api/sessions/by-key/cc_n', { nextStep: 'Later' });
        expect(res.body.data.session).toMatchObject({ minutes: 45, timedBy: 'user', nextStep: 'Later' });
        expect((await hook.get('/api/sessions/keys?prefix=cc_n')).body.data[0]).toMatchObject({ key: 'cc_n', spans: true });
    });

    it('F3: the chat’s first row deleted, the later day’s row is still found: one row for that day', async () => {
        const { user, hook } = await hookFor();
        const d2 = todayIn(TZ);
        const d1 = addDays(d2, -1);
        await hook.put('/api/sessions/by-key/cc_p', piece(d1, 0, 20));
        await hook.put('/api/sessions/by-key/cc_p', piece(d2, 0, 20));
        await prisma.workSession.deleteMany({ where: { userId: user.id, key: 'cc_p' } });
        await hook.put('/api/sessions/by-key/cc_p', piece(d2, 0, 40));
        const rows = await prisma.workSession.findMany({ where: { userId: user.id }, select: { key: true, minutes: true } });
        expect(rows).toEqual([{ key: `cc_p:d${d2.replace(/-/g, '')}`, minutes: 40 }]);
        expect((await hook.put('/api/sessions/by-key/cc_p', { source: 'hook', retire: true, localDay: d2 })).body.data).toEqual({ retired: true });
        expect(await prisma.workSession.count({ where: { userId: user.id } })).toBe(0);
    });
});
