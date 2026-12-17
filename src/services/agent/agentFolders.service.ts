// DOC_FOLDERS_PLAN §4.3 (stage 3): folders of docs for agents (create_folder, rename_folder, delete_folder). The rules
// are the app's (../docs/docFolders.service.ts); each write and its edit-log row are one transaction, so every change
// has its Undo on Home (From your agent).
//   POST  /api/agent/doc-folders { name, docIds? }  docs:write  folder_create: Undo deletes the folder (its docs stay at
//                                                   the top level; a doc it took from another folder goes back there)
//   PATCH /api/agent/doc-folders/:id { name }       docs:write  folder_update: Undo puts the old name back, unless it
//                                                   was renamed since
//   POST  /api/agent/doc-folders/:id/delete         docs:write  folder_delete: Undo makes it again with its id and name
//                                                   (a name taken since gets " (restored)") and puts back each of its
//                                                   docs that is still at the top level in no folder
// Docs go in a folder through create_doc and move_doc too: their parentId may name a folder (agentDocs.service.ts).
import { prisma } from '../../db/prisma';
import ErrorResponse from '../../utils/errorResponse';
import { LearningHttpError } from '../learning/http';
import { FOLDER_NAME_MAX, createFolder, deleteFolder, renameFolder } from '../docs/docFolders.service';
import { lockTrees } from '../docs/docTree.service';
import { plural, quoted, recordAgentEdit, type AgentActor } from './agentEditLog';

type Json = Record<string, unknown>;

/** POST /api/agent/doc-folders → { id, name, docs, skipped?, editId }: docs = its live docs; skipped = ids not filed. */
export async function createFolderForAgent(actor: AgentActor, input: { name: string; docIds?: readonly string[] | undefined }) {
    const asked = [...new Set(input.docIds ?? [])];
    let editId = '';
    let filed: string[] = [];
    const folder = await createFolder(actor.userId, { name: input.name, docIds: asked }, async (tx, made) => {
        filed = made.filed;
        const inIt = made.filed.length ? ` and put ${plural(made.filed.length, 'doc')} in it` : '';
        editId = await recordAgentEdit(actor, { kind: 'folder_create', summary: `Made the folder ${quoted(made.name)}${inIt}`, entityId: made.id, undoData: { from: made.from } }, tx);
    });
    // Only their own top-level docs go in a folder: a page, someone else's doc or an unknown id is left out.
    const skipped = asked.filter((id) => !filed.includes(id));
    return { id: folder._id, name: folder.name, docs: folder.docs, ...(skipped.length ? { skipped } : {}), editId };
}

/** PATCH /api/agent/doc-folders/:id → { id, name, before, docs, editId } (editId null: it had that name already). */
export async function renameFolderForAgent(actor: AgentActor, folderId: string, name: string) {
    let editId = null as string | null;
    let before = null as string | null;
    const folder = await renameFolder(actor.userId, folderId, name, async (tx, change) => {
        before = change.before;
        editId = await recordAgentEdit(
            actor,
            { kind: 'folder_update', summary: `Renamed the folder ${quoted(change.before)} to ${quoted(change.after)}`, entityId: change.id, undoData: { before: { name: change.before }, after: { name: change.after } } },
            tx
        );
    });
    return { id: folder._id, name: folder.name, before: before ?? folder.name, docs: folder.docs, editId };
}

/** POST /api/agent/doc-folders/:id/delete → { id, name, docs, editId }: docs = its live docs, now at the top level. */
export async function deleteFolderForAgent(actor: AgentActor, folderId: string) {
    let editId = '';
    let docs = 0;
    const gone = await deleteFolder(actor.userId, folderId, async (tx, change) => {
        docs = change.docIds.length ? await tx.doc.count({ where: { id: { in: change.docIds }, trashedAt: null } }) : 0;
        const left = docs ? `; its ${plural(docs, 'doc')} ${docs === 1 ? 'is' : 'are'} at the top level again` : '';
        // docIds holds the docs in the trash too: restored later, they land in the folder again once Undo brought it back.
        editId = await recordAgentEdit(actor, { kind: 'folder_delete', summary: `Deleted the folder ${quoted(change.name)}${left}`, entityId: change.id, undoData: { id: change.id, name: change.name, docIds: change.docIds } }, tx);
    });
    return { id: gone._id, name: gone.name, docs, editId };
}

// ─── Undo (agentEdits.service.ts) ─────────────────────────────────────

/**
 * Undo of folder_create: the folder goes while it is still there (its docs stay, at the top level). A doc it took from
 * another folder goes back there, while it sits at the top level in no folder and that folder is still there.
 */
export async function undoFolderCreate(userId: string, folderId: string, data: Json): Promise<void> {
    const from = (Array.isArray(data['from']) ? (data['from'] as Json[]) : []).flatMap((f) => (typeof f['id'] === 'string' && typeof f['folderId'] === 'string' ? [{ id: f['id'], folderId: f['folderId'] }] : []));
    await prisma.$transaction(async (tx) => {
        await lockTrees(tx, userId);
        await tx.docFolder.deleteMany({ where: { id: folderId, userId } });
        for (const f of from) {
            // Raw: where a doc sits is not the doc (its updatedAt stays).
            await tx.$executeRaw`
                UPDATE "Doc" SET "folderId" = ${f.folderId}
                WHERE "id" = ${f.id} AND "userId" = ${userId} AND "parentId" IS NULL AND "folderId" IS NULL
                  AND EXISTS (SELECT 1 FROM "DocFolder" x WHERE x."id" = ${f.folderId} AND x."userId" = ${userId})`;
        }
    });
}

/** Undo of folder_update: the old name back, unless it was renamed since (his name stays) or the folder is gone. */
export async function undoFolderUpdate(userId: string, folderId: string, data: Json): Promise<void> {
    const before = ((data['before'] ?? {}) as Json)['name'];
    const after = ((data['after'] ?? {}) as Json)['name'];
    if (typeof before !== 'string') throw new ErrorResponse(409, 'This edit cannot be undone');
    const folder = await prisma.docFolder.findFirst({ where: { id: folderId, userId }, select: { name: true } });
    if (!folder || (typeof after === 'string' && folder.name !== after)) return;
    try {
        await renameFolder(userId, folderId, before);
    } catch (err) {
        if (err instanceof LearningHttpError && err.code === 'FOLDER_EXISTS') throw new ErrorResponse(409, `Can't undo: another folder is named ${quoted(before, 80)} now`);
        throw err;
    }
}

/**
 * Undo of folder_delete: the folder made again with its id and name, and each of its docs that is still at the top
 * level in no folder put back (createFolder's restore). A name taken since: the folder comes back as "<name> (restored)".
 * Back already: nothing to do.
 */
export async function undoFolderDelete(userId: string, data: Json): Promise<void> {
    const id = data['id'];
    const name = data['name'];
    const docIds = (Array.isArray(data['docIds']) ? data['docIds'] : []).filter((d): d is string => typeof d === 'string');
    if (typeof id !== 'string' || typeof name !== 'string') throw new ErrorResponse(409, 'This edit cannot be undone');
    const existing = await prisma.docFolder.findUnique({ where: { id }, select: { userId: true } });
    if (existing) {
        if (existing.userId === userId) return;
        throw new ErrorResponse(409, 'This edit cannot be undone');
    }
    try {
        await createFolder(userId, { id, name, docIds });
        return;
    } catch (err) {
        if (!(err instanceof LearningHttpError && err.code === 'FOLDER_EXISTS')) throw err;
    }
    const suffix = ' (restored)';
    const restored = `${[...name].slice(0, FOLDER_NAME_MAX - suffix.length).join('').trimEnd()}${suffix}`;
    try {
        await createFolder(userId, { id, name: restored, docIds });
    } catch (err) {
        if (err instanceof LearningHttpError && err.code === 'FOLDER_EXISTS') throw new ErrorResponse(409, `Can't undo: folders named ${quoted(name, 60)} and ${quoted(restored, 80)} exist now`);
        throw err;
    }
}
