// DOC_FOLDERS_PLAN §4.1 (12-18): folders in the docs list (cookie only: agents get their own routes in stage 3).
// DB access and the rules: src/services/docs/docFolders.service.ts. Errors answer { message, code }.
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { requireUser } from '../middlwares/auth';
import { LearningHttpError } from '../services/learning/http';
import { createFolder, deleteFolder, listFolders, renameFolder } from '../services/docs/docFolders.service';

/** At most this many docs filed by one request. */
const MAX_DOC_IDS = 500;

const handle =
    (fn: (req: Request, res: Response) => Promise<void>): RequestHandler =>
    (req: Request, res: Response, next: NextFunction) =>
        fn(req, res).catch(next);

function folderParam(req: Request): string {
    const value = req.params['id'];
    if (typeof value !== 'string' || !value) throw new LearningHttpError(404, 'NOT_FOUND', 'Folder not found');
    return value;
}

/** docIds: a list of doc ids (left out: none). */
function readDocIds(value: unknown): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new LearningHttpError(400, 'INVALID_INPUT', 'docIds is a list of doc ids');
    if (value.length > MAX_DOC_IDS) throw new LearningHttpError(400, 'INVALID_INPUT', `At most ${MAX_DOC_IDS} docs at once`);
    return [...new Set(value as string[])];
}

/** GET /api/doc-folders → [{ _id, name, docs, createdAt, updatedAt }], A to Z. */
export const getFolders = handle(async (req, res) => {
    res.status(200).json({ success: true, data: await listFolders(requireUser(req).id) });
});

/** POST /api/doc-folders { name, docIds?, id? } → the folder (201). */
export const postFolder = handle(async (req, res) => {
    const user = requireUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body['id'] !== undefined && body['id'] !== null && typeof body['id'] !== 'string') throw new LearningHttpError(400, 'INVALID_INPUT', 'id is a folder id');
    const id = typeof body['id'] === 'string' ? body['id'] : undefined;
    const folder = await createFolder(user.id, { name: body['name'], docIds: readDocIds(body['docIds']), id });
    res.status(201).json({ success: true, data: folder });
});

/** PATCH /api/doc-folders/:id { name } → the folder. */
export const patchFolder = handle(async (req, res) => {
    const user = requireUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    res.status(200).json({ success: true, data: await renameFolder(user.id, folderParam(req), body['name']) });
});

/** DELETE /api/doc-folders/:id → { _id, name, docIds } (what Undo sends back to POST). */
export const removeFolder = handle(async (req, res) => {
    res.status(200).json({ success: true, data: await deleteFolder(requireUser(req).id, folderParam(req)) });
});
