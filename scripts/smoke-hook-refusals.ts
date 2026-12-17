// ECOSYSTEM_AUDIT_PLAN smoke (dev only): the built hook (mcp/dist/hook.js) against the running dev backend, in a scratch
// ~/.kaaga, with a repo whose newest commit subject is 700 characters (the shape refused 32 times over 11-27..29).
// Prints what the server kept. QA account only. Run: npx tsx scripts/smoke-hook-refusals.ts
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prisma } from '../src/db/prisma';
import { createApiToken, revokeApiToken } from '../src/services/apiTokens/apiTokens.service';

const HOOK = path.resolve(__dirname, '../../mcp/dist/hook.js');
const URL = process.env['SMOKE_URL'] ?? 'http://localhost:8002';

function hook(event: string, input: Record<string, unknown>, env: NodeJS.ProcessEnv): string {
    return execFileSync(process.execPath, [HOOK, event], { input: JSON.stringify(input), env, encoding: 'utf8', timeout: 30_000 });
}

async function main() {
    const user = await prisma.user.findFirst({ where: { email: 'qa@recollect.local' }, select: { id: true } });
    if (!user) throw new Error('No QA account on this database');
    const created = await createApiToken(user.id, { name: 'Claude Code hook', scopes: ['read', 'sessions:write'] });
    const home = mkdtempSync(path.join(os.tmpdir(), 'kaaga-smoke-'));
    const root = home.replace(/\\/g, '/');
    const project = `${root}/work/smoke-proj`;
    mkdirSync(project, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'First');
    writeFileSync(path.join(home, 'hooks.json'), JSON.stringify({ url: URL, token: created.token, allow: [`${root}/work/`], brief: true }));
    const env = { ...process.env, KAAGA_HOOKS_HOME: home, KAAGA_HOOKS_MIN_MINUTES: '0', KAAGA_HOOKS_MIN_PROMPTS: '0' };
    const id = `smoke${Date.now().toString(36)}`;
    const input = { session_id: id, cwd: project, source: 'startup' };
    try {
        const out = hook('start', input, env);
        console.log('start brief:', out.trim() ? `${out.trim().slice(0, 120)}…` : '(none)');
        hook('prompt', { ...input, prompt: 'Smoke test of the refusal fixes, please' }, env);
        git('commit', '-q', '--allow-empty', '-m', `MCP: ${'what an AI adds it can take back '.repeat(21)}`.slice(0, 700));
        hook('prompt', { ...input, prompt: 'And one more turn of it' }, env);
        hook('end', input, env);
        const row = await prisma.workSession.findFirst({ where: { userId: user.id, key: `cc_${id}` }, select: { key: true, title: true, minutes: true, details: true, day: true } });
        const details = row?.details as { commits?: string[] } | null;
        console.log('row:', row ? { key: row.key, title: `${row.title.slice(0, 40)}… (${row.title.length})`, minutes: row.minutes, commits: details?.commits?.map((c) => c.length) } : 'MISSING');
        let log = '';
        try {
            log = execFileSync(process.platform === 'win32' ? 'cmd' : 'cat', process.platform === 'win32' ? ['/c', 'type', path.join(home, 'hook.log')] : [path.join(home, 'hook.log')], { encoding: 'utf8' });
        } catch {
            log = '(no hook.log)';
        }
        console.log('hook.log:', log.trim() || '(empty)');
        if (!row) process.exitCode = 1;
        if (row) await prisma.workSession.delete({ where: { userId_key: { userId: user.id, key: `cc_${id}` } } });
    } finally {
        await revokeApiToken(user.id, created._id).catch(() => undefined);
        rmSync(home, { recursive: true, force: true });
        await prisma.$disconnect();
    }
}

void main();
