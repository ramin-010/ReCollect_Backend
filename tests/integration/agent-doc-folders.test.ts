// DOC_FOLDERS_PLAN stage 3 (§4.3, §8): folders of docs through the token API. The tree answer only grows (every
// top-level doc stays in `nodes`, each with its folder; `folders` beside them, empty ones too; a shared doc never shows
// its owner's folder); create_doc and move_doc take a folder's id as parentId ("top" takes a doc out of its folder, an
// id that is neither is 404 naming both); read_doc and search name the folder; the three folder routes write their
// edit rows, and each Undo puts things back; a token without docs:write is refused.
import { describe, expect, it } from 'vitest';
import { api, createLearner } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';
import { prisma } from '../../src/db/prisma';

type User = { id: string };

async function setup() {
    const user = await createLearner();
    const agent = asAgent((await createTestToken(user)).token, 'Claude');
    return { user, agent };
}

const makeDoc = async (user: User, title: string, extra: Record<string, unknown> = {}) => {
    const res = await api(user).post('/api/docs', { title, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data._id as string;
};
const makeFolder = async (user: User, name: string) => {
    const res = await api(user).post('/api/doc-folders', { name });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data._id as string;
};
const placeOf = (id: string) => prisma.doc.findUniqueOrThrow({ where: { id }, select: { parentId: true, folderId: true, updatedAt: true } });
const editOf = (id: string) => prisma.agentEdit.findUniqueOrThrow({ where: { id }, select: { kind: true, summary: true, entityId: true, docId: true, agentName: true } });
const undo = (user: User, editId: string) => api(user).post(`/api/agent/edits/${editId}/undo`);

describe('folders of docs, for agents (DOC_FOLDERS_PLAN stage 3)', () => {
    it('the tree: every top-level doc with its folder, the folders beside them A to Z (empty ones too); a shared doc shows no folder', async () => {
        const { user, agent } = await setup();
        const friend = await createLearner();
        const loose = await makeDoc(user, 'Loose');
        const one = await makeDoc(user, 'Scalability');
        const two = await makeDoc(user, 'Availability');
        const made = await agent.post('/api/agent/doc-folders', { name: 'AlgoMaster', docIds: [one, two] });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const empty = await makeFolder(user, 'Empty shelf');
        // The friend's doc sits in the friend's folder: shared with the user, it shows none.
        const theirs = await makeFolder(friend, 'Private');
        const shared = await makeDoc(friend, 'Book club', { folderId: theirs });
        await prisma.docCollaborator.create({ data: { docId: shared, userId: user.id, role: 'viewer' } });

        const tree = await agent.get('/api/agent/docs/tree');
        expect(tree.status, JSON.stringify(tree.body)).toBe(200);
        const { nodes, folders, root } = tree.body.data as { root: null; nodes: Array<{ id: string; folder: { id: string; name: string } | null }>; folders: unknown[] };
        expect(root).toBeNull();
        const folderOf = Object.fromEntries(nodes.map((n) => [n.id, n.folder]));
        expect(folderOf).toEqual({ [loose]: null, [one]: { id: made.body.data.id, name: 'AlgoMaster' }, [two]: { id: made.body.data.id, name: 'AlgoMaster' }, [shared]: null });
        expect(folders).toEqual([
            { id: made.body.data.id, name: 'AlgoMaster', docs: 2 },
            { id: empty, name: 'Empty shelf', docs: 0 },
        ]);
        // With a docId the answer is as before: no folders beside it.
        expect((await agent.get(`/api/agent/docs/tree?docId=${one}`)).body.data.folders).toBeUndefined();
    });

    it('create_doc and move_doc take a folder id as parentId; "top" takes a doc out of its folder; read and search name the folder', async () => {
        const { user, agent } = await setup();
        const folder = await makeFolder(user, 'AlgoMaster');

        const created = await agent.post('/api/agent/docs', { title: 'CAP theorem', markdown: 'Pick two.', parentId: folder });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const doc = created.body.data.id as string;
        expect(created.body.data.folder).toEqual({ id: folder, name: 'AlgoMaster' });
        expect(created.body.data.parent).toBeUndefined();
        expect(await placeOf(doc)).toMatchObject({ parentId: null, folderId: folder });
        expect((await editOf(created.body.data.editId)).summary).toBe('Created "CAP theorem" in the folder "AlgoMaster"');

        // A page inside it: read_doc and search name the folder of the doc at the top.
        const page = (await agent.post('/api/agent/docs', { title: 'Partitions', markdown: 'Network splits.', parentId: doc })).body.data.id as string;
        expect((await agent.get(`/api/agent/docs/${doc}`)).body.data.folder).toEqual({ id: folder, name: 'AlgoMaster' });
        expect((await agent.get(`/api/agent/docs/${page}`)).body.data).toMatchObject({ folder: { id: folder, name: 'AlgoMaster' }, path: [{ id: doc, title: 'CAP theorem' }] });
        const hits = (await agent.get('/api/agent/docs?query=partitions')).body.data as Array<{ id: string; path: string[]; folder: unknown }>;
        expect(hits.find((h) => h.id === page)).toMatchObject({ path: ['AlgoMaster', 'CAP theorem'], folder: { id: folder, name: 'AlgoMaster' } });
        const top = (await agent.get('/api/agent/docs?query=theorem')).body.data as Array<{ id: string; path: string[] }>;
        expect(top.find((h) => h.id === doc)?.path).toEqual(['AlgoMaster']);

        // move_doc into the folder, then "top" out of it; Undo of the way out puts it back in.
        const loose = await makeDoc(user, 'Consistency');
        const before = await placeOf(loose);
        const into = await agent.patch(`/api/agent/docs/${loose}`, { parentId: folder });
        expect(into.status, JSON.stringify(into.body)).toBe(200);
        expect(into.body.data).toMatchObject({ changes: ['moved it into folder "AlgoMaster"'], parent: null, folder: { id: folder, name: 'AlgoMaster' } });
        expect(await placeOf(loose)).toMatchObject({ parentId: null, folderId: folder, updatedAt: before.updatedAt });
        const out = await agent.patch(`/api/agent/docs/${loose}`, { parentId: null });
        expect(out.body.data).toMatchObject({ changes: ['moved it to the top level, out of folder "AlgoMaster"'], folder: null });
        expect((await placeOf(loose)).folderId).toBeNull();
        expect((await undo(user, out.body.data.editId)).status).toBe(200);
        expect(await placeOf(loose)).toMatchObject({ parentId: null, folderId: folder });
        // A page moved inside another doc leaves its folder too (F3).
        const inside = await agent.patch(`/api/agent/docs/${loose}`, { parentId: doc });
        expect(inside.body.data.changes).toEqual(['moved it inside "CAP theorem", out of folder "AlgoMaster"']);
        expect(await placeOf(loose)).toMatchObject({ parentId: doc, folderId: null });

        // An id that is neither a doc nor a folder of theirs: 404 naming both (another user's folder too).
        const stranger = await createLearner();
        const theirs = await makeFolder(stranger, 'Not yours');
        for (const id of ['cnotarealid000000000000000', theirs]) {
            const make = await agent.post('/api/agent/docs', { title: 'X', markdown: 'x', parentId: id });
            expect(make.status).toBe(404);
            expect(make.body.message).toBe('The doc or folder to put this page inside was not found');
            const move = await agent.patch(`/api/agent/docs/${loose}`, { parentId: id });
            expect(move.status).toBe(404);
            expect(move.body.message).toBe('The doc or folder to move it into was not found');
        }
        expect(await prisma.doc.count({ where: { userId: user.id, title: 'X' } })).toBe(0);
    });

    it('create_folder files their own top-level docs (the rest skipped) and is logged; its Undo deletes it and puts back a doc it took from another folder', async () => {
        const { user, agent } = await setup();
        const old = await makeFolder(user, 'Old shelf');
        const loose = await makeDoc(user, 'Scalability');
        const shelved = await makeDoc(user, 'Availability', { folderId: old });
        const parent = await makeDoc(user, 'Overview');
        const page = await makeDoc(user, 'A page', { parentId: parent });
        const made = await agent.post('/api/agent/doc-folders', { name: '  AlgoMaster ', docIds: [loose, shelved, page, 'cnotarealid000000000000000'] });
        expect(made.status, JSON.stringify(made.body)).toBe(201);
        const folder = made.body.data.id as string;
        expect(made.body.data).toMatchObject({ name: 'AlgoMaster', docs: 2, skipped: [page, 'cnotarealid000000000000000'] });
        expect(await editOf(made.body.data.editId)).toMatchObject({ kind: 'folder_create', summary: 'Made the folder "AlgoMaster" and put 2 docs in it', entityId: folder, docId: null, agentName: 'Claude' });
        expect((await placeOf(shelved)).folderId).toBe(folder);
        // The same name in another case is refused, and nothing is logged.
        const again = await agent.post('/api/agent/doc-folders', { name: 'algomaster' });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('FOLDER_EXISTS');
        expect(await prisma.agentEdit.count({ where: { userId: user.id, kind: 'folder_create' } })).toBe(1);

        expect((await undo(user, made.body.data.editId)).status).toBe(200);
        expect(await prisma.docFolder.findUnique({ where: { id: folder } })).toBeNull();
        expect((await placeOf(loose)).folderId).toBeNull();
        expect((await placeOf(shelved)).folderId).toBe(old);
        expect(await placeOf(page)).toMatchObject({ parentId: parent, folderId: null });
    });

    it('rename_folder: logged with the old name; Undo puts it back, unless it was renamed since; the same name changes nothing', async () => {
        const { user, agent } = await setup();
        const folder = await makeFolder(user, 'Reading');
        const renamed = await agent.patch(`/api/agent/doc-folders/${folder}`, { name: 'Reading notes' });
        expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
        expect(renamed.body.data).toMatchObject({ id: folder, name: 'Reading notes', before: 'Reading', docs: 0 });
        expect(await editOf(renamed.body.data.editId)).toMatchObject({ kind: 'folder_update', summary: 'Renamed the folder "Reading" to "Reading notes"', entityId: folder });
        const same = await agent.patch(`/api/agent/doc-folders/${folder}`, { name: 'Reading notes' });
        expect(same.body.data.editId).toBeNull();
        expect((await undo(user, renamed.body.data.editId)).status).toBe(200);
        expect((await prisma.docFolder.findUniqueOrThrow({ where: { id: folder } })).name).toBe('Reading');

        const books = await agent.patch(`/api/agent/doc-folders/${folder}`, { name: 'Books' });
        expect((await api(user).patch(`/api/doc-folders/${folder}`, { name: 'My books' })).status).toBe(200);
        expect((await undo(user, books.body.data.editId)).status).toBe(200);
        expect((await prisma.docFolder.findUniqueOrThrow({ where: { id: folder } })).name).toBe('My books');
    });

    it('delete_folder keeps the docs and is logged; Undo brings it back with its id and its docs still loose, as "(restored)" when the name was taken', async () => {
        const { user, agent } = await setup();
        const folder = await makeFolder(user, 'AlgoMaster');
        const a = await makeDoc(user, 'Scalability', { folderId: folder });
        const b = await makeDoc(user, 'Availability', { folderId: folder });
        const binned = await makeDoc(user, 'Old draft', { folderId: folder });
        expect((await api(user).post(`/api/docs/${binned}/trash`)).status).toBe(200);

        const gone = await agent.post(`/api/agent/doc-folders/${folder}/delete`);
        expect(gone.status, JSON.stringify(gone.body)).toBe(200);
        expect(gone.body.data).toMatchObject({ id: folder, name: 'AlgoMaster', docs: 2 });
        expect(await editOf(gone.body.data.editId)).toMatchObject({ kind: 'folder_delete', summary: 'Deleted the folder "AlgoMaster"; its 2 docs are at the top level again', entityId: folder });
        expect((await placeOf(a)).folderId).toBeNull();
        // Meanwhile the user files one of them elsewhere: Undo leaves it there.
        const other = await makeFolder(user, 'Elsewhere');
        expect((await api(user).patch(`/api/docs/${b}`, { folderId: other })).status).toBe(200);
        expect((await undo(user, gone.body.data.editId)).status).toBe(200);
        expect(await prisma.docFolder.findUniqueOrThrow({ where: { id: folder } })).toMatchObject({ name: 'AlgoMaster', userId: user.id });
        expect((await placeOf(a)).folderId).toBe(folder);
        expect((await placeOf(b)).folderId).toBe(other);
        expect((await placeOf(binned)).folderId).toBe(folder);

        // Deleted again; a new folder takes the name; Undo brings the old one back beside it.
        const again = await agent.post(`/api/agent/doc-folders/${folder}/delete`);
        await makeFolder(user, 'algomaster');
        expect((await undo(user, again.body.data.editId)).status).toBe(200);
        expect((await prisma.docFolder.findUniqueOrThrow({ where: { id: folder } })).name).toBe('AlgoMaster (restored)');
        expect((await placeOf(a)).folderId).toBe(folder);
    });

    it("a token without docs:write is refused; another user's folder is 404; the app that made a change can take it back", async () => {
        const { user, agent } = await setup();
        const folder = await makeFolder(user, 'Mine');
        const reader = asAgent((await createTestToken(user, ['read'])).token, 'Reader');
        expect((await reader.post('/api/agent/doc-folders', { name: 'Nope' })).status).toBe(403);
        expect((await reader.patch(`/api/agent/doc-folders/${folder}`, { name: 'Nope' })).status).toBe(403);
        expect((await reader.post(`/api/agent/doc-folders/${folder}/delete`)).status).toBe(403);

        const stranger = asAgent((await createTestToken(await createLearner())).token, 'Claude');
        expect((await stranger.patch(`/api/agent/doc-folders/${folder}`, { name: 'Taken' })).status).toBe(404);
        expect((await stranger.post(`/api/agent/doc-folders/${folder}/delete`)).status).toBe(404);
        expect((await agent.post('/api/agent/doc-folders', { name: 'x'.repeat(81) })).status).toBe(400);
        expect((await agent.post('/api/agent/doc-folders', { name: 'With id', id: 'cnotarealid000000000000000' })).status).toBe(400);

        const made = await agent.post('/api/agent/doc-folders', { name: 'Taken back' });
        const back = await agent.post(`/api/agent/edits/${made.body.data.editId}/take-back`);
        expect(back.status, JSON.stringify(back.body)).toBe(200);
        expect(await prisma.docFolder.findUnique({ where: { id: made.body.data.id } })).toBeNull();
        expect((await prisma.docFolder.findUniqueOrThrow({ where: { id: folder } })).name).toBe('Mine');
    });
});
