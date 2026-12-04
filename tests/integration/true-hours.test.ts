// TIME_TRUTH_PLAN stage 5: three chats in three projects over the same three hours are three hours in every total the
// app and the AI read (the day's list, Home's line, the heat map, Where you stand, a minutes target, the brief's week, the
// work log), and each project keeps its own three ("in parallel"); two chats in one project at once count once.
import { describe, expect, it } from 'vitest';
import { today as todayIn } from '../../src/services/learning';
import { createTestUser } from '../helpers/auth';
import { api } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';

const TZ = 'Asia/Kolkata';
/** 10:00 IST on a day, as ISO, plus minutes. */
const ist = (day: string, minutes = 0) => new Date(Date.parse(`${day}T04:30:00Z`) + minutes * 60_000).toISOString();
const sec = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const piece = (day: string, project: string, from: number, to: number) => ({
    source: 'hook',
    kindIfNew: 'build',
    projectKind: 'personal',
    project,
    localDay: day,
    tz: TZ,
    startedAt: ist(day, from),
    endedAt: ist(day, to),
    minutes: to - from,
    spans: [[sec(ist(day, from)), sec(ist(day, to))]],
});

async function threeInParallel() {
    const user = await createTestUser();
    await api(user).patch('/api/buddy/settings', { enabled: true, workLog: true });
    const hook = asAgent((await createTestToken(user, ['read', 'sessions:write'], 'Claude Code hook')).token, 'Claude Code hook');
    const d = todayIn(TZ);
    for (const [key, project] of [['cc_erp', 'erp'], ['cc_upfly', 'upfly'], ['cc_kaaga', 'kaaga']] as const) {
        expect((await hook.put(`/api/sessions/by-key/${key}`, piece(d, project, 0, 180))).status).toBe(200);
    }
    // A second chat in erp for the last hour of the same three: erp is still three hours.
    expect((await hook.put('/api/sessions/by-key/cc_erp2', piece(d, 'erp', 120, 180))).status).toBe(200);
    return { user, hook, d };
}

describe('true hours across parallel chats (TIME_TRUTH_PLAN stage 5)', () => {
    it('the day is 180 minutes on every total; each project keeps its own 180', async () => {
        const { user, hook, d } = await threeInParallel();

        // #1-3: the day's list (Home's "Today so far" and the Sessions sheet).
        const list = (await api(user).get('/api/sessions?days=1')).body.data;
        expect(list.days[0]).toMatchObject({ day: d, total: 180, minutes: { build: 180 }, progress: { total: 180 } });
        const erp = list.sessions.find((s: { key: string }) => s.key === 'cc_erp');
        expect(erp.alongside).toBe(3);

        // #13-14: the heat map's day and Where you stand's week.
        const stand = (await api(user).get('/api/mirror/stand?lens=all')).body.data;
        const day = stand.days.find((x: { day: string }) => x.day === d);
        expect(day).toMatchObject({ minutes: 180, byKind: { build: 180 } });
        expect(day.places.map((p: { name: string; minutes: number }) => [p.name, p.minutes]).sort()).toEqual([
            ['erp', 180],
            ['kaaga', 180],
            ['upfly', 180],
        ]);
        expect(stand.periods.week.current.totalMinutes).toBe(180);

        // #5: a minutes target counts the hours, once.
        const target = (await api(user).post('/api/week/targets', { text: 'Build about 10 hours', measure: 'minutes', amount: 600 })).body.data;
        expect(target.progress).toEqual({ done: 180, total: 600 });

        // The brief's week (what the AI is told).
        const brief = (await hook.get('/api/brief')).body.data;
        expect(brief.week.targets.find((t: { text: string }) => t.text === 'Build about 10 hours').progress).toEqual({ done: 180, total: 600 });

        // #4: each folder's 4 weeks are its own time.
        const projects = (await api(user).get('/api/projects')).body.data as Array<{ key: string; minutes28: number }>;
        expect(Object.fromEntries(projects.map((p) => [p.key, p.minutes28]))).toEqual({ erp: 180, upfly: 180, kaaga: 180 });

        // #24: the work log's erp that day: two chats at once count once.
        expect((await hook.post('/api/buddy/work/line', { text: 'Finished the invoice export', project: 'erp' })).status).toBe(201);
        const work = (await hook.get(`/api/buddy/work?from=${d}&to=${d}`)).body.data;
        expect(work[0].projects.find((p: { project: string }) => p.project === 'erp')).toMatchObject({ minutes: 180, sessions: 2, parallel: true });
    });
});
