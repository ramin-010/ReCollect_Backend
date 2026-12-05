// GET /api/today, ensure-today and the revision endpoints (#1, #2, #4–7). Thin: validate, call
// the learningDb service, wrap in { success, data }. Settings (#3) live in loop.controller.ts.
import { z } from 'zod';
import { isTokenRequest, requireUser } from '../../middlwares/auth';
import { getToday } from '../../services/learningDb/today.service';
import { ensureTodayForUser } from '../../services/learningDb/rollover.service';
import {
    captureRevision,
    changeItemSchedule,
    completeRevisionForUser,
    rescheduleRevisionForUser,
    restoreItemRevisions,
    startItemRevisions,
    stopItemRevisions,
    uncompleteRevisionForUser,
    type RevisionTarget,
} from '../../services/learningDb/revisions.service';
import { handler, ok, param, parse, zDay, zId } from './common';

/** #1 (zero writes). Agents (access tokens) never get the pocket notes: they are private. */
export const today = handler(async (req, res) => {
    const data = await getToday(requireUser(req).id);
    if (isTokenRequest(req)) {
        const { quickNotes: _private, ...forAgents } = data;
        return ok(res, forAgents);
    }
    ok(res, data);
});

/** #2: the rollover if the day changed, and the app is marked seen today (lastSeenDay, LOOP_V2_SPEC §1). */
export const ensureToday = handler(async (req, res) => {
    const { rolledOver, days } = await ensureTodayForUser(requireUser(req).id);
    ok(res, { rolledOver, days });
});

// REVISION_SCHEDULE_PLAN §4.3: `schedule` is checked by the engine (parseSchedule: 400 BAD_SCHEDULE with a sentence).
const scheduleField = z.unknown().optional();
const startSchema = z.union([
    z.object({ topicId: zId, schedule: scheduleField, pages: z.enum(['keep', 'join']).optional(), resume: z.boolean().optional() }).strict(),
    z.object({ captureId: zId, schedule: scheduleField, resume: z.boolean().optional() }).strict(),
]);
const targetOf = (body: { topicId: string } | { captureId: string }): RevisionTarget =>
    'topicId' in body ? { topicId: body.topicId } : { captureId: body.captureId };

/** #4 */
export const start = handler(async (req, res) => {
    const body = parse(startSchema, req.body);
    ok(
        res,
        await startItemRevisions(requireUser(req).id, targetOf(body), new Date(), {
            schedule: body.schedule,
            ...('pages' in body && body.pages ? { pages: body.pages } : {}),
            ...(body.resume ? { resume: true } : {}),
        }),
        201
    );
});

const changeSchema = z.union([z.object({ topicId: zId, schedule: z.unknown() }).strict(), z.object({ captureId: zId, schedule: z.unknown() }).strict()]);

/** PUT /api/revisions/schedule (R8): the coming reviews replaced by a new plan. */
export const changeSchedule = handler(async (req, res) => {
    const body = parse(changeSchema, req.body);
    ok(res, await changeItemSchedule(requireUser(req).id, targetOf(body), body.schedule));
});

const targetSchema = z.union([z.object({ topicId: zId }).strict(), z.object({ captureId: zId }).strict()]);

/** POST /api/revisions/stop (R8): the coming reviews go; done ones stay. */
export const stop = handler(async (req, res) => {
    ok(res, await stopItemRevisions(requireUser(req).id, targetOf(parse(targetSchema, req.body))));
});

const restoreSchema = z.union([
    z.object({ topicId: zId, rows: z.array(z.unknown()).max(64) }).strict(),
    z.object({ captureId: zId, rows: z.array(z.unknown()).max(64) }).strict(),
]);

/** POST /api/revisions/restore: the app's Undo after a stop or a join (the rows the stop answered). */
export const restore = handler(async (req, res) => {
    const body = parse(restoreSchema, req.body);
    ok(res, await restoreItemRevisions(requireUser(req).id, targetOf(body), body.rows));
});

/** GET /api/captures/:id/revision (§11, N2): a note's coming review and its schedule. */
export const noteRevision = handler(async (req, res) => {
    ok(res, await captureRevision(requireUser(req).id, param(req, 'id')));
});

/** #5 */
export const complete = handler(async (req, res) => {
    ok(res, await completeRevisionForUser(requireUser(req).id, param(req, 'id')));
});

/** #6 */
export const uncomplete = handler(async (req, res) => {
    ok(res, await uncompleteRevisionForUser(requireUser(req).id, param(req, 'id')));
});

const rescheduleSchema = z.object({ day: zDay });

/** #7 */
export const reschedule = handler(async (req, res) => {
    const { day } = parse(rescheduleSchema, req.body);
    ok(res, await rescheduleRevisionForUser(requireUser(req).id, param(req, 'id'), day));
});
