// QUIZ_TESTS_PLAN Q11 (stage 3): the latest finished test of each lesson is its state (an older pass does not outlive a
// newer fail). Keyed on the doc, never on RecallSet.topicId: a test recorded before the doc was filed has no topic.
// Kept apart from the other readers (only the database client), so the path's reader can use it.
import type { RecallSource } from '@prisma/client';
import { prisma, type DbClient } from '../../db/prisma';

export interface LatestTest {
    id: string;
    scorePct: number;
    passed: boolean;
    at: string;
    source: RecallSource;
    agentName: string | null;
}

/** Newest first, ties by creation then id, so two sittings a moment apart still have one latest. */
export const NEWEST_FIRST = [{ finishedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }] as const;

/** The latest finished test of each of these docs (a doc with none is absent from the map). One query. */
export async function latestTestsByDoc(userId: string, docIds: readonly string[], db: DbClient = prisma): Promise<Map<string, LatestTest>> {
    const out = new Map<string, LatestTest>();
    const ids = [...new Set(docIds)];
    if (ids.length === 0) return out;
    const rows = await db.recallSet.findMany({
        where: { userId, kind: 'test', docId: { in: ids }, finishedAt: { not: null }, scorePct: { not: null } },
        orderBy: [...NEWEST_FIRST],
        select: { id: true, docId: true, scorePct: true, passed: true, finishedAt: true, source: true, agentName: true },
    });
    for (const r of rows) {
        if (!r.docId || out.has(r.docId)) continue;
        out.set(r.docId, { id: r.id, scorePct: r.scorePct!, passed: r.passed === true, at: r.finishedAt!.toISOString(), source: r.source, agentName: r.agentName });
    }
    return out;
}
