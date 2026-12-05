// Learning settings (LEARNING_SPEC §2 #3 + LOOP_V2_SPEC §1): GET / PATCH /api/learning/settings.
// lastNudgeDay and lastSeenDay are system state (the nudge cron and ensure-today write them): they
// are returned but never set through PATCH.
import { Prisma, type NewFolders, type RoutineMode } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { poke } from '../scheduler/scheduler';
import { isValidTimeZone, minutesToTime, parseDefault, resolveTimeZone, storedRule, timeToMinutes, today as todayIn, type DayString } from '../learning';
import { LearningError } from '../learning/errors';
import { serializeLearningSettings, type LearningSettingsJson } from '../../db/serializers/learning';
import { lockLearningContext, toDbDay } from './common';
import { ensureTodaySlots } from './rollover.service';

const settingsSelect = {
    timezone: true,
    routineMode: true,
    dailyBudgetMin: true,
    routineEnabled: true,
    busyUntil: true,
    nudgeEmailEnabled: true,
    nudgeTime: true,
    lastNudgeDay: true,
    lastSeenDay: true,
    agentProfile: true,
    progressIncludesWork: true,
    progressIncludesBuilding: true,
    newFolders: true,
    pocketForAgents: true,
    revisionSchedule: true,
} as const;

export async function getLearningSettings(userId: string): Promise<LearningSettingsJson> {
    const row = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: settingsSelect });
    return serializeLearningSettings(row);
}

export interface LearningSettingsInput {
    timezone?: string | undefined;
    routineMode?: RoutineMode | undefined;
    dailyBudgetMin?: number | undefined;
    routineEnabled?: boolean | undefined;
    /** null = busy mode off. */
    busyUntil?: DayString | null | undefined;
    nudgeEmailEnabled?: boolean | undefined;
    /** 'H:mm' or 'HH:mm'; stored as 'HH:mm'. */
    nudgeTime?: string | undefined;
    /** "About me, for my agents"; null or empty clears it. */
    agentProfile?: string | null | undefined;
    /** PERSONAL_OFFICE_PLAN: work counts as progress too (the app only: agents may not change it). */
    progressIncludesWork?: boolean | undefined;
    progressIncludesBuilding?: boolean | undefined;
    /** EASY_SETUP_PLAN: what a folder the server has never seen is (the app only). */
    newFolders?: NewFolders | undefined;
    /** TOOL_ACCESS_PLAN §4.7: chats may read and change their pocket notes (the app only: agents may not change it). */
    pocketForAgents?: boolean | undefined;
    /** REVISION_SCHEDULE_PLAN R9: the default schedule (spaced or repeating); null = 1, 3, 7, 21. */
    revisionSchedule?: unknown;
}

/**
 * PATCH: any subset. Switching the routine ON creates today's slots right away (the rollover may
 * already have run today with it off); the next rollovers never backfill the days it was off.
 */
export async function updateLearningSettings(userId: string, input: LearningSettingsInput, now: Date = new Date()): Promise<LearningSettingsJson> {
    if (input.timezone !== undefined && !isValidTimeZone(input.timezone)) {
        throw new LearningError('INVALID_TIMEZONE', `Unknown IANA time zone ${JSON.stringify(input.timezone)}`);
    }
    const row = await prisma.$transaction(async (tx) => {
        const before = await lockLearningContext(tx, userId, now);
        const rule = input.revisionSchedule === undefined || input.revisionSchedule === null ? null : storedRule(parseDefault(input.revisionSchedule, before.today));
        const updated = await tx.user.update({
            where: { id: userId },
            data: {
                ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
                ...(input.routineMode !== undefined ? { routineMode: input.routineMode } : {}),
                ...(input.dailyBudgetMin !== undefined ? { dailyBudgetMin: input.dailyBudgetMin } : {}),
                ...(input.routineEnabled !== undefined ? { routineEnabled: input.routineEnabled } : {}),
                ...(input.busyUntil !== undefined ? { busyUntil: input.busyUntil === null ? null : toDbDay(input.busyUntil) } : {}),
                ...(input.nudgeEmailEnabled !== undefined ? { nudgeEmailEnabled: input.nudgeEmailEnabled } : {}),
                ...(input.nudgeTime !== undefined ? { nudgeTime: minutesToTime(timeToMinutes(input.nudgeTime)) } : {}),
                ...(input.agentProfile !== undefined ? { agentProfile: input.agentProfile?.trim() ? input.agentProfile.trim().slice(0, 600) : null } : {}),
                ...(input.progressIncludesWork !== undefined ? { progressIncludesWork: input.progressIncludesWork } : {}),
                ...(input.progressIncludesBuilding !== undefined ? { progressIncludesBuilding: input.progressIncludesBuilding } : {}),
                ...(input.newFolders !== undefined ? { newFolders: input.newFolders } : {}),
                ...(input.pocketForAgents !== undefined ? { pocketForAgents: input.pocketForAgents } : {}),
                ...(input.revisionSchedule !== undefined ? { revisionSchedule: rule ? (rule as unknown as Prisma.InputJsonValue) : Prisma.DbNull } : {}),
            },
            select: settingsSelect,
        });
        if (updated.routineEnabled && !before.user.routineEnabled) {
            // Today in the (possibly new) zone.
            await ensureTodaySlots(tx, userId, todayIn(resolveTimeZone(updated.timezone), now), updated.routineMode);
        }
        return updated;
    });
    // The quiet scheduler's per-user times (hosting P1-11): local midnight, the nudge, the buddy's hours.
    if (input.timezone !== undefined) poke('rollover', 'nudge', 'buddy');
    else if (input.nudgeTime !== undefined || input.nudgeEmailEnabled !== undefined) poke('nudge');
    // What counts as progress changed: the buddy's day hears it.
    if (input.progressIncludesWork !== undefined || input.progressIncludesBuilding !== undefined) poke('buddy');
    return serializeLearningSettings(row);
}
