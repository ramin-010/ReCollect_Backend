// The record (SYNC_SPINE_SPEC 1.2): sessions, projects. Thin: validate, call the service.
// Tokens may only PUT a session by key (sessions:write) and read; the rest is the app's
// (src/services/apiTokens/tokenRoutes.ts refuses tokens everything else).
import { z } from 'zod';
import { isTokenRequest, requireUser } from '../../middlwares/auth';
import { agentActor } from '../../services/agent/agentEditLog';
import { zLearnedNote } from '../buddy.controller';
import { queueRelayedWords } from '../../services/buddy/capture.service';
import {
    LEARNED_PER_WRITE,
    MINUTES_MAX,
    PRACTICE_OUTCOMES,
    SESSION_KINDS,
    WEAK_SPOTS_PER_WRITE,
    createSession,
    deleteSession,
    folderRules,
    listProjects,
    listSessions,
    retireSessionByKey,
    sessionKeys,
    setChatKindByKey,
    setFolderByKey,
    updateProject,
    updateSession,
    upsertSessionByKey,
} from '../../services/learningDb/sessions.service';
import { CHAT_KINDS, FOLDER_TRACKING, PROJECT_KINDS, progressLens } from '../../services/learningDb/lens';
import { handler, ok, param, parse, zDay, zId } from './common';
import { badRequest } from '../../services/learning/http';

const zKind = z.enum(SESSION_KINDS);
/** The sanity bound of a free-text field at the door; the service cuts it to its real limit. */
const SOFT = 10_000;

const zWrite = z
    .object({
        kind: zKind.optional(),
        kindIfNew: zKind.optional(),
        // ECOSYSTEM_AUDIT_PLAN rule 1: the door checks shape, the room sets size. Free text has one sanity bound here
        // (SOFT) and the service trims it to its real limit; refusing here lost a hook's whole session over one long
        // commit subject (11-27..29). `minutes` is checked in the service (clamped for the hook, refused for the rest).
        title: z.string().max(SOFT).optional(),
        titleIfNew: z.string().max(SOFT).optional(),
        minutes: z.number().int().min(0).nullable().optional(),
        startedAt: z.iso.datetime({ offset: true }).optional(),
        endedAt: z.iso.datetime({ offset: true }).nullable().optional(),
        subjectId: zId.nullable().optional(),
        topicId: zId.nullable().optional(),
        project: z.string().max(SOFT).nullable().optional(),
        /** PERSONAL_OFFICE_PLAN: the PC's hint for a folder the server has never seen (the hook's rule). */
        projectKind: z.enum(PROJECT_KINDS).optional(),
        score: z.object({ done: z.number().int(), total: z.number().int() }).nullable().optional(),
        outcome: z.enum(PRACTICE_OUTCOMES).nullable().optional(),
        problem: z.string().max(SOFT).nullable().optional(),
        url: z.string().max(SOFT).nullable().optional(),
        nextStep: z.string().max(SOFT).nullable().optional(),
        details: z.object({ branch: z.string().max(SOFT).optional(), commits: z.array(z.string().max(SOFT)).max(100).optional() }).nullable().optional(),
        weakSpots: z.array(z.string().trim().min(1).max(SOFT)).max(WEAK_SPOTS_PER_WRITE).optional(),
        cleared: z.array(z.string().trim().min(1).max(SOFT)).max(50).optional(),
        topicStatus: z.enum(['planned', 'in_progress', 'done', 'skipped']).optional(),
        source: z.enum(['agent', 'hook']).optional(),
        /** What the chat learned about the user (the buddy, BUDDY_MEMORY_PLAN §3.1 B): at most 3 notes. */
        learned: z.array(zLearnedNote).max(LEARNED_PER_WRITE).optional(),
        /** Stage 8 (E3): what he said about himself since the last checkpoint, in his words (passed on: indirect). */
        said: z.array(z.string().trim().min(1).max(300)).max(3).optional(),
        /** EASY_SETUP_PLAN §7: what this chat is, and who said so (the agent, or the user's own words). */
        chatKind: z.enum(CHAT_KINDS).optional(),
        kindBy: z.enum(['agent', 'chat']).optional(),
        /** TIME_TRUTH_PLAN stage 3 (the hook): when the time happened, [[fromSec, toSec], ...]; the service cleans them. */
        spans: z.array(z.tuple([z.number().int(), z.number().int()])).max(400).optional(),
        /** The day on the PC's clock this row is for: the server picks that day's row. */
        localDay: zDay.optional(),
        /** The PC's zone (kept for later; not stored). */
        tz: z.string().max(60).optional(),
        /** The hook takes back a row it sent (it no longer exists on the PC). */
        retire: z.boolean().optional(),
    })
    .strict();

/** PUT /api/sessions/by-key/:key → { session, topic, weakSpots, topicEditId } */
export const putSessionByKeyHandler = handler(async (req, res) => {
    const { said, tz: _tz, retire, ...input } = parse(zWrite, req.body);
    const user = requireUser(req);
    if (retire) {
        if (input.source !== 'hook' || !isTokenRequest(req)) throw badRequest('retire is for the hook only');
        return ok(res, await retireSessionByKey(user.id, param(req, 'key'), input.localDay));
    }
    const out = await upsertSessionByKey({ userId: user.id, actor: isTokenRequest(req) ? agentActor(req) : null }, param(req, 'key'), input);
    // E3: his own words about himself, passed on for his buddy (a work folder's chat has no checkpoint).
    if (said?.length) await queueRelayedWords(user.id, param(req, 'key'), said);
    ok(res, out);
});

const zCreate = zWrite.omit({ kindIfNew: true, titleIfNew: true, source: true, weakSpots: true, cleared: true, topicStatus: true, learned: true, projectKind: true, chatKind: true, kindBy: true, spans: true, localDay: true, tz: true, retire: true }).extend({ title: z.string().min(1).max(SOFT), day: zDay.optional() });

/** POST /api/sessions (the app: a manual entry) → the session */
export const createSessionHandler = handler(async (req, res) => {
    const input = parse(zCreate, req.body);
    ok(res, await createSession(requireUser(req).id, input), 201);
});

const zList = z.object({
    days: z.coerce.number().int().min(1).max(90).optional(),
    kind: zKind.optional(),
    project: z.string().max(200).optional(),
    subject: zId.optional(),
});

/** GET /api/sessions?days=&kind=&project=&subject= → { sessions, days } */
export const listSessionsHandler = handler(async (req, res) => {
    const q = parse(zList, req.query);
    const userId = requireUser(req).id;
    // Every session (the record to fix), with what counts as progress so Home's line counts only that (PERSONAL_OFFICE_PLAN).
    const lens = await progressLens(userId);
    const list = await listSessions(userId, { days: q.days, kind: q.kind, project: q.project, subjectId: q.subject, progress: lens });
    ok(res, { ...list, progressLens: lens });
});

const zPatch = z
    .object({
        title: z.string().max(SOFT).optional(),
        minutes: z.number().int().min(0).max(MINUTES_MAX).nullable().optional(),
        kind: zKind.optional(),
        day: zDay.optional(),
        nextStep: z.string().max(SOFT).nullable().optional(),
        /** EASY_SETUP_PLAN §7: Personal, Study or Work, from the session row. */
        chatKind: z.enum(CHAT_KINDS).optional(),
    })
    .strict();

/** PATCH /api/sessions/:id (the app) → the session */
export const updateSessionHandler = handler(async (req, res) => {
    const patch = parse(zPatch, req.body);
    ok(res, await updateSession(requireUser(req).id, param(req, 'id'), patch));
});

const zChatKind = z.object({ kind: z.enum(CHAT_KINDS), by: z.enum(['agent', 'user']) }).strict();

/**
 * PATCH /api/sessions/by-key/:key/kind {kind, by} (set_chat) → { session, changed }: what a chat is, said by the agent
 * or by the user themselves ("user": their words, /study). 404 NO_SESSION when no session has the key yet.
 */
export const setChatKindHandler = handler(async (req, res) => {
    const { kind, by } = parse(zChatKind, req.body);
    ok(res, await setChatKindByKey(requireUser(req).id, param(req, 'key'), kind, by === 'user' ? 'chat' : 'agent'));
});

/** DELETE /api/sessions/:id (the app) → { deleted: true } */
export const deleteSessionHandler = handler(async (req, res) => {
    ok(res, await deleteSession(requireUser(req).id, param(req, 'id')));
});

/** GET /api/projects → [project] */
export const listProjectsHandler = handler(async (req, res) => {
    ok(res, await listProjects(requireUser(req).id));
});

const zProjectPatch = z
    .object({
        name: z.string().max(SOFT).optional(),
        goalId: zId.nullable().optional(),
        isArchived: z.boolean().optional(),
        nextStep: z.string().max(SOFT).nullable().optional(),
        /** PERSONAL_OFFICE_PLAN: personal, study or work; its past sessions move with it. */
        kind: z.enum(PROJECT_KINDS).optional(),
        /** EASY_SETUP_PLAN: what is logged there (null: its kind's default). */
        tracking: z.enum(FOLDER_TRACKING).nullable().optional(),
    })
    .strict();

/** PATCH /api/projects/:id (the app; an agent's update_project on their word) → the project */
export const updateProjectHandler = handler(async (req, res) => {
    const patch = parse(zProjectPatch, req.body);
    ok(res, await updateProject(requireUser(req).id, param(req, 'id'), patch, isTokenRequest(req) ? 'chat' : 'app'));
});

/** GET /api/projects/rules → { newFolders, folders: [{ key, name, kind, tracking, decided }] } (the hooks) */
export const folderRulesHandler = handler(async (req, res) => {
    ok(res, await folderRules(requireUser(req).id));
});

const zFolderPut = z
    .object({
        kind: z.enum(PROJECT_KINDS).optional(),
        tracking: z.enum(FOLDER_TRACKING).nullable().optional(),
        /** The folder's own spelling, for a folder the server has never seen. */
        name: z.string().trim().min(1).max(120).optional(),
    })
    .strict();

/** PUT /api/projects/by-key/:key {kind?, tracking?, name?} (set_folder; the app) → the project, made when new */
export const putFolderByKeyHandler = handler(async (req, res) => {
    const input = parse(zFolderPut, req.body);
    ok(res, await setFolderByKey(requireUser(req).id, param(req, 'key'), input, isTokenRequest(req) ? 'chat' : 'app'));
});

const zKeys = z.object({ prefix: z.string().regex(/^[A-Za-z0-9_.:-]{4,80}$/, 'a key prefix of 4 to 80 letters, digits, _ . : or -') });

/** GET /api/sessions/keys?prefix= → the user's rows whose key starts so: { key, day, source, spans } (spans: whether it has them) */
export const sessionKeysHandler = handler(async (req, res) => {
    const q = parse(zKeys, req.query);
    ok(res, await sessionKeys(requireUser(req).id, q.prefix));
});
