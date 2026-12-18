// Recall mode and the AI spend meter (HOME_DOCS_AGENT_PLAN §4). Thin: validate, call the service,
// answer { success: true, data }. Errors are { success: false, code, message } (AiHttpError).
import type { RequestHandler } from 'express';
import { z } from 'zod';
import { requireUser } from '../middlwares/auth';
import { handler, ok } from './learning/common';
import { aiBadRequest, aiNotConfigured } from '../services/claude/errors';
import { isAiConfigured } from '../services/claude/client';
import { prisma } from '../db/prisma';
import { aiUsageFor, setMonthlyCap } from '../services/claude/usage.service';
import { aiMaxCapUsd } from '../config/aiAccess';
import { ownerEmail } from '../config/owner';
import { awakeSummary } from '../services/scheduler/awake';
import { answerRecall, finishRecall, startRecall } from '../services/recall/recall.service';
import { CHOICE_OPTIONS } from '../services/recall/output';

/** Parse with zod; the first issue becomes a 400 INVALID_INPUT (AiHttpError). Also used by ./aiNotes.controller.ts. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
    const result = schema.safeParse(value ?? {});
    if (result.success) return result.data;
    const issue = result.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    throw aiBadRequest(`${path}${issue?.message ?? 'Invalid input'}`);
}

function idParam(value: unknown): string {
    if (typeof value !== 'string' || !value || value.length > 128) throw aiBadRequest('Missing id');
    return value;
}

/** Every AI route: 503 AI_NOT_CONFIGURED while CLAUDE_API_KEY is missing. */
/** The server has a key, or (stage 10) the account has its own. */
export const requireAiConfigured: RequestHandler = (req, _res, next) => {
    if (isAiConfigured()) return next();
    const userId = req.user?.id;
    if (!userId) return next(aiNotConfigured());
    prisma.aiKey.count({ where: { userId, removedAt: null } }).then(
        (n) => next(n > 0 ? undefined : aiNotConfigured()),
        (err: unknown) => next(err)
    );
};

const zId = z.string().trim().min(1).max(128);

const startSchema = z.object({ revisionId: zId });

/** POST /api/recall/start { revisionId } → RecallSet */
export const start = handler(async (req, res) => {
    const { revisionId } = parse(startSchema, req.body);
    ok(res, await startRecall(requireUser(req).id, revisionId));
});

const answerSchema = z
    .object({
        questionId: z.string().trim().min(1).max(20),
        answer: z.string().max(4000).optional(),
        selfMark: z.enum(['knew', 'didnt']).optional(),
        // QUIZ_TESTS_PLAN §4.3: a multiple-choice question's chosen option (0 is a choice: compared with undefined).
        choice: z
            .number()
            .int()
            .min(0)
            .max(CHOICE_OPTIONS - 1)
            .optional(),
    })
    .refine((b) => (b.selfMark ? 1 : 0) + (b.answer?.trim() ? 1 : 0) + (b.choice !== undefined ? 1 : 0) === 1, { message: 'Send one of an answer, a selfMark or a choice' });

/** POST /api/recall/sets/:id/answer { questionId, answer? | selfMark? | choice? } → RecallAttempt */
export const answer = handler(async (req, res) => {
    const body = parse(answerSchema, req.body);
    ok(res, await answerRecall(requireUser(req).id, idParam(req.params.id), body));
});

/** POST /api/recall/sets/:id/finish → RecallOutcome */
export const finish = handler(async (req, res) => {
    ok(res, await finishRecall(requireUser(req).id, idParam(req.params.id)));
});

/** GET /api/ai/usage → AiUsage (this local month) */
export const usage = handler(async (req, res) => {
    const user = requireUser(req);
    const usage = await aiUsageFor(user.id);
    // The database's awake hours this month (hosting P1-15, quiet mode only), for the owner's eyes.
    const owner = ownerEmail();
    const awake = !owner || user.email.trim().toLowerCase() === owner ? awakeSummary() : null;
    ok(res, awake ? { ...usage, awake } : usage);
});

/** PATCH /api/ai/settings { capUsd } (0 to AI_MAX_CAP_USD, default 1000; hosting P1-5) → AiUsage */
export const settings = handler(async (req, res) => {
    const { capUsd } = parse(z.object({ capUsd: z.number().finite().min(0).max(aiMaxCapUsd()) }), req.body);
    ok(res, await setMonthlyCap(requireUser(req).id, capUsd));
});
