// TIME_TRUTH_PLAN stage 4 smoke (dev only): the built hook (mcp/dist/hook.js) against the running dev backend, in a
// scratch ~/.kaaga, the worker in its own process as on a real PC. A start, a prompt and a reply's end, no SessionEnd:
// the row is on the server with its spans, its day and `timedBy: hook`. QA account only; cleans up after itself.
// Run: npx ts-node --transpile-only scripts/smoke-worker.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prisma } from '../src/db/prisma';
import { createApiToken, revokeApiToken } from '../src/services/apiTokens/apiTokens.service';

const HOOK = path.resolve(__dirname, '../../mcp/dist/hook.js');
const URL = process.env['SMOKE_URL'] ?? 'http://localhost:8002';

async function main() {
    const user = await prisma.user.findFirst({ where: { email: 'qa@recollect.local' }, select: { id: true } });
    if (!user) throw new Error('No QA account on this database');
    const created = await createApiToken(user.id, { name: 'Claude Code hook', scopes: ['read', 'sessions:write'] });
    const home = mkdtempSync(path.join(os.tmpdir(), 'kaaga-smoke-'));
    const root = home.replace(/\\/g, '/');
    const project = `${root}/work/smoke-worker`;
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(home, 'hooks.json'), JSON.stringify({ url: URL, token: created.token, allow: [`${root}/work/`], brief: false }));
    const env: NodeJS.ProcessEnv = { ...process.env, KAAGA_HOOKS_HOME: home, KAAGA_HOOKS_MIN_MINUTES: '0' };
    delete env['KAAGA_HOOKS_SYNC'];
    const id = `smoke${Date.now().toString(36)}`;
    const hook = (event: string, extra: Record<string, unknown> = {}) => execFileSync(process.execPath, [HOOK, event], { input: JSON.stringify({ session_id: id, cwd: project, source: 'startup', ...extra }), env, encoding: 'utf8', timeout: 30_000 });
    try {
        hook('start');
        hook('prompt', { prompt: 'Smoke test of the worker, please' });
        await new Promise((r) => setTimeout(r, 1500));
        // The worker runs after a reply when its last run is over a minute old: as if the start's run were long ago.
        writeFileSync(path.join(home, 'open', '.sync-state.json'), JSON.stringify({ lastRunAt: new Date(Date.now() - 120_000).toISOString() }));
        const t = Date.now();
        hook('stop');
        console.log(`stop hook answered in ${Date.now() - t} ms (the worker runs on its own)`);
        let row = null;
        for (let i = 0; i < 40 && !row?.spans; i++) {
            await new Promise((r) => setTimeout(r, 500));
            row = await prisma.workSession.findFirst({ where: { userId: user.id, key: `cc_${id}` }, select: { key: true, minutes: true, spans: true, timedBy: true, day: true, source: true } });
        }
        console.log('row:', row ? { key: row.key, minutes: row.minutes, spans: row.spans, timedBy: row.timedBy, day: row.day.toISOString().slice(0, 10), source: row.source } : 'MISSING (waited 20 s)');
        if (!row?.spans || row.timedBy !== 'hook') {
            process.exitCode = 1;
            try {
                console.log('hook.log:', require('node:fs').readFileSync(path.join(home, 'hook.log'), 'utf8'));
            } catch {
                console.log('hook.log: (none)');
            }
            console.log('open/:', require('node:fs').readdirSync(path.join(home, 'open')));
        }
        await prisma.workSession.deleteMany({ where: { userId: user.id, key: { startsWith: `cc_${id}` } } });
        await prisma.project.deleteMany({ where: { userId: user.id, key: 'smoke-worker' } });
    } finally {
        await revokeApiToken(user.id, created._id).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 1500));
        rmSync(home, { recursive: true, force: true });
        await prisma.$disconnect();
    }
}

void main();
