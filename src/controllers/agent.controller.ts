// The agent API (/api/agent): docs as Markdown for agents, and the agent edit log for Home.
// Thin: validate with zod (400 { message, code }), call the agent services, answer
// { success: true, data } with small payloads.
import { z } from 'zod';
import { markdownToDocJson } from '../services/docs/markdown/docMarkdown';
import { resolveDiagrams } from '../services/docs/diagram/resolve';
import { markdownToBlocks as markdownToEditorBlocks } from '../services/docs/blocks/markdown';
import { renameCanvases } from '../services/agent/agentBlocks.service';
import { requireUser } from '../middlwares/auth';
import { agentActor } from '../services/agent/agentEditLog';
import {
    AGENT_TITLE_MAX,
    SEARCH_LIMIT_MAX,
    appendNoteForAgent,
    appendToDocForAgent,
    createDocForAgent,
    readDocForAgent,
    replaceSectionForAgent,
    restoreDocForAgent,
    searchDocsForAgent,
    trashDocForAgent,
    updateDocForAgent,
    docTreeForAgent,
} from '../services/agent/agentDocs.service';
import { EDITS_LIMIT_MAX, listAgentEdits, markAgentEditsSeen, takeBackAgentEdit, undoAgentEdit } from '../services/agent/agentEdits.service';
import { previewCanvasForAgent, updateCanvasForAgent } from '../services/agent/agentCanvas.service';
import { drawForAgent, inkRequest } from '../services/agent/agentDrawing.service';
import { createFolderForAgent, deleteFolderForAgent, renameFolderForAgent } from '../services/agent/agentFolders.service';
import { handler, ok, param, parse, zId } from './learning/common';

/** Agent Markdown is capped (a doc this long is a mistake, and it is held in memory twice). */
const MARKDOWN_MAX = 500_000;
const markdown = z.string().max(MARKDOWN_MAX, `markdown is at most ${MARKDOWN_MAX} characters`);
const queryFlag = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

// ─── Docs ──────────────────────────────────────────────────────────────

const searchSchema = z.object({
    query: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(SEARCH_LIMIT_MAX).optional(),
});

/** GET /api/agent/docs?query=&limit= → [{ id, title, subject, updatedAt, snippet }] */
export const searchDocs = handler(async (req, res) => {
    const { query, limit } = parse(searchSchema, req.query);
    ok(res, await searchDocsForAgent(requireUser(req).id, { query, limit }));
});

/** POST /api/agent/docs/:id/trash → { id, title, trashedAt, editId } (editId null when it was already there) */
export const trashDoc = handler(async (req, res) => {
    ok(res, await trashDocForAgent(agentActor(req), param(req, 'id')));
});

/** POST /api/agent/docs/:id/restore → { id, title, trashedAt: null, editId } */
export const restoreDoc = handler(async (req, res) => {
    ok(res, await restoreDocForAgent(agentActor(req), param(req, 'id')));
});

const treeSchema = z.object({
    docId: zId.optional(),
    depth: z.coerce.number().int().min(1).max(64).optional(),
    content: z.enum(['1', 'true', '0', 'false']).optional(),
});

/** GET /api/agent/docs/tree ?docId= &depth= &content=1 → { root, nodes, left } (DOC_PAGES_PLAN §3.4) */
export const docTree = handler(async (req, res) => {
    const { docId, depth, content } = parse(treeSchema, req.query);
    ok(res, await docTreeForAgent(requireUser(req).id, { docId, depth, content: content === '1' || content === 'true' }));
});

/** GET /api/agent/docs/:id → { id, title, markdown, subject, topicId, updatedAt, canEdit } */
export const readDoc = handler(async (req, res) => {
    ok(res, await readDocForAgent(requireUser(req).id, param(req, 'id')));
});

const createSchema = z.object({
    title: z.string().trim().min(1, 'A doc needs a title').max(AGENT_TITLE_MAX),
    markdown: markdown.default(''),
    subjectId: zId.optional(),
    topicId: zId.optional(),
    revise: z.boolean().optional(),
    // DOC_PAGES_PLAN: a page inside a doc of theirs; DOC_FOLDERS_PLAN F9: or a folder's id (the doc goes in it).
    parentId: zId.optional(),
});

/** POST /api/agent/docs {title, markdown, subjectId?, topicId?, revise?} → 201 { id, title, subject, topicId, nextRevision, topicStatus?, place?, editId, canvases? } */
export const createDoc = handler(async (req, res) => {
    const input = parse(createSchema, req.body);
    ok(res, await createDocForAgent(agentActor(req), input), 201);
});

const updateDocSchema = z
    .object({
        title: z.string().trim().min(1, 'title cannot be empty').max(AGENT_TITLE_MAX).optional(),
        // 12-18 (bug 14): null takes it off its subject's path (its topic goes; the doc stays).
        subjectId: zId.nullable().optional(),
        topicId: zId.optional(),
        // DOC_PAGES_PLAN §3.4: move it inside a doc (null: the top level, out of any folder), after one of its pages or at
        // the 'start'; DOC_FOLDERS_PLAN F9: a folder's id puts it in that folder, at the top level.
        parentId: zId.nullable().optional(),
        after: z.union([z.literal('start'), zId]).optional(),
    })
    .strict()
    .refine((v) => v.title !== undefined || v.subjectId !== undefined || v.topicId !== undefined || v.parentId !== undefined || v.after !== undefined, {
        message: 'Send title, subjectId, topicId, parentId or after',
    });

/** PATCH /api/agent/docs/:id {title?, subjectId? (null: off its path), topicId?} → { id, title, subject, topicId, changes, editId, asked? } (editId null: nothing changed) */
export const updateDoc = handler(async (req, res) => {
    const input = parse(updateDocSchema, req.body);
    ok(res, await updateDocForAgent(agentActor(req), param(req, 'id'), input));
});

const appendSchema = z
    .object({
        markdown: markdown.min(1, 'markdown is empty'),
        // Stage 14: inside one section (a note on the person's yes), after the block holding these words.
        heading: z.string().trim().min(1, 'heading is empty').max(300).optional(),
        after: z.string().trim().max(300).optional(),
    })
    .refine((v) => !v.after || v.heading, { message: 'after needs heading: the section the note goes in' });

/**
 * POST /api/agent/docs/:id/append {markdown, heading?, after?} → { id, appended, editId, canvases? } (canvases: a report
 * per canvas written). With heading (stage 14): a note inside that section → { id, heading, placed, appended, editId }
 * or { id, heading, already: true, appended: 0, editId: null } when the section already holds it.
 */
export const appendToDoc = handler(async (req, res) => {
    const { markdown: md, heading, after } = parse(appendSchema, req.body);
    if (heading) return ok(res, await appendNoteForAgent(agentActor(req), param(req, 'id'), { heading, after, markdown: md }));
    ok(res, await appendToDocForAgent(agentActor(req), param(req, 'id'), md));
});

const replaceSectionSchema = z.object({
    heading: z.string().trim().min(1, 'heading is required').max(300),
    markdown: markdown.min(1, 'markdown is empty'),
});

/** POST /api/agent/docs/:id/replace-section {heading, markdown} → { id, heading, removed, inserted, editId, canvases? } */
export const replaceSection = handler(async (req, res) => {
    const { heading, markdown: md } = parse(replaceSectionSchema, req.body);
    ok(res, await replaceSectionForAgent(agentActor(req), param(req, 'id'), heading, md));
});

// ─── Folders of docs (DOC_FOLDERS_PLAN §4.3) ──────────────────────────

// The name is tidied and checked by the service (1-80 characters once its spaces are collapsed).
const folderName = z.string().max(400);
const createFolderSchema = z.object({ name: folderName, docIds: z.array(zId).max(500).optional() }).strict();
const renameFolderSchema = z.object({ name: folderName }).strict();

/** POST /api/agent/doc-folders { name, docIds? } → 201 { id, name, docs, skipped?, editId } */
export const createDocFolder = handler(async (req, res) => {
    ok(res, await createFolderForAgent(agentActor(req), parse(createFolderSchema, req.body)), 201);
});

/** PATCH /api/agent/doc-folders/:id { name } → { id, name, before, docs, editId } (editId null: it had that name) */
export const renameDocFolder = handler(async (req, res) => {
    const { name } = parse(renameFolderSchema, req.body);
    ok(res, await renameFolderForAgent(agentActor(req), param(req, 'id'), name));
});

/** POST /api/agent/doc-folders/:id/delete → { id, name, docs, editId } (its docs stay, at the top level) */
export const deleteDocFolder = handler(async (req, res) => {
    ok(res, await deleteFolderForAgent(agentActor(req), param(req, 'id')));
});

// ─── Canvas boards by id ──────────────────────────────────────────────

const zCanvasId = z.string().regex(/^cv_[A-Za-z0-9_-]{12}$/, 'must be a canvas id like cv_Ab3dE6gH9jK0 (read_doc shows it on the fence’s first line)');
const DIAGRAM_MAX = 20_000;
const updateCanvasSchema = z
    .object({
        diagram: z.string().trim().min(1, 'diagram is empty').max(DIAGRAM_MAX, `diagram is at most ${DIAGRAM_MAX} characters`).optional(),
        add: z.string().max(DIAGRAM_MAX, `add is at most ${DIAGRAM_MAX} characters`).optional(),
        remove: z.array(z.string().trim().min(1).max(300)).max(300).optional(),
        rename: z.record(z.string().max(40), z.string().max(1000)).optional(),
        relayout: z.boolean().optional(),
    })
    .strict()
    .refine((v) => v.diagram !== undefined || v.add !== undefined || (v.remove?.length ?? 0) > 0 || Object.keys(v.rename ?? {}).length > 0, {
        message: 'Send diagram (the whole new text), or add, remove or rename',
    })
    .refine((v) => v.diagram === undefined || (v.add === undefined && v.remove === undefined && v.rename === undefined), {
        message: 'Send diagram on its own, or add / remove / rename without it',
    });

/** POST /api/agent/docs/:id/canvas/:canvasId {diagram} | {add?, remove?, rename?} → { id, canvasId, editId, canvases: [report] } */
export const updateCanvas = handler(async (req, res) => {
    if (req.body?.drawing !== undefined) {
        const id = param(req, 'canvasId');
        const target = id === 'new' ? id : parse(zCanvasId, id);
        ok(res, await drawForAgent(agentActor(req), param(req, 'id'), target, parse(inkRequest, req.body)));
        return;
    }
    const input = parse(updateCanvasSchema, req.body);
    const canvasId = parse(zCanvasId, param(req, 'canvasId'));
    ok(res, await updateCanvasForAgent(agentActor(req), param(req, 'id'), canvasId, input));
});

const previewSchema = z.object({
    canvasId: zCanvasId.optional(),
    theme: z.enum(['light', 'dark']).optional(),
});

/** GET /api/agent/docs/:id/preview?canvasId=&theme= → { canvasId, width, height, png (Base64), report } */
export const previewCanvas = handler(async (req, res) => {
    const { canvasId, theme } = parse(previewSchema, req.query);
    ok(res, await previewCanvasForAgent(requireUser(req).id, param(req, 'id'), canvasId, theme));
});

// ─── Edits (Home: "From your agent") ───────────────────────────────────

const editsSchema = z.object({
    since: z.iso.datetime({ offset: true }).optional(),
    unseen: queryFlag.optional(),
    limit: z.coerce.number().int().min(1).max(EDITS_LIMIT_MAX).optional(),
    /** §12.3: this app's own changes only (a token's). */
    mine: queryFlag.optional(),
});

/** GET /api/agent/edits?since=&unseen=&limit= → [{ id, kind, agentName, summary, docId, entityId, createdAt, seenAt, undoneAt, canUndo }] */
export const listEdits = handler(async (req, res) => {
    const { since, unseen, limit, mine } = parse(editsSchema, req.query);
    const tokenId = mine && req.auth?.via === 'token' ? req.auth.tokenId : undefined;
    ok(res, await listAgentEdits(requireUser(req).id, { since: since ? new Date(since) : undefined, unseen, limit, tokenId }));
});

const seenSchema = z.object({ ids: z.array(zId).min(1).max(200) });

/** POST /api/agent/edits/seen {ids} → { updated } (cookie only) */
export const markSeen = handler(async (req, res) => {
    const { ids } = parse(seenSchema, req.body);
    ok(res, await markAgentEditsSeen(requireUser(req).id, ids));
});

/** POST /api/agent/edits/:id/undo → the edit, with undoneAt (cookie only) */
export const undoEdit = handler(async (req, res) => {
    ok(res, await undoAgentEdit(requireUser(req).id, param(req, 'id')));
});

/** POST /api/agent/edits/:id/take-back → the edit, undone, with undoneBy (undo_edit: the app's own change only). */
export const takeBackEdit = handler(async (req, res) => {
    ok(res, await takeBackAgentEdit(agentActor(req), param(req, 'id')));
});

/**
 * The editor's Markdown paste: Markdown (from a terminal, an AI chat, a .md file) → the doc's blocks,
 * using the same dialect agents write (callouts, toggles, fenced code, mermaid, canvases: their
 * diagrams laid out, each board in its block's data for the browser to absorb). Cookie only.
 */
const markdownBody = z.object({ markdown: z.string().max(200_000), as: z.enum(['tiptap', 'blocks']).optional() });
/**
 * POST /api/agent/markdown { markdown, as? } (cookie only): pasted Markdown in the server's dialect.
 * as "blocks" (the new editor): { blocks, boards } (canvases with fresh ids, their boards by id);
 * else the old editor's JSON: { content }.
 */
export const markdownToBlocksHandler = handler(async (req, res) => {
    requireUser(req);
    const { markdown, as } = parse(markdownBody, req.body);
    if (as === 'blocks') {
        const parsed = await markdownToEditorBlocks(markdown, {}, { checkMermaid: false });
        const { blocks, boards } = renameCanvases(parsed.blocks, parsed.boards, new Set());
        return ok(res, { blocks, boards: Object.fromEntries(boards) });
    }
    const json = markdownToDocJson(markdown);
    await resolveDiagrams(json, { checkMermaid: false });
    ok(res, { content: json.content ?? [] });
});
