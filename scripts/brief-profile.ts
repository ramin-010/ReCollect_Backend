// TIME_TRUTH_PLAN stage 1: where the brief's time goes once every database round trip costs what it costs on
// production. Each query waits DELAY_MS first (production's round trip: about 75 ms on 12-04, from the signed-in
// routes' times against /healthz), so the wall time here is the brief's critical path there. Read-only: no writes
// except what the brief itself does (it marks the buddy's open questions shown only with asks: true; this passes
// asks: false).
//
//   npx ts-node --transpile-only scripts/brief-profile.ts [email] [delayMs]
//
// Prints each reader's wall time and query count alone, then the whole brief's.
import 'dotenv/config';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

const DELAY_MS = Number(process.argv[3] ?? 75);
const label = new AsyncLocalStorage<{ queries: number }>();
let total = 0;
const origQuery = pg.Client.prototype.query as (...a: unknown[]) => unknown;
// Every query the pg client sends waits the round trip first (both the promise and the callback form; the pool
// calls the callback form). A query object (a submittable) is counted but sent at once.
(pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
    const ctx = label.getStore();
    if (ctx) ctx.queries++;
    total++;
    const first = args[0] as { submit?: unknown } | undefined;
    if (first && typeof first === 'object' && typeof first.submit === 'function') return origQuery.apply(this, args);
    const last = args[args.length - 1];
    if (typeof last === 'function') {
        setTimeout(() => origQuery.apply(this, args), DELAY_MS);
        return undefined;
    }
    return new Promise((resolve) => setTimeout(resolve, DELAY_MS)).then(() => origQuery.apply(this, args));
};

async function main() {
    const { prisma } = await import('../src/db/prisma');
    const email = process.argv[2];
    const user = email
        ? await prisma.user.findUniqueOrThrow({ where: { email }, select: { id: true, email: true } })
        : await prisma.workSession.groupBy({ by: ['userId'], _count: { _all: true }, orderBy: { _count: { userId: 'desc' } }, take: 1 }).then(async (r) => prisma.user.findUniqueOrThrow({ where: { id: r[0]!.userId }, select: { id: true, email: true } }));
    const userId = user.id;
    const now = new Date();
    const { getToday } = await import('../src/services/learningDb/today.service');
    const { getLearningSettings } = await import('../src/services/learningDb/settings.service');
    const { listSessions, projectByKey } = await import('../src/services/learningDb/sessions.service');
    const { loadCoachRows } = await import('../src/services/coach/coach.service');
    const { coachWindow } = await import('../src/services/coach/evidence');
    const { loadLearningContext } = await import('../src/services/learningDb/common');
    const { progressLens } = await import('../src/services/learningDb/lens');
    const { reviewDue, weekStartOf, weekTargets } = await import('../src/services/learningDb/week.service');
    const { getMirror, goalPaths } = await import('../src/services/mirror/mirror.service');
    const { taskSummary } = await import('../src/services/tasks/tasks.service');
    const { listDecisions } = await import('../src/services/learningDb/decisions.service');
    const { buddyBrief } = await import('../src/services/buddy/memory.service');
    const { workForBrief } = await import('../src/services/buddy/work');
    const { getBrief } = await import('../src/services/brief/brief.service');

    const ctx = await loadLearningContext(userId, now);
    const window = coachWindow(ctx.today);
    const weekStart = weekStartOf(ctx.today);
    const project = (await prisma.project.findFirst({ where: { userId }, orderBy: { updatedAt: 'desc' }, select: { key: true } }))?.key;
    const readers: Array<[string, () => Promise<unknown>]> = [
        ['loadLearningContext', () => loadLearningContext(userId, now)],
        ['getToday', () => getToday(userId, now)],
        ['getLearningSettings', () => getLearningSettings(userId)],
        ['listSessions(14, lens)', () => progressLens(userId).then((lens) => listSessions(userId, { days: 14, lens }, now))],
        ['projectByKey', () => (project ? projectByKey(userId, project) : Promise.resolve(null))],
        ['loadCoachRows', () => loadCoachRows(userId, ctx, window)],
        ['weekTargets', () => weekTargets(userId, weekStart, ctx.tz)],
        ['reviewDue', () => reviewDue(userId, ctx.today)],
        ['getMirror (no longer in the brief)', () => getMirror(userId, now)],
        ['goalPaths', () => goalPaths(userId, now)],
        ['taskSummary', () => taskSummary(userId, now)],
        ['listDecisions(due)', () => listDecisions(userId, { due: true }, now)],
        ['listDecisions(project)', () => (project ? listDecisions(userId, { project }, now) : Promise.resolve([]))],
        ['buddyBrief', () => buddyBrief(userId, { project })],
        ['workForBrief', () => workForBrief(userId, {}, now)],
    ];
    console.log(`user ${user.email}  project ${project ?? '-'}  round trip ${DELAY_MS} ms\n`);
    for (const [name, run] of readers) {
        const store = { queries: 0 };
        const t = Date.now();
        await label.run(store, run);
        console.log(`${name.padEnd(36)} ${String(Date.now() - t).padStart(6)} ms  ${String(store.queries).padStart(3)} queries`);
    }
    // The whole brief: queries counted by the global counter (a pooled query can lose its reader's label).
    for (let i = 0; i < 2; i++) {
        const before = total;
        const t = Date.now();
        await getBrief(userId, { project, asks: false }, now);
        console.log(`\nWHOLE getBrief (run ${i + 1})     ${String(Date.now() - t).padStart(6)} ms  ${String(total - before).padStart(3)} queries`);
    }
    await prisma.$disconnect();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
