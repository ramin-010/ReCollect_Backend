// TIME_TRUTH_PLAN stage 1 smoke (dev only): the built hook (mcp/dist/hook.js) against the running dev backend, in a
// scratch ~/.kaaga. A start prints the key and the brief; a chat left open two hours ago is closed by the detached
// sweep (its own process: the start does not wait for it). QA account only.
// Run: npx ts-node --transpile-only scripts/smoke-start-brief.ts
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
    const project = `${root}/work/smoke-start`;
    mkdirSync(project, { recursive: true });
    mkdirSync(path.join(home, 'open'), { recursive: true });
    writeFileSync(path.join(home, 'hooks.json'), JSON.stringify({ url: URL, token: created.token, allow: [`${root}/work/`], brief: true }));
    // A chat whose window was closed two hours ago without SessionEnd: 20 minutes of stamps.
    const stale = `stale${Date.now().toString(36)}`;
    const t0 = Date.now() - 2 * 3600_000;
    const stamps = Array.from({ length: 11 }, (_, i) => new Date(t0 + i * 2 * 60_000).toISOString());
    writeFileSync(
        path.join(home, 'open', `${stale}.json`),
        JSON.stringify({ key: `cc_${stale}`, sessionId: stale, cwd: project, project: 'smoke-start', startedAt: stamps[0], stamps, prompts: 6, heads: [] })
    );
    const env: NodeJS.ProcessEnv = { ...process.env, KAAGA_HOOKS_HOME: home };
    delete env['KAAGA_HOOKS_SWEEP'];
    const id = `smoke${Date.now().toString(36)}`;
    try {
        const t = Date.now();
        const out = execFileSync(process.execPath, [HOOK, 'start'], { input: JSON.stringify({ session_id: id, cwd: project, source: 'startup' }), env, encoding: 'utf8', timeout: 30_000 });
        const took = Date.now() - t;
        console.log(`start answered in ${took} ms`);
        console.log('names the key:', out.includes(`key cc_${id}`));
        console.log('carries the brief:', out.includes('Where the user stands:'));
        // The detached sweep closes the stale chat on its own.
        let row = null;
        for (let i = 0; i < 40 && !row; i++) {
            await new Promise((r) => setTimeout(r, 500));
            row = await prisma.workSession.findFirst({ where: { userId: user.id, key: `cc_${stale}` }, select: { key: true, minutes: true } });
        }
        console.log('stale chat closed by the detached sweep:', row ? `${row.minutes} min` : 'NO (waited 20 s)');
        if (!out.includes(`key cc_${id}`) || !row) process.exitCode = 1;
        if (row) await prisma.workSession.delete({ where: { userId_key: { userId: user.id, key: `cc_${stale}` } } });
        await prisma.project.deleteMany({ where: { userId: user.id, key: 'smoke-start' } });
    } finally {
        await revokeApiToken(user.id, created._id).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 1000));
        rmSync(home, { recursive: true, force: true });
        await prisma.$disconnect();
    }
}

void main();
