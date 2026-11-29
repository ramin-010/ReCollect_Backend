// ECOSYSTEM_AUDIT_PLAN rule 2 (11-29): a refusal answered to an unattended client (a token: the Claude Code hook, the MCP
// tools, the phone) is kept, so the owner sees it on the People page. The Claude Code hook was refused 32 times over
// three days (a commit subject over a limit the service would have trimmed) and nobody saw it: the hook writes one line
// on the PC, and the server logged 5xx only.
//
// What is kept: the person, the route as the router writes it (no ids), the status, the agent's name and the first
// issue (200 characters). Never the body. The same refusal (person, route, status, issue) is written at most once in
// ten minutes (a client that retries at every start does not fill the table). Rows older than 30 days go on the next read.
import { prisma } from '../../db/prisma';

export const REFUSAL_KEEP_DAYS = 30;
const SAME_REFUSAL_MS = 10 * 60_000;
const ISSUE_MAX = 200;

const lastWritten = new Map<string, number>();

export interface Refusal {
    userId: string;
    status: number;
    route: string;
    agent: string;
    issue: string;
}

/** Keeps one refusal (fire and forget: a failure here never changes the answer). */
export function recordRefusal(r: Refusal, now: Date = new Date()): void {
    const issue = r.issue.replace(/\s+/g, ' ').trim().slice(0, ISSUE_MAX);
    const route = r.route.slice(0, 200);
    const agent = r.agent.slice(0, 60);
    const key = `${r.userId}\u0000${route}\u0000${r.status}\u0000${issue}`;
    const before = lastWritten.get(key);
    if (before !== undefined && now.getTime() - before < SAME_REFUSAL_MS) return;
    lastWritten.set(key, now.getTime());
    if (lastWritten.size > 5000) for (const [k, t] of lastWritten) if (now.getTime() - t >= SAME_REFUSAL_MS) lastWritten.delete(k);
    prisma.clientRefusal.create({ data: { userId: r.userId, status: r.status, route, agent, issue, at: now } }).catch((err: unknown) => {
        console.warn(`[refusal] not kept: ${(err as Error).message}`);
    });
}

export interface RefusalGroup {
    route: string;
    status: number;
    issue: string;
    agents: string[];
    /** Rows (each one at most every ten minutes per person). */
    count: number;
    /** How many people it happened to (never who). */
    people: number;
    last: string;
}

/** The People page: the last `days` days' refusals, grouped by route, status and issue, newest first. */
export async function refusalsView(days = 7, now: Date = new Date()): Promise<RefusalGroup[]> {
    await prisma.clientRefusal.deleteMany({ where: { at: { lt: new Date(now.getTime() - REFUSAL_KEEP_DAYS * 86_400_000) } } });
    const rows = await prisma.clientRefusal.findMany({
        where: { at: { gte: new Date(now.getTime() - days * 86_400_000) } },
        orderBy: { at: 'desc' },
        take: 2000,
        select: { userId: true, status: true, route: true, agent: true, issue: true, at: true },
    });
    const groups = new Map<string, RefusalGroup & { users: Set<string> }>();
    for (const r of rows) {
        const key = `${r.route}\u0000${r.status}\u0000${r.issue}`;
        let g = groups.get(key);
        if (!g) {
            g = { route: r.route, status: r.status, issue: r.issue, agents: [], count: 0, people: 0, last: r.at.toISOString(), users: new Set() };
            groups.set(key, g);
        }
        g.count += 1;
        g.users.add(r.userId);
        if (!g.agents.includes(r.agent)) g.agents.push(r.agent);
    }
    return [...groups.values()].map(({ users, ...g }) => ({ ...g, people: users.size })).slice(0, 50);
}

export function resetRefusalsForTests(): void {
    lastWritten.clear();
}
