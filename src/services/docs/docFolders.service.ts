// DOC_FOLDERS_PLAN §4.1 (12-18): folders in the docs list. A folder is the owner's own named row that holds top-level
// docs and does nothing else (F1-F6): one level, private to him, nothing about learning; deleting it keeps its docs.
//   GET    /api/doc-folders                          his folders, A to Z, each with its live top-level docs counted
//   POST   /api/doc-folders { name, docIds?, id? }   makes one; docIds (his own top-level docs) go in it at once;
//                                                    id only for Undo (a restore: only docs still in no folder go back)
//   PATCH  /api/doc-folders/:id { name }             renames
//   DELETE /api/doc-folders/:id                      deletes it; its docs stay, at the top level → { _id, name, docIds }
// Every write takes the owner's tree lock (lockTrees, as moveDoc does), so a name check, a filing and a move never
// interleave. Filing writes Doc.folderId with raw SQL: a doc's updatedAt stays (where it sits is not the doc).
import { Prisma } from '@prisma/client';
import { prisma, type DbClient } from '../../db/prisma';
import { isUniqueViolation } from '../../db/errors';
import { LearningHttpError } from '../learning/http';
import { lockTrees } from './docTree.service';

export const FOLDER_NAME_MAX = 80;

export interface DocFolderJson {
    _id: string;
    name: string;
    /** Its live top-level docs. */
    docs: number;
    createdAt: Date;
    updatedAt: Date;
}

const folderNotFound = () => new LearningHttpError(404, 'NOT_FOUND', 'Folder not found');
const folderExists = (name: string) => new LearningHttpError(409, 'FOLDER_EXISTS', `You already have a folder named "${name}"`);

/** Trimmed, inner whitespace collapsed, 1-80 characters (400 otherwise). */
export function normalizeFolderName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!name) throw new LearningHttpError(400, 'INVALID_INPUT', 'A folder needs a name');
    if ([...name].length > FOLDER_NAME_MAX) throw new LearningHttpError(400, 'INVALID_INPUT', `A folder's name is at most ${FOLDER_NAME_MAX} characters`);
    return name;
}

/** The id an Undo may make a folder with again: letters and digits (cuids). */
export function isAcceptableFolderId(id: string): boolean {
    return /^[A-Za-z0-9]{1,64}$/.test(id);
}

/** A folder of this user; another user's folder is not found (404). */
export async function ownFolder(userId: string, folderId: string, db: DbClient = prisma): Promise<{ id: string; name: string }> {
    const row = await db.docFolder.findFirst({ where: { id: folderId, userId }, select: { id: true, name: true } });
    if (!row) throw folderNotFound();
    return row;
}

/** 409 when another folder of his has this name in any case (the same test as the unique index on lower(name)). */
async function assertNameFree(userId: string, name: string, db: DbClient, except: string | null = null): Promise<void> {
    const clash = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT f."id" FROM "DocFolder" f
        WHERE f."userId" = ${userId} AND lower(f."name") = lower(${name}) AND f."id" IS DISTINCT FROM ${except}
        LIMIT 1`);
    if (clash.length) throw folderExists(name);
}

const folderSelect = (userId: string) =>
    ({
        id: true,
        name: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { docs: { where: { userId, parentId: null, trashedAt: null } } } },
    }) satisfies Prisma.DocFolderSelect;

type FolderRow = Prisma.DocFolderGetPayload<{ select: ReturnType<typeof folderSelect> }>;

const toJson = (r: FolderRow): DocFolderJson => ({ _id: r.id, name: r.name, docs: r._count.docs, createdAt: r.createdAt, updatedAt: r.updatedAt });

/** A to Z, as a person reads names (case and accents aside, numbers in order). */
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true });

/** GET /api/doc-folders: his folders, A to Z. */
export async function listFolders(userId: string, db: DbClient = prisma): Promise<DocFolderJson[]> {
    const rows = await db.docFolder.findMany({ where: { userId }, select: folderSelect(userId) });
    return rows.map(toJson).sort(byName);
}

async function folderJson(userId: string, folderId: string): Promise<DocFolderJson> {
    const row = await prisma.docFolder.findFirst({ where: { id: folderId, userId }, select: folderSelect(userId) });
    if (!row) throw folderNotFound();
    return toJson(row);
}

/**
 * Files docs of the owner in a folder: only his own top-level docs (live or in the trash, so a restore from the trash
 * lands in the folder); any other id is skipped. A doc in another folder moves to this one, except on a restore
 * (`onlyLoose`), which puts back only docs that are still in no folder. Returns how many it filed.
 */
async function fileDocs(userId: string, folderId: string, docIds: readonly string[], db: DbClient, onlyLoose: boolean): Promise<number> {
    if (!docIds.length) return 0;
    return db.$executeRaw`
        UPDATE "Doc" SET "folderId" = ${folderId}
        WHERE "id" = ANY(${[...docIds]}::text[]) AND "userId" = ${userId} AND "parentId" IS NULL
          AND (${!onlyLoose}::boolean OR "folderId" IS NULL)`;
}

export interface CreateFolderInput {
    name: unknown;
    /** His own top-level docs to put in it at once. */
    docIds?: readonly string[] | undefined;
    /** Undo of a delete only: the folder is made again with its id. */
    id?: string | undefined;
}

/** POST /api/doc-folders. 409 FOLDER_EXISTS on a name he has (any case) or an id that exists. */
export async function createFolder(userId: string, input: CreateFolderInput): Promise<DocFolderJson> {
    const name = normalizeFolderName(input.name);
    const restoreId = input.id;
    if (restoreId !== undefined && !isAcceptableFolderId(restoreId)) throw new LearningHttpError(400, 'INVALID_INPUT', 'id is a folder id (letters and digits)');
    let id: string;
    try {
        id = await prisma.$transaction(async (tx) => {
            await lockTrees(tx, userId);
            // A taken id says nothing about whose it is.
            if (restoreId && (await tx.docFolder.findUnique({ where: { id: restoreId }, select: { id: true } }))) throw new LearningHttpError(409, 'FOLDER_EXISTS', 'That folder exists already');
            await assertNameFree(userId, name, tx);
            const row = await tx.docFolder.create({ data: { userId, name, ...(restoreId ? { id: restoreId } : {}) }, select: { id: true } });
            await fileDocs(userId, row.id, input.docIds ?? [], tx, !!restoreId);
            return row.id;
        });
    } catch (err) {
        if (isUniqueViolation(err)) throw folderExists(name);
        throw err;
    }
    return folderJson(userId, id);
}

/** PATCH /api/doc-folders/:id { name }. Its own name in another case is allowed. */
export async function renameFolder(userId: string, folderId: string, rawName: unknown): Promise<DocFolderJson> {
    const name = normalizeFolderName(rawName);
    try {
        await prisma.$transaction(async (tx) => {
            await lockTrees(tx, userId);
            const folder = await ownFolder(userId, folderId, tx);
            await assertNameFree(userId, name, tx, folder.id);
            if (folder.name !== name) await tx.docFolder.update({ where: { id: folder.id }, data: { name }, select: { id: true } });
        });
    } catch (err) {
        if (isUniqueViolation(err)) throw folderExists(name);
        throw err;
    }
    return folderJson(userId, folderId);
}

/**
 * DELETE /api/doc-folders/:id (F6): the folder goes, its docs stay, at the top level (the foreign key sets their
 * folderId to null; their updatedAt stays). Answers what Undo needs: the id, the name and every doc that was in it
 * (those in the trash too, so a later restore lands in the folder again).
 */
export async function deleteFolder(userId: string, folderId: string): Promise<{ _id: string; name: string; docIds: string[] }> {
    return prisma.$transaction(async (tx) => {
        await lockTrees(tx, userId);
        const folder = await ownFolder(userId, folderId, tx);
        const docs = await tx.doc.findMany({ where: { folderId: folder.id, userId }, select: { id: true }, orderBy: { id: 'asc' } });
        await tx.docFolder.delete({ where: { id: folder.id }, select: { id: true } });
        return { _id: folder.id, name: folder.name, docIds: docs.map((d) => d.id) };
    });
}
