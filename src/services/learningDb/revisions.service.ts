// Revisions (LEARNING_SPEC §2 #4–7): start, complete, uncomplete ("Unmark"), reschedule.
//
// Write paths (one transaction each): lock the user row and the item's chain rows FOR UPDATE, run
// the engine, apply its patches, then the streak side effects (global + subject streak +
// DailyHistory). Completions store the engine's CompletionUndo on the revision so an undo
// restores the later cycles' dates exactly; the streak snapshots make the same-day undo exact.
// Responses are loaded after the commit (relation includes never run on the tx client).
import { pagesWithOwnSchedule } from '../docs/docTree.service';
import { Prisma } from '@prisma/client';
import type { Revision as RevisionRow } from '@prisma/client';
import { prisma, type TxClient } from '../../db/prisma';
import { isUniqueViolation } from '../../db/errors';
import {
    completeRevision,
    describeSchedule,
    isMastered,
    thenDay as engineThenDay,
    replaceSchedule,
    rescheduleRevision,
    ruleOf,
    startPlan,
    storedRule,
    parseSchedule,
    streakEffectsOfCompletion,
    streakEffectsOfUncompletion,
    uncompleteRevision,
    type DailyHistoryEntry,
    type DayString,
    type RevisionPatch,
    type StreakState,
    type SubjectStreakInput,
    type ScheduleRule,
    isValidDay,
} from '../learning';
import { LearningError } from '../learning/errors';
import { badRequest, LearningHttpError, notFound } from '../learning/http';
import {
    serializeChain,
    serializeRevisionItem,
    type ChainRevisionJson,
    type RevisionItemSource,
} from '../../db/serializers/learning';
import {
    dayRange,
    fromDbDay,
    globalStreakData,
    globalStreakOf,
    LIVE_REVIEWS,
    loadLearningContext,
    lockLearningContext,
    sameStreak,
    subjectStreakData,
    subjectStreakOf,
    toDbDay,
    toEngineRevision,
    undoJson,
    parseUndo,
    type LearningContext,
} from './common';
import { ensureLearningRollover } from './rollover.service';
import { poke } from '../scheduler/scheduler';

// ─── Shared reads ──────────────────────────────────────────────────────

const subjectRefSelect = { id: true, name: true, color: true } as const;

/** What serializeRevisionItem needs; read on the root client only (2 relations). */
export const revisionItemInclude = {
    topic: { select: { id: true, title: true, tags: true, docId: true, doc: { select: { title: true, cardBlockId: true } }, subject: { select: subjectRefSelect } } },
    capture: { select: { id: true, title: true, content: true, url: true, attachments: true, category: true, subject: { select: subjectRefSelect } } },
} satisfies Prisma.RevisionInclude;

export type RevisionWithItem = Prisma.RevisionGetPayload<{ include: typeof revisionItemInclude }>;

export const itemSource = (r: RevisionWithItem): RevisionItemSource => ({ topic: r.topic, capture: r.capture });

const chainWhere = (r: Pick<RevisionRow, 'topicId' | 'captureId'>): Prisma.RevisionWhereInput =>
    r.topicId ? { topicId: r.topicId } : { captureId: r.captureId };

/** The serialized RevisionItem + chain of one revision, read after a write. */
async function loadItemAndChain(revisionId: string): Promise<{ item: ReturnType<typeof serializeRevisionItem>; chain: ChainRevisionJson[] }> {
    const row = await prisma.revision.findUniqueOrThrow({ where: { id: revisionId }, include: revisionItemInclude });
    const chainRows = await prisma.revision.findMany({ where: chainWhere(row), orderBy: { cycleNumber: 'asc' } });
    const laterDone = chainRows.some((r) => r.cycleNumber > row.cycleNumber && r.status === 'done');
    const extras = row.status === 'done' ? { canUndo: !laterDone } : {};
    return { item: serializeRevisionItem(row, itemSource(row), extras), chain: serializeChain(chainRows) };
}

/** The user's revision (404 otherwise) and its whole chain, rows locked FOR UPDATE. */
async function lockChain(tx: TxClient, userId: string, revisionId: string): Promise<{ target: RevisionRow; chain: RevisionRow[] }> {
    const target = await tx.revision.findFirst({ where: { id: revisionId, userId } });
    if (!target) throw notFound();
    if (target.topicId) {
        await tx.$queryRaw`SELECT "id" FROM "Revision" WHERE "topicId" = ${target.topicId} FOR UPDATE`;
    } else {
        await tx.$queryRaw`SELECT "id" FROM "Revision" WHERE "captureId" = ${target.captureId} FOR UPDATE`;
    }
    const chain = await tx.revision.findMany({ where: chainWhere(target), orderBy: { cycleNumber: 'asc' } });
    const locked = chain.find((r) => r.id === revisionId) ?? target;
    return { target: locked, chain };
}

async function applyPatches(tx: TxClient, patches: readonly RevisionPatch[], extra: Map<string, Prisma.RevisionUpdateInput> = new Map()): Promise<void> {
    const ids = new Set([...patches.map((p) => p.id), ...extra.keys()]);
    for (const id of ids) {
        const data: Prisma.RevisionUpdateInput = { ...(extra.get(id) ?? {}) };
        for (const p of patches) {
            if (p.id !== id) continue;
            if (p.status !== undefined) data.status = p.status;
            if (p.completedAt !== undefined) data.completedAt = p.completedAt;
            if (p.scheduledFor !== undefined) data.scheduledFor = toDbDay(p.scheduledFor);
        }
        await tx.revision.update({ where: { id }, data, select: { id: true } });
    }
}

async function subjectIdOf(tx: TxClient, r: Pick<RevisionRow, 'topicId' | 'captureId'>): Promise<string | null> {
    if (r.topicId) return (await tx.topic.findUnique({ where: { id: r.topicId }, select: { subjectId: true } }))?.subjectId ?? null;
    if (r.captureId) return (await tx.capture.findUnique({ where: { id: r.captureId }, select: { subjectId: true } }))?.subjectId ?? null;
    return null;
}

const ofSubject = (subjectId: string): Prisma.RevisionWhereInput => ({
    OR: [{ topic: { subjectId } }, { capture: { subjectId } }],
});

/** Pending revisions scheduled on or before `day` (all, or one subject's). */
function countPendingDue(tx: TxClient, userId: string, day: DayString, subjectId?: string): Promise<number> {
    return tx.revision.count({
        where: { userId, status: 'pending', scheduledFor: { lte: toDbDay(day) }, ...(subjectId ? ofSubject(subjectId) : {}), AND: [LIVE_REVIEWS] },
    });
}

/** Revisions completed on `day` in the user's zone (all, or one subject's). */
function countCompletedOn(tx: TxClient, userId: string, day: DayString, tz: string, subjectId?: string): Promise<number> {
    return tx.revision.count({
        where: { userId, status: 'done', completedAt: dayRange(day, tz), ...(subjectId ? ofSubject(subjectId) : {}) },
    });
}

async function loadSubjectState(tx: TxClient, userId: string, subjectId: string, day: DayString) {
    const streakRow = await tx.subjectStreak.findUnique({ where: { userId_subjectId: { userId, subjectId } } });
    const historyRow = await tx.dailyHistory.findUnique({ where: { userId_subjectId_date: { userId, subjectId, date: toDbDay(day) } } });
    const history: DailyHistoryEntry | null = historyRow
        ? {
              subjectId,
              day: fromDbDay(historyRow.date),
              revisionsDue: historyRow.revisionsDue,
              revisionsDone: historyRow.revisionsDone,
              streakMaintained: historyRow.streakMaintained,
          }
        : null;
    return { streak: streakRow ? subjectStreakOf(streakRow) : null, history, historyExists: historyRow !== null };
}

async function writeGlobal(tx: TxClient, ctx: LearningContext, next: StreakState): Promise<void> {
    if (sameStreak(globalStreakOf(ctx.user), next)) return;
    await tx.user.update({ where: { id: ctx.user.id }, data: globalStreakData(next), select: { id: true } });
}

async function writeSubjectStreak(tx: TxClient, userId: string, subjectId: string, before: StreakState | null, next: StreakState | null): Promise<void> {
    if (!next || (before && sameStreak(before, next))) return;
    const data = subjectStreakData(next);
    await tx.subjectStreak.upsert({
        where: { userId_subjectId: { userId, subjectId } },
        create: { userId, subjectId, ...data },
        update: data,
        select: { userId: true },
    });
}

async function writeHistory(tx: TxClient, userId: string, subjectId: string, day: DayString, existed: boolean, next: DailyHistoryEntry | null): Promise<void> {
    const where = { userId_subjectId_date: { userId, subjectId, date: toDbDay(day) } };
    if (next === null) {
        if (existed) await tx.dailyHistory.delete({ where, select: { id: true } });
        return;
    }
    const data = { revisionsDue: next.revisionsDue, revisionsDone: next.revisionsDone, streakMaintained: next.streakMaintained };
    await tx.dailyHistory.upsert({
        where,
        create: { userId, subjectId, date: toDbDay(next.day), ...data },
        update: data,
        select: { id: true },
    });
}

export interface StreakJson {
    current: number;
    longest: number;
}

const streakJson = (s: StreakState): StreakJson => ({ current: s.current, longest: s.longest });

// ─── #4 Start ──────────────────────────────────────────────────────────

export type RevisionTarget = { topicId: string } | { captureId: string };

const targetWhere = (target: RevisionTarget): Prisma.RevisionWhereInput =>
    'topicId' in target ? { topicId: target.topicId } : { captureId: target.captureId };

/** REVISION_SCHEDULE_PLAN §2: the rule an item's reviews were made from (null column = 1, 3, 7, 21). */
export async function itemRule(db: TxClient | typeof prisma, row: { topicId: string | null; captureId: string | null }): Promise<ScheduleRule> {
    if (row.topicId) return ruleOf((await db.topic.findUnique({ where: { id: row.topicId }, select: { schedule: true } }))?.schedule);
    if (row.captureId) return ruleOf((await db.capture.findUnique({ where: { id: row.captureId }, select: { schedule: true } }))?.schedule);
    return ruleOf(null);
}

/** The user's default rule (R9). */
export async function defaultRule(db: TxClient | typeof prisma, userId: string): Promise<ScheduleRule> {
    return ruleOf((await db.user.findUnique({ where: { id: userId }, select: { revisionSchedule: true } }))?.revisionSchedule);
}

/** A schedule from a request body (BAD_SCHEDULE 400 with a sentence), or undefined when none was sent. */
export function scheduleFrom(input: unknown, today: DayString): ScheduleRule | undefined {
    return input === undefined || input === null ? undefined : parseSchedule(input, today);
}

const ruleJson = (rule: ScheduleRule): Prisma.InputJsonValue | typeof Prisma.DbNull => {
    const stored = storedRule(rule);
    return stored ? (stored as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
};

async function writeItemRule(tx: TxClient, target: RevisionTarget, rule: ScheduleRule): Promise<void> {
    const schedule = ruleJson(rule);
    if ('topicId' in target) await tx.topic.update({ where: { id: target.topicId }, data: { schedule }, select: { id: true } });
    else await tx.capture.update({ where: { id: target.captureId }, data: { schedule }, select: { id: true } });
}

/**
 * Starts an item's reviews on `today` inside a transaction (no ownership check): the given rule, else the user's
 * default (REVISION_SCHEDULE_PLAN R9). After done or stopped reviews it numbers on (start again).
 */
export async function createRevisionChain(tx: TxClient, userId: string, target: RevisionTarget, today: DayString, rule?: ScheduleRule): Promise<void> {
    const where = targetWhere(target);
    const use = rule ?? (await defaultRule(tx, userId));
    const existing = await tx.revision.findMany({ where });
    const { rows, cyclesPatch } = startPlan(today, existing.map(toEngineRevision), use);
    if (existing.length) await tx.revision.updateMany({ where, data: { cycles: cyclesPatch } });
    await tx.revision.createMany({
        data: rows.map((p) => ({
            userId,
            topicId: 'topicId' in target ? target.topicId : null,
            captureId: 'captureId' in target ? target.captureId : null,
            cycleNumber: p.cycleNumber,
            intervalDays: p.intervalDays,
            scheduledFor: toDbDay(p.scheduledFor),
            status: p.status,
            completedAt: null,
            cycles: p.cycles,
        })),
    });
    await writeItemRule(tx, target, use);
}

/** What a list's review carries about its item's schedule (§4.4, §11). */
export interface ComingExtras {
    /** Pending: the day it comes back if done today. Done: its item's next coming review. null: none. */
    thenDay: string | null;
    /** §4.4: a topic whose doc is a page: the title of the doc it sits in. */
    inside?: string;
    /** §11 (B1): done rows only: the item's last planned review is done. */
    mastered?: boolean;
    /** §11 (N1): pending rows only: the item's rule and its words, for Change schedule on the review's own row. */
    schedule?: ScheduleRule;
    scheduleText?: string;
}

/**
 * REVISION_SCHEDULE_PLAN §4.4 and §11: for the reviews on a list, the day each comes back (`thenDay`), for a page's
 * topic the title of the doc it sits in (`inside`); a pending one also its schedule, a done one whether it is
 * mastered (Home's Done today said "Mastered" after a reload otherwise). Four reads for the whole list.
 */
export async function comingExtras(rows: ReadonlyArray<RevisionWithItem>, today: DayString): Promise<Map<string, ComingExtras>> {
    const listed = rows.filter((r) => r.status === 'pending' || r.status === 'done');
    const out = new Map<string, ComingExtras>();
    if (!listed.length) return out;
    const topicIds = [...new Set(listed.map((r) => r.topicId).filter((x): x is string => !!x))];
    const captureIds = [...new Set(listed.map((r) => r.captureId).filter((x): x is string => !!x))];
    const docIds = [...new Set(listed.map((r) => r.topic?.docId).filter((x): x is string => !!x))];
    const [chains, topics, captures, docs] = await Promise.all([
        prisma.revision.findMany({ where: { OR: [{ topicId: { in: topicIds } }, { captureId: { in: captureIds } }] } }),
        prisma.topic.findMany({ where: { id: { in: topicIds } }, select: { id: true, schedule: true } }),
        prisma.capture.findMany({ where: { id: { in: captureIds } }, select: { id: true, schedule: true } }),
        prisma.doc.findMany({ where: { id: { in: docIds }, parentId: { not: null } }, select: { id: true, parent: { select: { title: true } } } }),
    ]);
    const rules = new Map<string, ScheduleRule>([...topics.map((t) => [`t${t.id}`, ruleOf(t.schedule)] as const), ...captures.map((c) => [`c${c.id}`, ruleOf(c.schedule)] as const)]);
    const parentTitle = new Map(docs.map((d) => [d.id, d.parent?.title?.trim() || 'Untitled']));
    for (const r of listed) {
        const key = r.topicId ? `t${r.topicId}` : `c${r.captureId}`;
        const chain = chains.filter((c) => (r.topicId ? c.topicId === r.topicId : c.captureId === r.captureId)).map(toEngineRevision);
        const inside = r.topic?.docId ? parentTitle.get(r.topic.docId) : undefined;
        if (r.status === 'done') {
            const next = chain.filter((c) => c.status === 'pending').sort((a, b) => (a.scheduledFor < b.scheduledFor ? -1 : a.scheduledFor > b.scheduledFor ? 1 : 0))[0];
            out.set(r.id, { thenDay: next?.scheduledFor ?? null, mastered: isMastered(chain), ...(inside ? { inside } : {}) });
            continue;
        }
        const rule = rules.get(key) ?? ruleOf(null);
        out.set(r.id, { thenDay: engineThenDay(chain, r.id, today, rule), schedule: rule, scheduleText: describeSchedule(rule), ...(inside ? { inside } : {}) });
    }
    return out;
}

/**
 * GET /api/captures/:id/revision (REVISION_SCHEDULE_PLAN §11, N2): a note's coming review and its schedule, for the
 * note's edit dialog ("Revision · every 7 days · Change · Stop"). `next` null: nothing coming.
 */
export async function captureRevision(
    userId: string,
    captureId: string
): Promise<{ title: string; next: { scheduledFor: string; cycleNumber: number; cycles: number | null } | null; done: number; schedule: ScheduleRule; scheduleText: string }> {
    const capture = await prisma.capture.findFirst({ where: { id: captureId, userId }, select: { id: true, schedule: true, title: true, content: true } });
    if (!capture) throw notFound();
    const rows = await prisma.revision.findMany({ where: { captureId }, orderBy: { scheduledFor: 'asc' }, select: { status: true, scheduledFor: true, cycleNumber: true, cycles: true } });
    const next = rows.find((r) => r.status === 'pending');
    const rule = ruleOf(capture.schedule);
    return {
        title: capture.title?.trim() || capture.content?.trim().slice(0, 50) || 'a note',
        next: next ? { scheduledFor: fromDbDay(next.scheduledFor), cycleNumber: next.cycleNumber, cycles: next.cycles } : null,
        done: rows.filter((r) => r.status === 'done').length,
        schedule: rule,
        scheduleText: describeSchedule(rule),
    };
}

/** P2002 on (item, cycle) = a concurrent start won the race. */
export function rethrowAlreadyStarted(err: unknown): never {
    if (isUniqueViolation(err)) throw new LearningError('ALREADY_STARTED', 'This item already has revisions');
    throw err;
}

export async function loadChain(target: { topicId: string } | { captureId: string }): Promise<ChainRevisionJson[]> {
    const rows = await prisma.revision.findMany({ where: target, orderBy: { cycleNumber: 'asc' } });
    return serializeChain(rows);
}

async function ownedItemOr404(tx: TxClient, userId: string, target: RevisionTarget): Promise<void> {
    const owned =
        'topicId' in target
            ? await tx.topic.findFirst({ where: { id: target.topicId, userId }, select: { id: true } })
            : await tx.capture.findFirst({ where: { id: target.captureId, userId }, select: { id: true } });
    if (!owned) throw notFound();
}

/** Locks an item's revision rows (FOR UPDATE) so a start, change or stop can't race a completion. */
async function lockItem(tx: TxClient, target: RevisionTarget): Promise<void> {
    if ('topicId' in target) {
        await tx.$queryRaw`SELECT "id" FROM "Topic" WHERE "id" = ${target.topicId} FOR UPDATE`;
        await tx.$queryRaw`SELECT "id" FROM "Revision" WHERE "topicId" = ${target.topicId} FOR UPDATE`;
    } else {
        await tx.$queryRaw`SELECT "id" FROM "Capture" WHERE "id" = ${target.captureId} FOR UPDATE`;
        await tx.$queryRaw`SELECT "id" FROM "Revision" WHERE "captureId" = ${target.captureId} FOR UPDATE`;
    }
}

/** A page whose coming reviews were stopped by a join (R3): what its Undo puts back. */
export interface JoinedPage {
    topicId: string;
    docId: string;
    title: string;
    rows: StoredRow[];
}

/**
 * REVISION_SCHEDULE_PLAN R3: "revise them with this doc": the coming reviews of every page inside with its own stop
 * (topics, done reviews and notes stay); by R2 the doc's review then covers them.
 */
export async function joinPages(tx: TxClient, userId: string, docId: string): Promise<JoinedPage[]> {
    const own = await pagesWithOwnSchedule(docId, userId, tx);
    const out: JoinedPage[] = [];
    for (const p of own) {
        const stopped = await stopItemRevisions(userId, { topicId: p.topicId }, tx);
        out.push({ topicId: p.topicId, docId: p.docId, title: p.title, rows: stopped.rows });
    }
    return out;
}

/**
 * The rule a start again uses with `resume` (REVISION_SCHEDULE_PLAN §11, N3): the schedule the item had (a stop keeps
 * it), unless it never had one (no rule kept and no reviews ever) or its set days have all passed; then undefined
 * (the user's default).
 */
async function resumeRule(tx: TxClient, target: RevisionTarget, today: DayString): Promise<ScheduleRule | undefined> {
    const stored =
        'topicId' in target
            ? (await tx.topic.findUnique({ where: { id: target.topicId }, select: { schedule: true } }))?.schedule
            : (await tx.capture.findUnique({ where: { id: target.captureId }, select: { schedule: true } }))?.schedule;
    // A null column is the standard 1, 3, 7, 21: what it had only if it ever had reviews.
    if (stored === null || stored === undefined) return (await tx.revision.count({ where: targetWhere(target) })) ? ruleOf(null) : undefined;
    const rule = ruleOf(stored);
    if (rule.kind === 'dates' && !rule.dates.some((d) => d > today)) return undefined;
    return rule;
}

/**
 * POST /api/revisions/start { topicId } | { captureId }, with `schedule` (else the user's default). `resume`: with no
 * `schedule`, the schedule it had before (a stopped doc started again); `resumed` says whether that rule was used.
 */
export async function startItemRevisions(
    userId: string,
    target: RevisionTarget,
    now: Date = new Date(),
    opts: { schedule?: unknown; pages?: 'keep' | 'join'; resume?: boolean } = {}
): Promise<{ chain: ChainRevisionJson[]; joined?: JoinedPage[]; resumed?: boolean; scheduleText: string }> {
    let joined: JoinedPage[] = [];
    let resumed: boolean | undefined;
    let used: ScheduleRule | undefined;
    try {
        await prisma.$transaction(async (tx) => {
            const ctx = await loadLearningContext(userId, now, tx);
            await ownedItemOr404(tx, userId, target);
            await lockItem(tx, target);
            let rule = scheduleFrom(opts.schedule, ctx.today);
            if (!rule && opts.resume) {
                rule = await resumeRule(tx, target, ctx.today);
                resumed = !!rule;
            }
            used = rule ?? (await defaultRule(tx, userId));
            await createRevisionChain(tx, userId, target, ctx.today, used);
            // Revising starts once it is learned: the lesson is ticked on its path (12-24).
            if ('topicId' in target) await tx.topic.updateMany({ where: { id: target.topicId, userId, status: { in: ['planned', 'in_progress'] } }, data: { status: 'done', doneAt: now } });
            if (opts.pages === 'join' && 'topicId' in target) {
                const docId = (await tx.topic.findUnique({ where: { id: target.topicId }, select: { docId: true } }))?.docId;
                if (docId) joined = await joinPages(tx, userId, docId);
            }
        });
    } catch (err) {
        rethrowAlreadyStarted(err);
    }
    return {
        chain: await loadChain(target),
        ...(joined.length ? { joined } : {}),
        ...(resumed !== undefined ? { resumed } : {}),
        scheduleText: used ? describeSchedule(used) : describeSchedule(ruleOf(null)),
    };
}

/** A pending row as stored for an undo (stop, change, join): enough to put it back as it was. */
export interface StoredRow {
    id: string;
    cycleNumber: number;
    intervalDays: number;
    scheduledFor: DayString;
    cycles: number | null;
    createdAt: string;
}

const storedRow = (r: RevisionRow): StoredRow => ({
    id: r.id,
    cycleNumber: r.cycleNumber,
    intervalDays: r.intervalDays,
    scheduledFor: fromDbDay(r.scheduledFor),
    cycles: r.cycles,
    createdAt: r.createdAt.toISOString(),
});

/**
 * PUT /api/revisions/schedule (R8): the coming reviews replaced by a new plan from today; done reviews stay (their
 * total follows the new plan). 409 NOT_STARTED when the item has no reviews (start instead). `replaced` is what an
 * undo puts back.
 */
export async function changeItemSchedule(
    userId: string,
    target: RevisionTarget,
    schedule: unknown,
    now: Date = new Date()
): Promise<{ chain: ChainRevisionJson[]; replaced: { rows: StoredRow[]; schedule: ScheduleRule; cycles: number | null; added: string[] } }> {
    const replaced = await prisma.$transaction(async (tx) => {
        const ctx = await loadLearningContext(userId, now, tx);
        await ownedItemOr404(tx, userId, target);
        const rule = parseSchedule(schedule, ctx.today);
        await lockItem(tx, target);
        const where = targetWhere(target);
        const rows = await tx.revision.findMany({ where, orderBy: { cycleNumber: 'asc' } });
        if (!rows.length) throw new LearningHttpError(409, 'NOT_STARTED', 'It isn’t on revision yet: start revising instead.');
        const before = await itemRule(tx, 'topicId' in target ? { topicId: target.topicId, captureId: null } : { topicId: null, captureId: target.captureId });
        const plan = replaceSchedule(rows.map(toEngineRevision), rule, ctx.today);
        const old = rows.filter((r) => plan.removeIds.includes(r.id));
        await tx.revision.deleteMany({ where: { id: { in: plan.removeIds }, status: 'pending' } });
        await tx.revision.updateMany({ where, data: { cycles: plan.cycles } });
        const added: string[] = [];
        for (const p of plan.add) {
            const row = await tx.revision.create({
                data: {
                    userId,
                    topicId: 'topicId' in target ? target.topicId : null,
                    captureId: 'captureId' in target ? target.captureId : null,
                    cycleNumber: p.cycleNumber,
                    intervalDays: p.intervalDays,
                    scheduledFor: toDbDay(p.scheduledFor),
                    status: 'pending',
                    cycles: p.cycles,
                },
                select: { id: true },
            });
            added.push(row.id);
        }
        await writeItemRule(tx, target, rule);
        // rows[0] exists (checked above); its total may be null (repeating), which must stay null (§11, B7).
        return { rows: old.map(storedRow), schedule: before, cycles: rows[0]!.cycles, added };
    });
    return { chain: await loadChain(target), replaced };
}

/** Undo of a change: the new plan's rows go (while none is done), the old rows and rule come back. */
export async function undoScheduleChange(
    userId: string,
    target: RevisionTarget,
    replaced: { rows: StoredRow[]; schedule: ScheduleRule; cycles: number | null; added: string[] }
): Promise<{ chain: ChainRevisionJson[] }> {
    await prisma.$transaction(async (tx) => {
        await ownedItemOr404(tx, userId, target);
        await lockItem(tx, target);
        const added = await tx.revision.findMany({ where: { id: { in: replaced.added } }, select: { status: true } });
        if (added.some((r) => r.status !== 'pending')) throw new LearningHttpError(409, 'CANNOT_UNDO', 'A review of the new schedule is done already: change the schedule instead.');
        await tx.revision.deleteMany({ where: { id: { in: replaced.added } } });
        await tx.revision.updateMany({ where: targetWhere(target), data: { cycles: replaced.cycles } });
        await putBack(tx, userId, target, replaced.rows);
        await writeItemRule(tx, target, replaced.schedule);
    });
    return { chain: await loadChain(target) };
}

/** POST /api/revisions/stop (R8): the coming reviews go, done ones stay as history. 409 NOTHING_COMING. */
export async function stopItemRevisions(userId: string, target: RevisionTarget, db?: TxClient): Promise<{ removed: number; kept: number; rows: StoredRow[] }> {
    const run = async (tx: TxClient) => {
        await ownedItemOr404(tx, userId, target);
        await lockItem(tx, target);
        const where = targetWhere(target);
        const pending = await tx.revision.findMany({ where: { ...where, status: 'pending' }, orderBy: { cycleNumber: 'asc' } });
        if (!pending.length) throw new LearningHttpError(409, 'NOTHING_COMING', 'No reviews are coming for it: nothing to stop.');
        await tx.revision.deleteMany({ where: { id: { in: pending.map((r) => r.id) }, status: 'pending' } });
        const kept = await tx.revision.count({ where: { ...where, status: 'done' } });
        return { removed: pending.length, kept, rows: pending.map(storedRow) };
    };
    return db ? run(db) : prisma.$transaction(run);
}

/** Pending rows put back where their cycle number is still free (a repeating chain gets at most one). */
async function putBack(tx: TxClient, userId: string, target: RevisionTarget, rows: readonly StoredRow[]): Promise<number> {
    const where = targetWhere(target);
    const present = await tx.revision.findMany({ where, select: { cycleNumber: true, status: true } });
    const taken = new Set(present.map((r) => r.cycleNumber));
    let back = rows.filter((r) => !taken.has(r.cycleNumber) && isValidDay(r.scheduledFor));
    if (back.some((r) => r.cycles === null)) {
        if (present.some((r) => r.status === 'pending')) back = [];
        back = back.slice(0, 1);
    }
    if (!back.length) return 0;
    await tx.revision.createMany({
        data: back.map((r) => ({
            id: r.id,
            userId,
            topicId: 'topicId' in target ? target.topicId : null,
            captureId: 'captureId' in target ? target.captureId : null,
            cycleNumber: r.cycleNumber,
            intervalDays: r.intervalDays,
            scheduledFor: toDbDay(r.scheduledFor),
            cycles: r.cycles,
            ...(r.createdAt ? { createdAt: new Date(r.createdAt) } : {}),
        })),
        skipDuplicates: true,
    });
    const total = back[0]!.cycles;
    await tx.revision.updateMany({ where, data: { cycles: total } });
    return back.length;
}

/** Parses stored rows (an undo record or a request body) leniently: a row that can't be read is dropped. */
export function parseStoredRows(value: unknown): StoredRow[] {
    if (!Array.isArray(value)) return [];
    const out: StoredRow[] = [];
    for (const r of value) {
        if (!r || typeof r !== 'object') continue;
        const x = r as Record<string, unknown>;
        if (typeof x['id'] !== 'string' || typeof x['cycleNumber'] !== 'number' || !isValidDay(x['scheduledFor'])) continue;
        out.push({
            id: x['id'],
            cycleNumber: x['cycleNumber'],
            intervalDays: typeof x['intervalDays'] === 'number' ? x['intervalDays'] : 1,
            scheduledFor: x['scheduledFor'] as DayString,
            cycles: x['cycles'] === null ? null : typeof x['cycles'] === 'number' ? x['cycles'] : 4,
            createdAt: typeof x['createdAt'] === 'string' ? x['createdAt'] : '',
        });
    }
    return out;
}

/** POST /api/revisions/restore: the Undo of a stop or a join. 409 CANNOT_UNDO when it was put on revision again since. */
export async function restoreItemRevisions(userId: string, target: RevisionTarget, rows: unknown): Promise<{ chain: ChainRevisionJson[] }> {
    const parsed = parseStoredRows(rows);
    await prisma.$transaction(async (tx) => {
        await ownedItemOr404(tx, userId, target);
        await lockItem(tx, target);
        const n = await putBack(tx, userId, target, parsed);
        if (parsed.length && !n) throw new LearningHttpError(409, 'CANNOT_UNDO', 'Can’t undo: it was put on revision again since.');
    });
    return { chain: await loadChain(target) };
}

// ─── #5 Complete ───────────────────────────────────────────────────────

export interface CompleteResultJson {
    item: ReturnType<typeof serializeRevisionItem>;
    chain: ChainRevisionJson[];
    streak: StreakJson;
    mastered: boolean;
}

export async function completeRevisionForUser(userId: string, revisionId: string, now: Date = new Date()): Promise<CompleteResultJson> {
    // Settle yesterday first, or a rest day not bridged yet would reset the streak to 1 here.
    await ensureLearningRollover(userId, now);

    const { streak, mastered } = await prisma.$transaction(async (tx) => {
        const ctx = await lockLearningContext(tx, userId, now);
        const { target, chain } = await lockChain(tx, userId, revisionId);
        const rule = await itemRule(tx, target);
        const result = completeRevision(chain.map(toEngineRevision), revisionId, now, ctx.tz, rule);
        // R6: a repeating schedule's next review, made now; its id rides in the undo so Unmark takes it back.
        let undo = result.undo;
        if (result.spawn) {
            const p = result.spawn;
            const made = await tx.revision.create({
                data: { userId, topicId: target.topicId, captureId: target.captureId, cycleNumber: p.cycleNumber, intervalDays: p.intervalDays, scheduledFor: toDbDay(p.scheduledFor), status: 'pending', cycles: null },
                select: { id: true },
            });
            undo = { ...undo, spawned: made.id };
        }
        await applyPatches(tx, result.patches, new Map([[target.id, { undo: undoJson(undo) }]]));

        const day = result.completedDay;
        const subjectId = await subjectIdOf(tx, target);
        const pendingDueGlobal = await countPendingDue(tx, userId, day);
        let subject: SubjectStreakInput | undefined;
        let historyExisted = false;
        if (subjectId) {
            const state = await loadSubjectState(tx, userId, subjectId, day);
            historyExisted = state.historyExists;
            subject = { subjectId, streak: state.streak, history: state.history, pendingDue: await countPendingDue(tx, userId, day, subjectId) };
        }

        const effects = streakEffectsOfCompletion({ today: day, global: globalStreakOf(ctx.user), pendingDueGlobal, ...(subject ? { subject } : {}) });
        await writeGlobal(tx, ctx, effects.global);
        if (subject && effects.subject) {
            await writeSubjectStreak(tx, userId, subject.subjectId, subject.streak, effects.subject.streak);
            await writeHistory(tx, userId, subject.subjectId, day, historyExisted, effects.subject.history);
            await tx.subject.update({ where: { id: subject.subjectId }, data: { lastActiveAt: now }, select: { id: true } });
        }
        return { streak: streakJson(effects.global), mastered: result.mastered };
    });

    poke('buddy'); // 11-22: the buddy's day reacts to what they do (a pulse may fall due)
    return { ...(await loadItemAndChain(revisionId)), streak, mastered };
}

// ─── #6 Uncomplete ─────────────────────────────────────────────────────

export interface UncompleteResultJson {
    item: ReturnType<typeof serializeRevisionItem>;
    chain: ChainRevisionJson[];
    streak: StreakJson;
}

export async function uncompleteRevisionForUser(userId: string, revisionId: string, now: Date = new Date()): Promise<UncompleteResultJson> {
    await ensureLearningRollover(userId, now);

    const streak = await prisma.$transaction(async (tx) => {
        const ctx = await lockLearningContext(tx, userId, now);
        const { target, chain } = await lockChain(tx, userId, revisionId);
        const stored = parseUndo(target.undo);
        const result = uncompleteRevision(chain.map(toEngineRevision), revisionId, stored, ctx.tz);
        await applyPatches(tx, result.patches, new Map([[target.id, { undo: Prisma.DbNull }]]));
        // R6: the next review that completion made goes again (a done one already blocked the undo: LATER_CYCLE_DONE).
        if (stored?.spawned) await tx.revision.deleteMany({ where: { id: stored.spawned, status: 'pending' } });

        const today = ctx.today;
        const subjectId = await subjectIdOf(tx, target);
        const pendingDueGlobal = await countPendingDue(tx, userId, today);
        const completedTodayGlobal = await countCompletedOn(tx, userId, today, ctx.tz);
        let subject: (SubjectStreakInput & { completedToday: number }) | undefined;
        let historyExisted = false;
        if (subjectId) {
            const state = await loadSubjectState(tx, userId, subjectId, today);
            historyExisted = state.historyExists;
            subject = {
                subjectId,
                streak: state.streak,
                history: state.history,
                pendingDue: await countPendingDue(tx, userId, today, subjectId),
                completedToday: await countCompletedOn(tx, userId, today, ctx.tz, subjectId),
            };
        }

        const effects = streakEffectsOfUncompletion({
            today,
            completedDay: result.completedDay,
            global: globalStreakOf(ctx.user),
            pendingDueGlobal,
            completedTodayGlobal,
            ...(subject ? { subject } : {}),
        });
        await writeGlobal(tx, ctx, effects.global);
        if (subject && effects.subject && result.completedDay === today) {
            await writeSubjectStreak(tx, userId, subject.subjectId, subject.streak, effects.subject.streak);
            await writeHistory(tx, userId, subject.subjectId, today, historyExisted, effects.subject.history);
        }
        return streakJson(effects.global);
    });

    return { ...(await loadItemAndChain(revisionId)), streak };
}

// ─── #7 Reschedule ─────────────────────────────────────────────────────

export async function rescheduleRevisionForUser(
    userId: string,
    revisionId: string,
    day: DayString,
    now: Date = new Date()
): Promise<{ item: ReturnType<typeof serializeRevisionItem>; chain: ChainRevisionJson[] }> {
    await prisma.$transaction(async (tx) => {
        const ctx = await lockLearningContext(tx, userId, now);
        if (day < ctx.today) throw badRequest('The new day must be today or later', 'INVALID_DAY');
        const { chain } = await lockChain(tx, userId, revisionId);
        const result = rescheduleRevision(chain.map(toEngineRevision), revisionId, day);
        await applyPatches(tx, result.patches);
    });
    return loadItemAndChain(revisionId);
}
