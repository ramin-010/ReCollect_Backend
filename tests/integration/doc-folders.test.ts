// DOC_FOLDERS_PLAN stage 1 (§8): folders in the docs list. Only the owner makes, renames and deletes his folders
// (another user's is 404); two names that differ only in case clash (409 FOLDER_EXISTS); a doc is filed at the top
// level (a page is lifted out first) and a move inside a doc clears its folder; deleting a folder keeps its docs, and
// Undo's POST with the old id brings both back; a shared doc's row never shows the owner's folder; the trash keeps a
// doc's folder; an agent's move, undone, puts the folder back.
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../../src/app';
import { api, createLearner } from '../helpers/learning';
import { asAgent, createTestToken } from '../helpers/agent';
import { prisma } from '../../src/db/prisma';

type User = { id: string };
type Folder = { _id: string; name: string; docs: number; createdAt: string; updatedAt: string };
type ListRow = { _id: string; parentId: string | null; folderId: string | null; position: number; updatedAt: string; trashedAt: string | null };

const makeDoc = async (user: User, title: string, extra: Record<string, unknown> = {}) => {
    const res = await api(user).post('/api/docs', { title, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data._id as string;
};
const makeFolder = async (user: User, name: string, extra: Record<string, unknown> = {}) => {
    const res = await api(user).post('/api/doc-folders', { name, ...extra });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.data as Folder;
};
const rows = async (user: User) => (await api(user).get('/api/docs')).body.data as ListRow[];
const rowOf = async (user: User, id: string) => (await rows(user)).find((r) => r._id === id);
const foldersOf = async (user: User) => (await api(user).get('/api/doc-folders')).body.data as Folder[];
const move = (user: User, docId: string, body: Record<string, unknown>) => api(user).patch(`/api/docs/${docId}`, body);

describe('folders in the docs list (DOC_FOLDERS_PLAN stage 1)', () => {
    it('make, rename and delete; names tidied and 1-80 characters; listed A to Z', async () => {
        const user = await createLearner();
        const garden = await makeFolder(user, '  Garden   plans ');
        expect(garden).toMatchObject({ name: 'Garden plans', docs: 0 });
        await makeFolder(user, 'apple pie');
        await makeFolder(user, 'Reading notes');
        expect((await foldersOf(user)).map((f) => f.name)).toEqual(['apple pie', 'Garden plans', 'Reading notes']);
        const renamed = await api(user).patch(`/api/doc-folders/${garden._id}`, { name: 'Garden' });
        expect(renamed.status).toBe(200);
        expect(renamed.body.data).toMatchObject({ _id: garden._id, name: 'Garden' });
        // Its own name in another case is not a clash.
        expect((await api(user).patch(`/api/doc-folders/${garden._id}`, { name: 'GARDEN' })).body.data.name).toBe('GARDEN');
        expect((await api(user).post('/api/doc-folders', { name: '   ' })).status).toBe(400);
        expect((await api(user).post('/api/doc-folders', { name: 'x'.repeat(81) })).status).toBe(400);
        expect((await api(user).post('/api/doc-folders', { name: 'x'.repeat(80) })).status).toBe(201);
        const gone = await api(user).delete(`/api/doc-folders/${garden._id}`);
        expect(gone.status).toBe(200);
        expect(gone.body.data).toEqual({ _id: garden._id, name: 'GARDEN', docIds: [] });
        expect((await foldersOf(user)).some((f) => f._id === garden._id)).toBe(false);
        expect((await api(user).delete(`/api/doc-folders/${garden._id}`)).status).toBe(404);
    });

    it('the same name in another case is 409 FOLDER_EXISTS, on make and on rename', async () => {
        const user = await createLearner();
        await makeFolder(user, 'Recipes');
        const again = await api(user).post('/api/doc-folders', { name: 'recipes' });
        expect(again.status).toBe(409);
        expect(again.body.code).toBe('FOLDER_EXISTS');
        const other = await makeFolder(user, 'Travel');
        const clash = await api(user).patch(`/api/doc-folders/${other._id}`, { name: 'RECIPES' });
        expect(clash.status).toBe(409);
        expect(clash.body.code).toBe('FOLDER_EXISTS');
        // Another person may use the name.
        expect((await api(await createLearner()).post('/api/doc-folders', { name: 'Recipes' })).status).toBe(201);
    });

    it("another user's folder is 404: not listed, renamed, deleted, filed into or made a doc in", async () => {
        const owner = await createLearner();
        const stranger = await createLearner();
        const folder = await makeFolder(owner, 'Private');
        const doc = await makeDoc(stranger, 'Mine');
        expect(await foldersOf(stranger)).toEqual([]);
        expect((await api(stranger).patch(`/api/doc-folders/${folder._id}`, { name: 'Taken' })).status).toBe(404);
        expect((await api(stranger).delete(`/api/doc-folders/${folder._id}`)).status).toBe(404);
        expect((await move(stranger, doc, { folderId: folder._id })).status).toBe(404);
        expect((await api(stranger).post('/api/docs', { title: 'X', folderId: folder._id })).status).toBe(404);
        // An Undo id that is someone else's folder: refused, and theirs stays as it was.
        expect((await api(stranger).post('/api/doc-folders', { id: folder._id, name: 'Mine now' })).status).toBe(409);
        expect(await foldersOf(owner)).toMatchObject([{ _id: folder._id, name: 'Private', docs: 0 }]);
        expect((await api(stranger).get('/api/doc-folders')).body.data).toEqual([]);
    });

    it('filing a top-level doc: in its folder, counted, its updatedAt and the list order kept; out again', async () => {
        const user = await createLearner();
        const folder = await makeFolder(user, 'Reading notes');
        const doc = await makeDoc(user, 'Bread basics');
        await makeDoc(user, 'Errands');
        const order = (await rows(user)).map((r) => r._id);
        const before = await rowOf(user, doc);
        const filed = await move(user, doc, { folderId: folder._id });
        expect(filed.status, JSON.stringify(filed.body)).toBe(200);
        const after = await rowOf(user, doc);
        expect(after).toMatchObject({ folderId: folder._id, parentId: null });
        expect(after!.updatedAt).toBe(before!.updatedAt);
        expect((await rows(user)).map((r) => r._id)).toEqual(order);
        expect((await foldersOf(user))[0]!.docs).toBe(1);
        expect((await move(user, doc, { folderId: null })).status).toBe(200);
        expect((await rowOf(user, doc))?.folderId).toBeNull();
        await move(user, doc, { folderId: folder._id });
        // "Top level" without a folder named takes it out of its folder too.
        expect((await move(user, doc, { parentId: null })).status).toBe(200);
        expect((await rowOf(user, doc))?.folderId).toBeNull();
        // A new doc made in a folder; never a parent and a folder both.
        const made = await makeDoc(user, 'Soup ideas', { folderId: folder._id });
        expect((await rowOf(user, made))?.folderId).toBe(folder._id);
        expect((await api(user).post('/api/docs', { title: 'Both', parentId: doc, folderId: folder._id })).status).toBe(400);
        expect((await move(user, made, { parentId: doc, folderId: folder._id })).status).toBe(400);
        expect((await rowOf(user, made))?.folderId).toBe(folder._id);
    });

    it('filing a page lifts it to the top first; a move inside a doc clears the folder; a move to the top with a folder sets it', async () => {
        const user = await createLearner();
        const folder = await makeFolder(user, 'Kitchen');
        const parent = await makeDoc(user, 'Cooking');
        const page = await makeDoc(user, 'Knife skills', { parentId: parent });
        expect((await rowOf(user, page))?.parentId).toBe(parent);
        expect((await move(user, page, { folderId: folder._id })).status).toBe(200);
        expect(await rowOf(user, page)).toMatchObject({ parentId: null, position: 0, folderId: folder._id });
        // Inside a doc: out of its folder (F3).
        expect((await move(user, page, { parentId: parent })).status).toBe(200);
        expect(await rowOf(user, page)).toMatchObject({ parentId: parent, folderId: null });
        // To the top and into a folder in one move.
        expect((await move(user, page, { parentId: null, folderId: folder._id })).status).toBe(200);
        expect(await rowOf(user, page)).toMatchObject({ parentId: null, folderId: folder._id });
        // A folder that is not there: 404, nothing moved.
        expect((await move(user, page, { parentId: null, folderId: 'nofolderhere' })).status).toBe(404);
        expect((await rowOf(user, page))?.folderId).toBe(folder._id);
    });

    it('delete keeps the docs at the top level; Undo (POST with the old id) brings the folder and its docs back', async () => {
        const user = await createLearner();
        const folder = await makeFolder(user, 'Reading notes');
        const a = await makeDoc(user, 'Habits', { folderId: folder._id });
        const b = await makeDoc(user, 'Sleep', { folderId: folder._id });
        const loose = await makeDoc(user, 'Errands');
        const gone = await api(user).delete(`/api/doc-folders/${folder._id}`);
        expect(gone.body.data).toEqual({ _id: folder._id, name: 'Reading notes', docIds: [a, b].sort() });
        for (const id of [a, b]) expect(await rowOf(user, id)).toMatchObject({ folderId: null, parentId: null, trashedAt: null });
        // Meanwhile one of them went into another folder: the restore leaves it there.
        const other = await makeFolder(user, 'Health');
        await move(user, b, { folderId: other._id });
        const back = await api(user).post('/api/doc-folders', { id: folder._id, name: 'Reading notes', docIds: gone.body.data.docIds });
        expect(back.status, JSON.stringify(back.body)).toBe(201);
        expect(back.body.data).toMatchObject({ _id: folder._id, name: 'Reading notes', docs: 1 });
        expect((await rowOf(user, a))?.folderId).toBe(folder._id);
        expect((await rowOf(user, b))?.folderId).toBe(other._id);
        expect((await rowOf(user, loose))?.folderId).toBeNull();
        // Undo pressed twice: the folder exists already.
        expect((await api(user).post('/api/doc-folders', { id: folder._id, name: 'Reading notes again' })).status).toBe(409);
    });

    it('a new folder with docIds takes his own top-level docs (from another folder too); a page or another person\'s doc is skipped', async () => {
        const user = await createLearner();
        const stranger = await createLearner();
        const old = await makeFolder(user, 'Old');
        const top = await makeDoc(user, 'Plants', { folderId: old._id });
        const parent = await makeDoc(user, 'Garden');
        const page = await makeDoc(user, 'Tomatoes', { parentId: parent });
        const theirs = await makeDoc(stranger, 'Theirs');
        const made = await makeFolder(user, 'Green', { docIds: [top, page, theirs] });
        expect(made.docs).toBe(1);
        expect((await rowOf(user, top))?.folderId).toBe(made._id);
        expect(await rowOf(user, page)).toMatchObject({ parentId: parent, folderId: null });
        expect((await rowOf(stranger, theirs))?.folderId).toBeNull();
        expect((await api(user).post('/api/doc-folders', { name: 'Bad', docIds: 'not a list' })).status).toBe(400);
    });

    it("a collaborator's row has folderId null; a non-owner's PATCH folderId is 403", async () => {
        const owner = await createLearner();
        const friend = await createLearner();
        const folder = await makeFolder(owner, 'Shared reading');
        const doc = await makeDoc(owner, 'Book club', { folderId: folder._id });
        await prisma.docCollaborator.create({ data: { docId: doc, userId: friend.id, role: 'editor' } });
        expect((await rowOf(owner, doc))?.folderId).toBe(folder._id);
        expect((await rowOf(friend, doc))?.folderId).toBeNull();
        const theirs = await makeFolder(friend, 'Friends');
        expect((await move(friend, doc, { folderId: theirs._id })).status).toBe(403);
        expect((await move(friend, doc, { folderId: null })).status).toBe(403);
        expect((await rowOf(owner, doc))?.folderId).toBe(folder._id);
    });

    it('trash and restore keep the folder; a restore after the folder was deleted lands at the top level', async () => {
        const user = await createLearner();
        const folder = await makeFolder(user, 'Projects');
        const doc = await makeDoc(user, 'Bookshelf', { folderId: folder._id });
        const page = await makeDoc(user, 'Shelf sizes', { parentId: doc });
        expect((await api(user).post(`/api/docs/${doc}/trash`)).status).toBe(200);
        expect((await foldersOf(user))[0]!.docs).toBe(0);
        expect((await api(user).post(`/api/docs/${doc}/restore`)).status).toBe(200);
        expect(await rowOf(user, doc)).toMatchObject({ folderId: folder._id, trashedAt: null });
        expect(await rowOf(user, page)).toMatchObject({ parentId: doc, folderId: null, trashedAt: null });
        await api(user).post(`/api/docs/${doc}/trash`);
        // The answer names the doc in the trash too, so Undo can put it back in the folder.
        expect((await api(user).delete(`/api/doc-folders/${folder._id}`)).body.data.docIds).toEqual([doc]);
        expect((await api(user).post(`/api/docs/${doc}/restore`)).status).toBe(200);
        expect(await rowOf(user, doc)).toMatchObject({ folderId: null, parentId: null, trashedAt: null });
    });

    it("an agent's move out of a folder, undone on Home, puts the doc back in its folder", async () => {
        const user = await createLearner();
        const agent = asAgent((await createTestToken(user)).token, 'Claude');
        const folder = await makeFolder(user, 'Reading notes');
        const doc = await makeDoc(user, 'Habits', { folderId: folder._id });
        const into = await makeDoc(user, 'Big ideas');
        const moved = await agent.patch(`/api/agent/docs/${doc}`, { parentId: into });
        expect(moved.status, JSON.stringify(moved.body)).toBe(200);
        expect(await rowOf(user, doc)).toMatchObject({ parentId: into, folderId: null });
        expect((await api(user).post(`/api/agent/edits/${moved.body.data.editId}/undo`)).status).toBe(200);
        expect(await rowOf(user, doc)).toMatchObject({ parentId: null, folderId: folder._id });
    });

    it('401 without a cookie; a token is refused (cookie only until stage 3)', async () => {
        const user = await createLearner();
        expect((await request(app).get('/api/doc-folders')).status).toBe(401);
        const agent = asAgent((await createTestToken(user)).token, 'Claude');
        expect((await agent.get('/api/doc-folders')).status).toBe(403);
    });
});

// DOC_FOLDERS_PLAN stage 2 (§4.2): the doc page's trail, a search hit's path and the account export know the folder.
describe('the rest of the app knows the folder (DOC_FOLDERS_PLAN stage 2)', () => {
    const read = async (user: User, id: string) => (await api(user).get(`/api/docs/${id}`)).body.data as { folder: unknown; trail: unknown };

    it("GET /api/docs/:id names the folder of the doc at the top of its trail, the owner's only", async () => {
        const owner = await createLearner();
        const friend = await createLearner();
        const folder = await makeFolder(owner, 'AlgoMaster');
        const doc = await makeDoc(owner, 'CAP theorem', { folderId: folder._id });
        const page = await makeDoc(owner, 'Partitions', { parentId: doc });
        const deep = await makeDoc(owner, 'Examples', { parentId: page });
        const loose = await makeDoc(owner, 'Loose');
        expect((await read(owner, doc)).folder).toEqual({ _id: folder._id, name: 'AlgoMaster' });
        expect(await read(owner, deep)).toMatchObject({ folder: { _id: folder._id, name: 'AlgoMaster' }, trail: [{ _id: doc, title: 'CAP theorem' }, { _id: page, title: 'Partitions' }] });
        expect((await read(owner, loose)).folder).toBeNull();
        // A person it is shared with sees no folder (F4).
        await prisma.docCollaborator.create({ data: { docId: doc, userId: friend.id, role: 'viewer' } });
        expect((await read(friend, doc)).folder).toBeNull();
        // Renamed: the next read says the new name; out of its folder: none.
        await api(owner).patch(`/api/doc-folders/${folder._id}`, { name: 'Reading' });
        expect((await read(owner, page)).folder).toEqual({ _id: folder._id, name: 'Reading' });
        expect((await move(owner, doc, { folderId: null })).status).toBe(200);
        expect((await read(owner, page)).folder).toBeNull();
    });

    it("a search hit's path starts with its folder, once, in the library's search and in the agents'", async () => {
        const owner = await createLearner();
        const friend = await createLearner();
        const agent = asAgent((await createTestToken(owner)).token, 'Claude');
        const folder = await makeFolder(owner, 'AlgoMaster');
        const doc = await makeDoc(owner, 'Consistent hashing', { folderId: folder._id });
        const page = await makeDoc(owner, 'Hashing ring', { parentId: doc });
        const loose = await makeDoc(owner, 'Hashing basics');
        type Hit = { _id: string; path: string[] };
        const hits = (await api(owner).get('/api/docs/search?q=hashing')).body.data as Hit[];
        const pathOf = (id: string) => hits.find((h) => h._id === id)?.path;
        expect(pathOf(doc)).toEqual(['AlgoMaster']);
        expect(pathOf(page)).toEqual(['AlgoMaster', 'Consistent hashing']);
        expect(pathOf(loose)).toEqual([]);
        // The library's answer keeps its shape (the folder's id stays with the agents' answer).
        expect(hits.every((h) => !('folder' in h))).toBe(true);
        const agentHits = (await agent.get('/api/agent/docs?query=hashing')).body.data as Array<{ id: string; path: string[]; folder: unknown }>;
        expect(agentHits.find((h) => h.id === page)).toMatchObject({ path: ['AlgoMaster', 'Consistent hashing'], folder: { id: folder._id, name: 'AlgoMaster' } });
        expect(agentHits.find((h) => h.id === loose)).toMatchObject({ path: [], folder: null });
        // Shared with a friend: no folder in their path (F4).
        await prisma.docCollaborator.create({ data: { docId: doc, userId: friend.id, role: 'viewer' } });
        expect(((await api(friend).get('/api/docs/search?q=hashing')).body.data as Hit[]).find((h) => h._id === doc)?.path).toEqual([]);
    });

    it("the account export lists his folders and each doc's folderId", async () => {
        const user = await createLearner();
        const folder = await makeFolder(user, 'Recipes');
        const doc = await makeDoc(user, 'Bread', { folderId: folder._id });
        const loose = await makeDoc(user, 'Soup');
        await makeFolder(await createLearner(), 'Not mine');
        const data = (await api(user).get('/api/account/export')).body.data as { docFolders: unknown[]; docs: Array<{ id: string; folderId: string | null }> };
        expect(data.docFolders).toEqual([{ id: folder._id, name: 'Recipes', createdAt: expect.any(String), updatedAt: expect.any(String) }]);
        expect(data.docs.find((d) => d.id === doc)?.folderId).toBe(folder._id);
        expect(data.docs.find((d) => d.id === loose)?.folderId).toBeNull();
    });
});
