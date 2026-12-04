// TIME_TRUTH_PLAN stage 5 screens (dev only, QA account): three chats in three folders over the same three hours today
// (10:00-13:00, the account's clock), written as the hook writes them. `--remove` takes them away.
// Run: npx ts-node --transpile-only scripts/seed-parallel-qa.ts [--remove]
import { prisma } from '../src/db/prisma';
import { loadLearningContext } from '../src/services/learningDb/common';
import { upsertSessionByKey } from '../src/services/learningDb/sessions.service';
import { startOfDay } from '../src/services/learning';

const KEYS: Array<[string, string]> = [
    ['cc_qa_parallel_1', 'shop-app'],
    ['cc_qa_parallel_2', 'travel-blog'],
    ['cc_qa_parallel_3', 'notes-tool'],
];

async function main() {
    const user = await prisma.user.findFirst({ where: { email: 'qa@recollect.local' }, select: { id: true } });
    if (!user) throw new Error('No QA account on this database');
    await prisma.workSession.deleteMany({ where: { userId: user.id, key: { startsWith: 'cc_qa_parallel_' } } });
    if (process.argv.includes('--remove')) {
        console.log('removed');
        return;
    }
    const ctx = await loadLearningContext(user.id, new Date());
    const from = new Date(startOfDay(ctx.today, ctx.tz).getTime() + 10 * 3600_000);
    const to = new Date(from.getTime() + 3 * 3600_000);
    const writer = { userId: user.id, actor: { userId: user.id, agentName: 'Claude Code hook', tokenId: null } };
    for (const [key, project] of KEYS) {
        const out = await upsertSessionByKey(writer, key, {
            source: 'hook',
            kindIfNew: 'build',
            project,
            projectKind: 'personal',
            titleIfNew: `Work on ${project}`,
            localDay: ctx.today,
            startedAt: from.toISOString(),
            endedAt: to.toISOString(),
            minutes: 180,
            spans: [[Math.floor(from.getTime() / 1000), Math.floor(to.getTime() / 1000)]],
        });
        console.log(out.session.key, out.session.day, out.session.minutes);
    }
}

main()
    .catch((e) => {
        console.error(e);
        process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
