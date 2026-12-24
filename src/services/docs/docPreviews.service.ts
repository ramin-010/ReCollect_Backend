// A doc in miniature: the start of its real page (headings, words, lists, code, boards), small enough to send for a
// whole library at once (GET /api/docs/previews), and a drawing's stored picture (GET /api/docs/:id/drawing/:canvasId).
//
// A preview is read from the doc's state, which takes tens of milliseconds a doc, so each is kept in memory until the
// doc changes (its updatedAt), and a first pass over many docs lets other requests in between them.
import * as Y from 'yjs';
import type { JSONContent } from '@tiptap/core';
import { prisma } from '../../db/prisma';
import { accessibleDocWhere } from './docPermissions';
import { absoluteBoxes, boardBounds, coerceBoard } from './canvas';
import { yjsStateToDocJson } from './docContent';
import { stateUpdate, type DocState } from './docState';
import { nodePlainText } from './markdown/docMarkdown';
import { inkSnapshot } from '../agent/agentDrawing.service';

export interface PreviewBoard {
    w: number;
    h: number;
    nodes: Array<{ x: number; y: number; w: number; h: number; shape: string; text: string }>;
    /** Each arrow as the points it runs through. */
    edges: Array<Array<[number, number]>>;
}

export type PreviewBlock =
    | { t: 'h'; level: number; text: string }
    | { t: 'p' | 'quote' | 'callout' | 'toggle'; text: string }
    | { t: 'list'; kind: 'bullet' | 'number' | 'check'; items: string[] }
    | { t: 'code'; lines: string[] }
    | { t: 'diagram' }
    | { t: 'board'; board: PreviewBoard; id?: string }
    /** A notebook drawing: its picture is GET /api/docs/:id/drawing/:canvasId (rev names the version). */
    | { t: 'drawing'; id: string; rev: string }
    | { t: 'img'; src: string }
    | { t: 'table'; rows: string[][] }
    | { t: 'hr' };

/** What fits a page's first screen. */
const MAX_BLOCKS = 14;
const MAX_CHARS = 1100;
const BLOCK_CHARS = 280;
const BOARD_NODES = 40;
const KEPT = 2000;

const cut = (s: string, n: number) => {
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) : t;
};
const wordsOf = (node: JSONContent): string => cut(nodePlainText(node), BLOCK_CHARS);

/** A board as boxes and lines from (0, 0); null when it is empty. */
export function previewBoard(data: unknown): PreviewBoard | null {
    const board = coerceBoard(data);
    if (board.nodes.length === 0) return null;
    const boxes = absoluteBoxes(board.nodes);
    const all = boardBounds(board.nodes);
    const at = (x: number, y: number): [number, number] => [Math.round(x - all.x), Math.round(y - all.y)];
    const nodes = board.nodes.slice(0, BOARD_NODES).map((n) => {
        const b = boxes.get(n.id)!;
        const [x, y] = at(b.x, b.y);
        return { x, y, w: Math.round(b.w), h: Math.round(b.h), shape: n.shape, text: cut(n.text, 40) };
    });
    const edges = board.edges.slice(0, BOARD_NODES * 2).flatMap((e) => {
        if (e.route) return [e.route.points.map(([x, y]) => at(x, y))];
        const a = boxes.get(e.from), b = boxes.get(e.to);
        if (!a || !b) return [];
        return [[at(a.x + a.w / 2, a.y + a.h / 2), at(b.x + b.w / 2, b.y + b.h / 2)]];
    });
    return { w: Math.round(all.w), h: Math.round(all.h), nodes, edges };
}

/** The first blocks of a doc, in its order; a heading that only says the title again is left out. */
export function previewOf(content: readonly JSONContent[], title: string): PreviewBlock[] {
    const out: PreviewBlock[] = [];
    let chars = 0;
    for (const node of content) {
        if (out.length >= MAX_BLOCKS || chars >= MAX_CHARS) break;
        let block: PreviewBlock | null = null;
        const kids = node.content ?? [];
        switch (node.type) {
            case 'heading': {
                const text = wordsOf(node);
                if (text && !(out.length === 0 && text.toLowerCase() === title.trim().toLowerCase())) block = { t: 'h', level: Number(node.attrs?.['level'] ?? 2), text };
                break;
            }
            case 'bulletList':
            case 'orderedList':
            case 'taskList': {
                const items = kids.slice(0, 5).map((li) => cut(nodePlainText(li.content?.[0] ?? li), 120)).filter(Boolean);
                if (items.length > 0) block = { t: 'list', kind: node.type === 'bulletList' ? 'bullet' : node.type === 'orderedList' ? 'number' : 'check', items };
                break;
            }
            case 'codeBlock': {
                if (node.attrs?.['language'] === 'mermaid') block = { t: 'diagram' };
                else {
                    const lines = kids.map((k) => k.text ?? '').join('').split('\n').slice(0, 7).map((l) => l.slice(0, 70));
                    if (lines.some((l) => l.trim())) block = { t: 'code', lines };
                }
                break;
            }
            case 'canvas': {
                const board = previewBoard(node.attrs?.['data']);
                if (board) block = { t: 'board', board, id: String(node.attrs?.['canvasId'] ?? '') };
                break;
            }
            case 'image':
            case 'resizableImage': {
                const src = String(node.attrs?.['src'] ?? '');
                if (/^https?:\/\//.test(src)) block = { t: 'img', src };
                break;
            }
            case 'details': {
                const text = wordsOf(kids[0] ?? node);
                if (text) block = { t: 'toggle', text };
                break;
            }
            case 'table': {
                const rows = kids.slice(0, 4).map((r) => (r.content ?? []).slice(0, 4).map((c) => cut(nodePlainText(c), 30)));
                if (rows.length > 0) block = { t: 'table', rows };
                break;
            }
            case 'horizontalRule':
                if (out.length > 0) block = { t: 'hr' };
                break;
            default: {
                const text = wordsOf(node);
                if (text) block = { t: node.type === 'blockquote' ? 'quote' : node.type === 'callout' ? 'callout' : 'p', text };
            }
        }
        if (!block) continue;
        out.push(block);
        chars += 'text' in block ? block.text.length : block.t === 'list' ? block.items.join('').length : 120;
    }
    // A doc's first board is what it is remembered by: it comes along from further down too.
    if (!out.some((b) => b.t === 'board')) {
        for (const node of content) {
            const board = node.type === 'canvas' ? previewBoard(node.attrs?.['data']) : null;
            if (!board) continue;
            out.push({ t: 'board', board, id: String(node.attrs?.['canvasId'] ?? '') });
            break;
        }
    }
    return out;
}

/** A board he drew by hand (the notebook) shows as its drawing, not as the boxes it stands for in text. */
function withDrawings(blocks: PreviewBlock[], state: DocState): PreviewBlock[] {
    if (!blocks.some((b) => b.t === 'board')) return blocks;
    const ydoc = new Y.Doc();
    try {
        Y.applyUpdate(ydoc, stateUpdate(state));
        return blocks.map((b): PreviewBlock => {
            const drawn = b.t === 'board' && b.id && ydoc.share.has(`canvas:${b.id}:drawing`) ? inkSnapshot(ydoc, b.id) : undefined;
            return b.t === 'board' && b.id && drawn?.dark ? { t: 'drawing', id: b.id, rev: String(drawn.revision) } : b;
        });
    } finally {
        ydoc.destroy();
    }
}

/** A drawing's stored picture in one theme (PNG); null: no such drawing, or not theirs to open. */
export async function drawingPicture(userId: string, docId: string, canvasId: string, theme: 'light' | 'dark'): Promise<Buffer | null> {
    const doc = await prisma.doc.findFirst({ where: { AND: [{ id: docId }, accessibleDocWhere(userId)] }, select: { yjsState: true } });
    if (!doc?.yjsState) return null;
    const ydoc = new Y.Doc();
    try {
        Y.applyUpdate(ydoc, stateUpdate(doc.yjsState as DocState));
        const png = ydoc.share.has(`canvas:${canvasId}:drawing`) ? inkSnapshot(ydoc, canvasId)?.[theme] : undefined;
        const mark = 'data:image/png;base64,';
        return png?.startsWith(mark) ? Buffer.from(png.slice(mark.length), 'base64') : null;
    } finally {
        ydoc.destroy();
    }
}

/** docId → its preview and the doc's updatedAt it was read at. */
const kept = new Map<string, { at: number; blocks: PreviewBlock[] }>();

/** The previews of every doc the user can open (not the trash), by doc id. */
export async function docPreviews(userId: string): Promise<Record<string, PreviewBlock[]>> {
    const docs = await prisma.doc.findMany({
        where: { AND: [accessibleDocWhere(userId), { isArchived: false, trashedAt: null }] },
        select: { id: true, title: true, updatedAt: true },
        orderBy: { updatedAt: 'desc' },
        take: 500,
    });
    const out: Record<string, PreviewBlock[]> = {};
    for (const d of docs) {
        const at = d.updatedAt.getTime();
        let have = kept.get(d.id);
        if (!have || have.at !== at) {
            const row = await prisma.doc.findUnique({ where: { id: d.id }, select: { yjsState: true } });
            let blocks: PreviewBlock[] = [];
            try {
                if (row?.yjsState) blocks = withDrawings(previewOf(yjsStateToDocJson(row.yjsState as DocState).content as JSONContent[], d.title), row.yjsState as DocState);
            } catch (err) {
                console.error(`[docs] no preview for ${d.id}:`, err);
            }
            have = { at, blocks };
            if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
            kept.set(d.id, have);
            await new Promise((r) => setImmediate(r));
        }
        out[d.id] = have.blocks;
    }
    return out;
}
