// The record (SYNC_SPINE_SPEC 1.2): one WorkSession per piece of work, written by an agent
// (`checkpoint`, again and again under one key), a Claude Code hook (`cc_<session>`), or by hand;
// projects (where build sessions belong); weak spots (study chats → Recall, and Recall → chats).
//
//   upsertSessionByKey   PUT    /api/sessions/by-key/:key   sessions:write (or the app)
//   createSession        POST   /api/sessions               the app (a manual entry)
//   listSessions         GET    /api/sessions?days=&kind=&project=&subject=
//   updateSession        PATCH  /api/sessions/:id           the app
//   deleteSession        DELETE /api/sessions/:id           the app
//   listProjects / updateProject   GET /api/projects · PATCH /api/projects/:id
//   setChatKindByKey     PATCH  /api/sessions/by-key/:key/kind   what a chat is (set_chat)
//   folderRules / setFolderByKey   GET /api/projects/rules · PUT /api/projects/by-key/:key (set_folder)
//
// PERSONAL_OFFICE_PLAN (11-23): a folder (project) is personal, study or work. A new folder takes the PC's hint
// (`projectKind`, from the hook's rule), a folder the server knows keeps its own kind (the app's choice). A session
// takes its folder's area (work or personal); a study folder's hook sessions are study, not build; a work folder's
// sessions carry no commit subjects and are titled by the folder. Changing a folder's kind moves its past with it.
//
// EASY_SETUP_PLAN (11-23): the chat decides, the folder is only its default. A chat (one session) is Personal, Study
// or Work (lens.ts: chatKindOf); the app's session row, their own words in the chat (/study, set_chat by "user"), or
// the agent (set_chat by "agent", said in one line) can say what it is, and the more trusted choice wins
// (WorkSession.kindSetBy). A folder's change moves only the chats that follow it. A folder also says what is logged
// there (Project.tracking: everything, the time only, off), and whether anyone has decided what it is yet
// (Project.kindSetBy: a new folder asks once).
//
// Session writes are not AgentEdit rows: the list is their log (each row says who wrote it, and
// the user can change or delete any). A topic change a token's session asks for goes through the path
// update and IS logged (topic_update, undoable), only when it changes something.
import { randomInt } from 'node:crypto';
import { Prisma, type FolderTracking, type KindSetBy, type NewFolders, type PracticeOutcome, type ProjectKind, type SessionArea, type SessionKind, type SessionSource, type TopicStatus, type WeakSpotSource } from '@prisma/client';
import { prisma, type DbClient } from '../../db/prisma';
import { addDays, dayOf, startOfDay, type DayString } from '../learning';
import { LearningHttpError, badRequest, notFound } from '../learning/http';
import { alongside, cleanSpans, clockMinutes, clockMinutesBy, storedSpans, type Span } from '../learning/spans';
import { fromDbDay, loadLearningContext, toDbDay } from './common';
import { pathPlaces, readPath, updateTopicOnPath, type PathTopicJson } from './path.service';
import { quoted, recordAgentEdit, type AgentActor } from '../agent/agentEditLog';
import { rememberNotes, type NoteInput } from '../buddy/memory.service';
import { poke } from '../scheduler/scheduler';
import { areaOfKind, chatKindData, chatKindOf, inLens, mayReset, sessionsOf, trackingOf, type ChatKind, type Lens } from './lens';

export const SESSION_KINDS = ['study', 'practice', 'build', 'review'] as const satisfies readonly SessionKind[];
export const PRACTICE_OUTCOMES = ['alone', 'hints', 'after_answer'] as const satisfies readonly PracticeOutcome[];
export const SESSION_KEY_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
export const SESSION_TITLE_MAX = 200;
export const WEAK_SPOT_MAX_CHARS = 160;
export const WEAK_SPOTS_PER_WRITE = 10;
export const MINUTES_MAX = 1440;
/** What a session keeps of its free text (ECOSYSTEM_AUDIT_PLAN rule 1: the door takes more, the room cuts, the answer's
 *  `cut` names what was cut). The MCP package mirrors these in mcp/src/limits.ts (tests/unit/limits-parity.test.ts). */
export const PROJECT_NAME_MAX = 120;
export const BRANCH_MAX = 120;
export const COMMIT_MAX = 200;
export const COMMITS_KEPT = 10;
export const PROBLEM_MAX = 200;
export const URL_MAX = 500;
export const NEXT_STEP_MAX = 300;
/** What a checkpoint may say it learned about the user at once (the buddy's notes). */
export const LEARNED_PER_WRITE = 3;
/**
 * A chat's checkpoint without minutes (LOOP_COMPLETE_SPEC S1.1 #5): the first write counts the time
 * since the key's start, up to FIRST_WRITE_CAP_MIN; each later write adds the time since the row's
 * last write, up to GAP_CAP_MIN, so a chat left open over lunch doesn't log hours.
 */
export const FIRST_WRITE_CAP_MIN = 45;
export const GAP_CAP_MIN = 30;
const LIST_LIMIT = 300;

// ─── Keys ──────────────────────────────────────────────────────────────

/**
 * A fresh session key for a chat: "s_" + the start second (base 36, 7 characters) + 5 random
 * characters. The key carries its start, so the first checkpoint knows how long the chat has run.
 */
export function newSessionKey(now: Date = new Date()): string {
    const seconds = Math.floor(now.getTime() / 1000).toString(36).padStart(7, '0').slice(-7);
    let rand = '';
    for (let i = 0; i < 5; i++) rand += randomInt(36).toString(36);
    return `s_${seconds}${rand}`;
}

/** The start a chat key carries, when it is believable (the last day, not the future). */
export function keyStartedAt(key: string, now: Date): Date | null {
    const m = /^s_([0-9a-z]{7})[0-9a-z]{5}$/.exec(key);
    if (!m) return null;
    const at = new Date(parseInt(m[1]!, 36) * 1000);
    const age = now.getTime() - at.getTime();
    return age >= -5 * 60_000 && age <= 24 * 3600_000 ? at : null;
}

/**
 * A chat's row for a later day (11-26): `<key>:dYYYYMMDD`. A key that is already a day's row is taken back to the chat's
 * own key first, and the chat's part is cut so the whole stays within the 80 characters a key may have.
 */
export function dayKey(key: string, day: DayString): string {
    const chat = key.replace(/:d\d{8}$/, '');
    return `${chat.slice(0, 80 - 10)}:d${day.replace(/-/g, '')}`;
}

/** lower case, single spaces: one weak spot per text and topic. */
export const weakSpotKey = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, WEAK_SPOT_MAX_CHARS);
const cleanText = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);
const projectKey = (name: string): string => name.replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 100);

// ─── JSON ──────────────────────────────────────────────────────────────

export interface SessionJson {
    _id: string;
    key: string | null;
    kind: SessionKind;
    day: DayString;
    startedAt: string;
    endedAt: string | null;
    minutes: number | null;
    subject: { _id: string; name: string; color: string | null } | null;
    topic: { _id: string; title: string } | null;
    project: { _id: string; key: string; name: string } | null;
    title: string;
    score: { done: number; total: number } | null;
    outcome: PracticeOutcome | null;
    problem: string | null;
    url: string | null;
    nextStep: string | null;
    details: unknown;
    source: SessionSource;
    agentName: string | null;
    /** PERSONAL_OFFICE_PLAN: personal or work (its folder's, unless someone said what this chat is). */
    area: SessionArea;
    /** EASY_SETUP_PLAN §7: what the chat is (Personal, Study, Work), and who said so (`folder`: it follows its folder). */
    chatKind: ChatKind;
    kindSetBy: KindSetBy;
    /** TIME_TRUTH_PLAN: when the time happened (null: one span of `minutes` ending at `endedAt`), and who keeps it. */
    spans: Span[] | null;
    timedBy: SessionSource | null;
    createdAt: string;
    updatedAt: string;
}

const SESSION_INCLUDE = {
    subject: { select: { id: true, name: true, color: true } },
    topic: { select: { id: true, title: true, doc: { select: { title: true } } } },
    project: { select: { id: true, key: true, name: true } },
} as const;
type SessionRow = Prisma.WorkSessionGetPayload<{ include: typeof SESSION_INCLUDE }>;

export function serializeSession(r: SessionRow): SessionJson {
    return {
        _id: r.id,
        key: r.key,
        kind: r.kind,
        day: fromDbDay(r.day),
        startedAt: r.startedAt.toISOString(),
        endedAt: r.endedAt?.toISOString() ?? null,
        minutes: r.minutes,
        subject: r.subject ? { _id: r.subject.id, name: r.subject.name, color: r.subject.color } : null,
        topic: r.topic ? { _id: r.topic.id, title: r.topic.doc?.title || r.topic.title } : null,
        project: r.project ? { _id: r.project.id, key: r.project.key, name: r.project.name } : null,
        title: r.title,
        score: r.scoreDone !== null && r.scoreTotal !== null ? { done: r.scoreDone, total: r.scoreTotal } : null,
        outcome: r.outcome,
        problem: r.problem,
        url: r.url,
        nextStep: r.nextStep,
        details: r.details ?? null,
        source: r.source,
        agentName: r.agentName,
        area: r.area,
        chatKind: chatKindOf(r),
        kindSetBy: r.kindSetBy,
        spans: storedSpans(r.spans),
        timedBy: r.timedBy,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
    };
}

export interface WeakSpotJson {
    _id: string;
    text: string;
    source: WeakSpotSource;
    createdAt: string;
}

const weakSpotJson = (w: { id: string; text: string; source: WeakSpotSource; createdAt: Date }): WeakSpotJson => ({
    _id: w.id,
    text: w.text,
    source: w.source,
    createdAt: w.createdAt.toISOString(),
});

// ─── Weak spots ────────────────────────────────────────────────────────

export interface WeakSpotScope {
    topicId: string | null;
    subjectId: string | null;
}

/** Open these weak spots on a topic (else its subject); one already there opens again. */
export async function openWeakSpots(
    db: DbClient,
    userId: string,
    scope: WeakSpotScope,
    texts: readonly string[],
    meta: { sessionId?: string | null; source: WeakSpotSource }
): Promise<void> {
    for (const raw of texts) {
        const text = cleanText(raw, WEAK_SPOT_MAX_CHARS);
        if (!text) continue;
        const textKey = weakSpotKey(text);
        const where = scope.topicId ? { userId, topicId: scope.topicId, textKey } : { userId, topicId: null, subjectId: scope.subjectId, textKey };
        const found = await db.weakSpot.findFirst({ where, select: { id: true } });
        if (found) {
            await db.weakSpot.update({ where: { id: found.id }, data: { status: 'open', clearedAt: null, text }, select: { id: true } });
        } else {
            await db.weakSpot.create({
                data: { userId, topicId: scope.topicId, subjectId: scope.topicId ? null : scope.subjectId, text, textKey, source: meta.source, sessionId: meta.sessionId ?? null },
                select: { id: true },
            });
        }
    }
}

/** Clear weak spots by id (any of the user's) or by text (on this topic, else subject). */
export async function clearWeakSpots(db: DbClient, userId: string, scope: WeakSpotScope, items: readonly string[], now: Date): Promise<number> {
    let cleared = 0;
    for (const item of items) {
        const byId = await db.weakSpot.updateMany({ where: { id: item.trim(), userId, status: 'open' }, data: { status: 'cleared', clearedAt: now } });
        if (byId.count > 0) {
            cleared += byId.count;
            continue;
        }
        const textKey = weakSpotKey(item);
        if (!textKey || (!scope.topicId && !scope.subjectId)) continue;
        const where = scope.topicId ? { userId, topicId: scope.topicId, textKey, status: 'open' as const } : { userId, topicId: null, subjectId: scope.subjectId, textKey, status: 'open' as const };
        cleared += (await db.weakSpot.updateMany({ where, data: { status: 'cleared', clearedAt: now } })).count;
    }
    return cleared;
}

/** The open weak spots of these topics, oldest first. */
export async function openWeakSpotsOf(userId: string, topicIds: readonly string[], db: DbClient = prisma): Promise<Map<string, WeakSpotJson[]>> {
    const out = new Map<string, WeakSpotJson[]>();
    if (topicIds.length === 0) return out;
    const rows = await db.weakSpot.findMany({
        where: { userId, status: 'open', topicId: { in: [...topicIds] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, text: true, source: true, createdAt: true, topicId: true },
    });
    for (const r of rows) out.set(r.topicId!, [...(out.get(r.topicId!) ?? []), weakSpotJson(r)]);
    return out;
}

// ─── Projects ──────────────────────────────────────────────────────────

const PROJECT_FIELDS = { id: true, key: true, name: true, kind: true } as const;
type ProjectRef = { id: string; key: string; name: string; kind: ProjectKind };
const PROJECT_DECIDED = { ...PROJECT_FIELDS, kindSetBy: true } as const;

/**
 * A project by key or name (case-insensitive), made when there is none: a new one takes `kindIfNew` (the PC's hint
 * for a folder the server has never seen: decided by the PC), else personal, not decided yet (a new folder asks once).
 * A known one keeps its kind (the app's choice wins).
 */
async function findOrMakeProject(db: DbClient, userId: string, nameOrKey: string, kindIfNew?: ProjectKind): Promise<ProjectRef> {
    const name = cleanText(nameOrKey, PROJECT_NAME_MAX);
    if (!name) throw badRequest('project is empty');
    const key = projectKey(name);
    const found =
        (await db.project.findUnique({ where: { userId_key: { userId, key } }, select: PROJECT_DECIDED })) ??
        (await db.project.findFirst({ where: { userId, name: { equals: name, mode: 'insensitive' } }, select: PROJECT_DECIDED }));
    if (found && found.kindSetBy === null && kindIfNew) {
        // A folder nobody decided (a chat's checkpoint made it) takes the PC's first guess, as a new one would; its past
        // moves with it (EASY_SETUP_PLAN).
        await db.project.update({ where: { id: found.id }, data: { kind: kindIfNew, kindSetBy: 'pc' }, select: { id: true } });
        if (kindIfNew !== found.kind) await moveFolderPast(db, userId, found, found.kind, kindIfNew);
        return { id: found.id, key: found.key, name: found.name, kind: kindIfNew };
    }
    if (found) return { id: found.id, key: found.key, name: found.name, kind: found.kind };
    try {
        return await db.project.create({ data: { userId, key, name, kind: kindIfNew ?? 'personal', kindSetBy: kindIfNew ? 'pc' : null }, select: PROJECT_FIELDS });
    } catch (err) {
        // Made at the same moment by another write.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            return db.project.findUniqueOrThrow({ where: { userId_key: { userId, key } }, select: PROJECT_FIELDS });
        }
        throw err;
    }
}


// ─── Writes ────────────────────────────────────────────────────────────

/** Who writes: the app (a cookie), or an agent token (a chat or a hook). */
export interface SessionWriter {
    userId: string;
    /** The agent of a token request; null for the app. */
    actor: AgentActor | null;
}

export interface SessionInput {
    kind?: SessionKind | undefined;
    /** The kind only when the row is new (a hook never overwrites a chat's kind). */
    kindIfNew?: SessionKind | undefined;
    title?: string | undefined;
    /**
     * A title only when the row has none worth keeping (the hook's first prompt): used for a new row
     * without a commit, or to replace a placeholder ("Session", "Worked on <project>").
     */
    titleIfNew?: string | undefined;
    minutes?: number | null | undefined;
    startedAt?: string | undefined;
    endedAt?: string | null | undefined;
    subjectId?: string | null | undefined;
    topicId?: string | null | undefined;
    /** A project's key or name: found, or made. null unlinks. */
    project?: string | null | undefined;
    /** The PC's hint for a folder the server has never seen (the hook's rule): its kind when it is made. */
    projectKind?: ProjectKind | undefined;
    score?: { done: number; total: number } | null | undefined;
    outcome?: PracticeOutcome | null | undefined;
    problem?: string | null | undefined;
    url?: string | null | undefined;
    nextStep?: string | null | undefined;
    details?: { branch?: string | undefined; commits?: string[] | undefined } | null | undefined;
    weakSpots?: string[] | undefined;
    cleared?: string[] | undefined;
    topicStatus?: TopicStatus | undefined;
    /** Tokens only: 'hook' for a Claude Code hook; else an agent. */
    source?: 'agent' | 'hook' | undefined;
    /** Notes about the user for the buddy (BUDDY_MEMORY_PLAN §3.1 B), tagged with the session's project and subject. */
    learned?: NoteInput[] | undefined;
    /** EASY_SETUP_PLAN §7: what this chat is (a part of a chat the hook split, or a chat set_chat marked before its first checkpoint). */
    chatKind?: ChatKind | undefined;
    /** Who said what the chat is: the agent, or the user themselves (their words, /study). */
    kindBy?: 'agent' | 'chat' | undefined;
    /** TIME_TRUTH_PLAN: when the time happened, [[fromSec, toSec], ...] (the hook). */
    spans?: Array<[number, number]> | undefined;
    /** TIME_TRUTH_PLAN: the day on the client's clock this row is for (the hook): the server picks that day's row. */
    localDay?: string | undefined;
}

export interface SessionWriteResult {
    session: SessionJson;
    /** The topic's line on its path, when the session names a topic. */
    topic: PathTopicJson | null;
    /** The open weak spots of the session's topic (else subject), after this write. */
    weakSpots: WeakSpotJson[];
    /** The id of the topic_update edit a topic change made (Undo), when there was one. */
    topicEditId: string | null;
    /** What became of `learned`: new memories, ones seen again, ones skipped (marked wrong, empty); null when none were sent. */
    learned: { saved: number; seen: number; skipped: number; paused: boolean } | null;
    /**
     * TOOL_ACCESS_PLAN §12.5: a chat that went on into a new day wrote this day's own row; the day the chat began keeps
     * its minutes. Null on the chat's first day.
     */
    dayPart: { day: DayString; began: DayString; beganMinutes: number | null } | null;
    /**
     * TOOL_ACCESS_PLAN §13.1: the topic's next step an earlier session set, when this write sent none (the agent is asked
     * to send the new one, or "" when it is done). Null otherwise.
     */
    staleStep: string | null;
    /** ECOSYSTEM_AUDIT_PLAN rule 1: the fields this write sent longer (or more) than a session keeps, cut to fit. */
    cut: string[];
}

function checkScore(score: SessionInput['score']): { scoreDone: number | null; scoreTotal: number | null } | undefined {
    if (score === undefined) return undefined;
    if (score === null) return { scoreDone: null, scoreTotal: null };
    if (!Number.isInteger(score.done) || !Number.isInteger(score.total) || score.total < 1 || score.total > 100 || score.done < 0 || score.done > score.total) {
        throw badRequest('score needs done and total: whole numbers, 0 ≤ done ≤ total ≤ 100');
    }
    return { scoreDone: score.done, scoreTotal: score.total };
}

const longer = (text: string | null | undefined, max: number): boolean => typeof text === 'string' && text.replace(/\s+/g, ' ').trim().length > max;

/** The free-text fields of a write that a session keeps shorter than sent (the answer's `cut`). */
export function cutFields(input: SessionInput): string[] {
    const cut: string[] = [];
    if (longer(input.title, SESSION_TITLE_MAX)) cut.push('title');
    if (longer(input.titleIfNew, SESSION_TITLE_MAX)) cut.push('titleIfNew');
    if (longer(input.problem, PROBLEM_MAX)) cut.push('problem');
    if (typeof input.url === 'string' && input.url.trim().length > URL_MAX) cut.push('url');
    if (longer(input.nextStep, NEXT_STEP_MAX)) cut.push('nextStep');
    if (longer(input.project, PROJECT_NAME_MAX)) cut.push('project');
    if (longer(input.details?.branch, BRANCH_MAX)) cut.push('details.branch');
    const commits = input.details?.commits ?? [];
    if (commits.some((c) => longer(c, COMMIT_MAX))) cut.push('details.commits (each kept to 200 characters)');
    if (commits.filter(Boolean).length > COMMITS_KEPT) cut.push(`details.commits (the first ${COMMITS_KEPT} kept)`);
    if ((input.weakSpots ?? []).some((w) => longer(w, WEAK_SPOT_MAX_CHARS))) cut.push('weakSpots');
    if ((input.cleared ?? []).some((w) => longer(w, WEAK_SPOT_MAX_CHARS))) cut.push('cleared');
    return cut;
}

function checkDetails(details: SessionInput['details']): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
    if (details === undefined) return undefined;
    if (details === null) return Prisma.DbNull;
    const branch = typeof details.branch === 'string' ? cleanText(details.branch, BRANCH_MAX) : undefined;
    const commits = (details.commits ?? []).map((c) => cleanText(String(c), COMMIT_MAX)).filter(Boolean).slice(0, COMMITS_KEPT);
    return { ...(branch ? { branch } : {}), commits };
}

const validDate = (iso: string | undefined | null): Date | null => {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * The kind of a new row that names none and has no `kindIfNew` (LOOP_COMPLETE_SPEC S1.1 #3):
 * practice when it has an outcome or a problem; study when it names a topic, a subject, a score or
 * weak spots; build when it names a project or is a Claude Code session (`cc_` key); else study.
 */
export function inferKind(key: string, input: Pick<SessionInput, 'outcome' | 'problem' | 'topicId' | 'subjectId' | 'score' | 'weakSpots' | 'project'>): SessionKind {
    if (input.outcome || input.problem) return 'practice';
    if (input.topicId || input.subjectId || input.score || input.weakSpots?.length) return 'study';
    if (input.project || key.startsWith('cc_') || key.startsWith('ag_')) return 'build';
    return 'study';
}

/**
 * TIME_TRUTH_PLAN stage 3: the day a hook's write is for: the day it names, when that is within a day of its start in
 * the user's zone (a PC on another clock files by its own day); else the start's day; null when it names none (an
 * older hook: its rows never roll).
 */
export function hookDay(input: Pick<SessionInput, 'localDay' | 'startedAt'>, tz: string): DayString | null {
    if (!input.localDay || !/^\d{4}-\d{2}-\d{2}$/.test(input.localDay)) return null;
    const start = validDate(input.startedAt);
    if (!start) return input.localDay as DayString;
    const startDay = dayOf(start, tz);
    return Math.abs(Date.parse(`${input.localDay}T00:00:00Z`) - Date.parse(`${startDay}T00:00:00Z`)) <= 86_400_000 ? (input.localDay as DayString) : startDay;
}

/** A checkpoint's minutes when it sends none (S1.1 #5): see FIRST_WRITE_CAP_MIN. */
export function estimateMinutes(existing: { minutes: number | null; updatedAt: Date } | null, startedAt: Date, now: Date): number {
    const since = (from: Date) => Math.round((now.getTime() - from.getTime()) / 60_000);
    if (!existing) return Math.min(FIRST_WRITE_CAP_MIN, Math.max(1, since(startedAt)));
    return Math.min(MINUTES_MAX, (existing.minutes ?? 0) + Math.min(GAP_CAP_MIN, Math.max(0, since(existing.updatedAt))));
}

export const URL_RE = /^https?:\/\/\S+$/i;

/** The topic and subject a write names (owned, live), checked against each other. */
async function resolveFiling(userId: string, input: Pick<SessionInput, 'topicId' | 'subjectId'>) {
    let topic: { id: string; subjectId: string; status: TopicStatus; nextStep: string | null } | null = null;
    if (input.topicId) {
        topic = await prisma.topic.findFirst({ where: { id: input.topicId, userId, isArchived: false }, select: { id: true, subjectId: true, status: true, nextStep: true } });
        if (!topic) throw badRequest(`No topic with id ${input.topicId} (get_path shows them)`, 'UNKNOWN_TOPIC');
    }
    let subjectId: string | null | undefined = input.subjectId;
    if (subjectId) {
        const owned = await prisma.subject.findFirst({ where: { id: subjectId, userId }, select: { id: true } });
        if (!owned) throw badRequest(`No subject with id ${subjectId}`, 'UNKNOWN_SUBJECT');
        if (topic && topic.subjectId !== subjectId) throw badRequest(`Topic ${topic.id} is not in that subject`, 'TOPIC_SUBJECT_MISMATCH');
    }
    if (topic && subjectId === undefined) subjectId = topic.subjectId;
    return { topic, subjectId };
}

/**
 * PUT /api/sessions/by-key/:key: make or change the session with this key. Fields sent replace,
 * fields left out stay. A new row without a kind is `study`. Everything is checked before anything
 * is written. Answers the session, its topic's path line and the open weak spots there.
 */
export async function upsertSessionByKey(writer: SessionWriter, key: string, input: SessionInput, now: Date = new Date()): Promise<SessionWriteResult> {
    if (!SESSION_KEY_RE.test(key)) throw badRequest('A session key is 1 to 80 letters, digits, _ . : or -', 'BAD_KEY');
    const { userId } = writer;
    const ctx = await loadLearningContext(userId, now);
    const filing = await resolveFiling(userId, input);
    const score = checkScore(input.score);
    const details = checkDetails(input.details);
    if (input.minutes !== undefined && input.minutes !== null && (!Number.isInteger(input.minutes) || input.minutes < 0)) {
        throw badRequest(`minutes is a whole number from 0 to ${MINUTES_MAX}`);
    }
    const cut = cutFields(input);
    if (input.minutes !== undefined && input.minutes !== null && input.minutes > MINUTES_MAX) {
        // ECOSYSTEM_AUDIT_PLAN rule 1: the hook cannot ask anyone, so its minutes are clamped, never refused (a refusal
        // was retried at every start, forever, and the session was never logged: 11-17 and 11-27).
        if (input.source !== 'hook') throw badRequest(`minutes is a whole number from 0 to ${MINUTES_MAX}`);
        input = { ...input, minutes: MINUTES_MAX };
        cut.push('minutes');
    }
    if (input.weakSpots && input.weakSpots.length > WEAK_SPOTS_PER_WRITE) throw badRequest(`At most ${WEAK_SPOTS_PER_WRITE} weak spots at once`);
    if (input.url && !URL_RE.test(input.url.trim())) throw badRequest('url must start with http:// or https://');
    if (input.learned && input.learned.length > LEARNED_PER_WRITE) throw badRequest(`At most ${LEARNED_PER_WRITE} learned notes at once`);

    const source: SessionSource = writer.actor ? (input.source === 'hook' ? 'hook' : 'agent') : 'user';
    // A chat that goes on into a new day (11-26 bug: Wednesday's study counted on Tuesday, the day its key began):
    // a write for a later day lands in that day's own row, `<key>:dYYYYMMDD`, carrying what the chat is. An agent's
    // day is today; TIME_TRUTH_PLAN stage 3: the hook names its day (`localDay`), so the hook and the agent write one
    // row a day under one key.
    const targetDay = source === 'agent' ? ctx.today : source === 'hook' ? hookDay(input, ctx.tz) : null;
    let writeKey = key;
    let existing = await prisma.workSession.findUnique({ where: { userId_key: { userId, key } } });
    let carried: typeof existing = null;
    let rollStart: Date | null = null;
    if (existing && targetDay && fromDbDay(existing.day) !== targetDay) {
        writeKey = dayKey(key, targetDay);
        carried = existing;
        existing = await prisma.workSession.findUnique({ where: { userId_key: { userId, key: writeKey } } });
        // An agent's day part starts at midnight, or at the chat's last write when that was later (a write just after
        // midnight); the hook's starts where its time does.
        if (!existing && source === 'agent') rollStart = new Date(Math.max(startOfDay(ctx.today, ctx.tz).getTime(), carried.updatedAt.getTime()));
    } else if (!existing && targetDay) {
        // Review F3 (12-04): the chat's first row is gone (deleted in the app, taken back) while this day's row
        // `<key>:d…` is there: that is the day's row, never a second one beside it.
        const dayRow = await prisma.workSession.findUnique({ where: { userId_key: { userId, key: dayKey(key, targetDay) } } });
        if (dayRow) {
            writeKey = dayRow.key!;
            existing = dayRow;
        }
    }
    const base = existing ?? carried;
    const topicId = input.topicId === undefined ? base?.topicId ?? null : filing.topic?.id ?? null;
    const subjectId = filing.subjectId === undefined ? base?.subjectId ?? null : filing.subjectId ?? null;
    if ((input.weakSpots?.length || input.cleared?.length) && !topicId && !subjectId) throw badRequest('weakSpots and cleared need a topicId or a subject');
    if (input.topicStatus && !topicId) throw badRequest('topicStatus needs a topicId');

    const project = input.project === undefined ? undefined : input.project === null ? null : await findOrMakeProject(prisma, userId, input.project, input.projectKind);
    // The folder this session is in: the one named now, else the one it was already in.
    const folder: ProjectRef | null =
        project !== undefined ? project : base?.projectId ? await prisma.project.findUnique({ where: { id: base.projectId }, select: PROJECT_FIELDS }) : null;
    const work = folder?.kind === 'work';
    const startedAt = existing?.startedAt ?? rollStart ?? validDate(input.startedAt) ?? keyStartedAt(key, now) ?? now;
    // A study folder's coding sessions are study, not build (PERSONAL_OFFICE_PLAN §2.1).
    const kindIfNew: SessionKind | undefined = folder?.kind === 'study' && (input.kindIfNew === undefined || input.kindIfNew === 'build') ? 'study' : input.kindIfNew;
    const kind: SessionKind = input.kind ?? base?.kind ?? kindIfNew ?? (folder?.kind === 'study' ? 'study' : inferKind(key, { ...input, topicId, subjectId }));
    // A chat's checkpoint without minutes gets an estimate; the hook sends active minutes. TIME_TRUTH_PLAN: a row the
    // hook times is never estimated over (its minutes and end are the hook's).
    // Review F2 (12-04): a row the hook times (or the user corrected) keeps its minutes and end against an agent's
    // write, sent or not: a row's minutes and its spans never disagree.
    const hookTimed = existing?.timedBy === 'hook' || existing?.timedBy === 'user';
    const kept = source === 'agent' && hookTimed;
    if (kept && ((input.minutes !== undefined && input.minutes !== null) || input.endedAt !== undefined)) cut.push('minutes');
    const estimate = source === 'agent' && !hookTimed;
    const minutes = kept ? undefined : input.minutes !== undefined ? input.minutes : estimate ? estimateMinutes(existing, startedAt, now) : undefined;
    const endedAt = kept ? undefined : input.endedAt !== undefined ? validDate(input.endedAt) : estimate ? now : undefined;
    // When the time happened: the hook's spans as sent. An agent's row keeps none (its minutes are an estimate; read as
    // one span ending at its end, the same as rows from before), only who keeps its time.
    let spans: Span[] | undefined;
    let timedBy: SessionSource | undefined;
    if (source === 'hook' && input.spans) {
        const clean = cleanSpans(input.spans, validDate(input.startedAt) ?? startedAt);
        spans = clean.spans;
        timedBy = 'hook';
        if (clean.cut) cut.push('spans');
    } else if (source === 'agent' && !hookTimed && typeof minutes === 'number') {
        timedBy = 'agent';
    }
    // The hook knows when the chat began: an earlier start than the row's (a checkpoint made it minutes in) is kept.
    const hookStart = source === 'hook' && existing ? validDate(input.startedAt) : null;
    const earlierStart = hookStart && hookStart < existing!.startedAt ? hookStart : null;
    // A work folder's sessions keep no branch or commit subjects (company text), whatever the PC sent.
    const commits = work ? [] : (input.details?.commits?.filter(Boolean) ?? []);
    const keptDetails: typeof details = work && details !== undefined && input.details !== null ? { commits: [] } : details;
    const topicTitle = topicId ? (await prisma.topic.findUnique({ where: { id: topicId }, select: { title: true, doc: { select: { title: true } } } })) : null;
    // Order for a row without a title of its own: the first commit, the hook's first prompt, then
    // "Worked on <project>" or the topic. A placeholder from an earlier write gives way to a real one.
    // A work folder's hook session is titled by the folder, never by their words.
    const titleIfNew = work && source === 'hook' && folder ? folder.name : input.titleIfNew;
    const better = (commits[0] ? cleanText(commits[0], SESSION_TITLE_MAX) : '') || (titleIfNew ? cleanText(titleIfNew, SESSION_TITLE_MAX) : '');
    const placeholder = (t: string) => t === 'Session' || (!!project && t === `Worked on ${project.name}`);
    const title =
        input.title !== undefined
            ? cleanText(input.title, SESSION_TITLE_MAX)
            : base
              ? placeholder(base.title) && better
                  ? better
                  : base.title
              : better || (project ? `Worked on ${project.name}` : topicTitle ? topicTitle.doc?.title || topicTitle.title : 'Session');
    if (!title) throw badRequest('title cannot be empty');

    // What the chat is: its folder's area while it follows its folder; a chat someone marked keeps its own; a marking
    // sent now wins when it weighs as much as the one before (EASY_SETUP_PLAN §7).
    const followsFolder = !base || base.kindSetBy === 'folder';
    const marked = input.chatKind && input.kindBy && mayReset(input.kindBy, base?.kindSetBy) ? chatKindData(input.chatKind, kind) : null;
    const data = {
        kind: marked?.kind ?? kind,
        title,
        subjectId,
        topicId,
        // A new day's row of a chat is what the chat was (its folder, its area, who said so), until this write says otherwise.
        ...(carried && !existing ? { projectId: carried.projectId, area: carried.area, kindSetBy: carried.kindSetBy } : {}),
        ...(project !== undefined ? { projectId: project?.id ?? null, ...(followsFolder ? { area: areaOfKind(project?.kind) } : {}) } : {}),
        ...(marked ? { area: marked.area, kindSetBy: input.kindBy! } : {}),
        ...(minutes !== undefined ? { minutes } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(spans !== undefined ? { spans: spans as Prisma.InputJsonValue } : {}),
        ...(timedBy ? { timedBy } : {}),
        ...(earlierStart ? { startedAt: earlierStart } : {}),
        ...(score ?? {}),
        ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
        ...(input.problem !== undefined ? { problem: input.problem === null ? null : cleanText(input.problem, PROBLEM_MAX) || null } : {}),
        ...(input.url !== undefined ? { url: input.url === null ? null : input.url.trim().slice(0, URL_MAX) || null } : {}),
        ...(input.nextStep !== undefined ? { nextStep: input.nextStep === null ? null : cleanText(input.nextStep, NEXT_STEP_MAX) || null } : {}),
        ...(keptDetails !== undefined ? { details: keptDetails } : {}),
        // A hook closing a session a chat wrote keeps the chat as its writer.
        ...(existing && source === 'hook' && existing.source !== 'hook'
            ? {}
            : { source, agentName: writer.actor?.agentName ?? existing?.agentName ?? null }),
    };

    // Writes select plain columns only (a write that includes 2+ relations runs parallel queries on
    // one connection); the full row is read once at the end.
    const ROW = { id: true, topicId: true, subjectId: true, projectId: true } as const;
    let row: { id: string; topicId: string | null; subjectId: string | null; projectId: string | null };
    try {
        row = existing
            ? await prisma.workSession.update({ where: { id: existing.id }, data, select: ROW })
            : await prisma.workSession.create({ data: { userId, key: writeKey, startedAt, day: toDbDay(targetDay && source === 'hook' ? targetDay : dayOf(startedAt, ctx.tz)), ...data }, select: ROW });
    } catch (err) {
        // Two first checkpoints at once: the other made the row; write over it.
        if (!existing && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            row = await prisma.workSession.update({ where: { userId_key: { userId, key: writeKey } }, data, select: ROW });
        } else {
            throw err;
        }
    }

    if (!existing) poke('buddy'); // 11-22: a new session wakes the buddy's day (a checkpoint written again does not)
    const scope: WeakSpotScope = { topicId: row.topicId, subjectId: row.subjectId };
    if (input.weakSpots?.length) await openWeakSpots(prisma, userId, scope, input.weakSpots, { sessionId: row.id, source: 'session' });
    if (input.cleared?.length) await clearWeakSpots(prisma, userId, scope, input.cleared, now);
    // The project's next step follows a session that has no topic (a coding session's checkpoint),
    // whether this write or an earlier one named the project.
    if (row.projectId && input.nextStep !== undefined && !row.topicId) {
        await prisma.project.update({ where: { id: row.projectId }, data: { nextStep: input.nextStep === null ? null : cleanText(input.nextStep, NEXT_STEP_MAX) || null }, select: { id: true } });
    }

    // The topic moves along its path only when something changes (and a token's change is logged).
    let topic: PathTopicJson | null = null;
    let topicEditId: string | null = null;
    if (row.topicId) {
        const current = await prisma.topic.findUnique({ where: { id: row.topicId }, select: { status: true, nextStep: true, title: true, subjectId: true, startedAt: true, doneAt: true } });
        const nextStep = input.nextStep === undefined ? undefined : input.nextStep === null ? null : cleanText(input.nextStep, NEXT_STEP_MAX) || null;
        const statusChange = input.topicStatus !== undefined && input.topicStatus !== current?.status;
        const stepChange = nextStep !== undefined && nextStep !== current?.nextStep;
        if (current && (statusChange || stepChange)) {
            const before = {
                subjectId: current.subjectId,
                title: current.title,
                status: current.status,
                nextStep: current.nextStep,
                startedAt: current.startedAt?.toISOString() ?? null,
                doneAt: current.doneAt?.toISOString() ?? null,
                places: await pathPlaces(userId, current.subjectId),
            };
            const updated = await updateTopicOnPath(userId, row.topicId, { ...(statusChange ? { status: input.topicStatus } : {}), ...(stepChange ? { nextStep } : {}) }, now);
            topic = updated.topic;
            if (writer.actor) {
                const name = quoted(updated.topic.title);
                const summary = !statusChange ? `Set the next step of topic ${name}` : input.topicStatus === 'done' ? `Finished topic ${name}` : input.topicStatus === 'in_progress' ? `Started topic ${name}` : input.topicStatus === 'skipped' ? `Skipped topic ${name}` : `Updated topic ${name}`;
                topicEditId = await recordAgentEdit(writer.actor, { kind: 'topic_update', summary, entityId: row.topicId, undoData: { before } as Prisma.InputJsonValue });
            }
        }
        if (!topic) {
            const path = await prisma.topic.findUnique({ where: { id: row.topicId }, select: { subjectId: true } });
            if (path) topic = (await readPath(userId, path.subjectId)).topics.find((t) => t._id === row.topicId) ?? null;
        }
    }

    const open = row.topicId
        ? (await openWeakSpotsOf(userId, [row.topicId])).get(row.topicId) ?? []
        : row.subjectId
          ? (await prisma.weakSpot.findMany({ where: { userId, topicId: null, subjectId: row.subjectId, status: 'open' }, orderBy: { createdAt: 'asc' }, take: 20 })).map(weakSpotJson)
          : [];
    const fresh = await prisma.workSession.findUniqueOrThrow({ where: { id: row.id }, include: SESSION_INCLUDE });

    // The buddy's notes ride the checkpoint (no extra call), tagged with this session's project and subject.
    let learned: SessionWriteResult['learned'] = null;
    if (input.learned?.length) {
        const r = await rememberNotes(
            {
                userId,
                source: writer.actor ? 'agent' : 'app',
                agentName: writer.actor?.agentName ?? null,
                sessionKey: key,
                project: fresh.project?.key ?? null,
                tags: fresh.subject ? [fresh.subject.name] : [],
            },
            input.learned,
            now
        );
        learned = {
            saved: r.notes.filter((n) => n.status === 'saved').length,
            seen: r.notes.filter((n) => n.status === 'seen').length,
            skipped: r.paused ? input.learned.length : r.notes.filter((n) => n.status === 'wrong' || n.status === 'empty').length,
            paused: r.paused,
        };
    }
    const dayPart = carried ? { day: ctx.today, began: fromDbDay(carried.day), beganMinutes: carried.minutes } : null;
    // §13.1: a step left by an earlier session outlives this one unless the agent replaces or clears it: say so.
    const step = topic && topic.status !== 'done' && topic.status !== 'skipped' ? topic.nextStep : null;
    const staleStep = input.nextStep === undefined && step && step !== fresh.nextStep ? step : null;
    return { session: serializeSession(fresh), topic, weakSpots: open, topicEditId, learned, dayPart, staleStep, cut };
}

/**
 * TIME_TRUTH_PLAN stage 3: the hook takes back a row it sent that no longer exists on the PC (a chat marked "work from
 * the start" after two stretches were sent). The day's row is found as a write finds it. A row only the hook wrote,
 * with no topic and no next step, is deleted; any other keeps what the agent gave it and loses only its time.
 */
export async function retireSessionByKey(userId: string, key: string, localDay: string | undefined): Promise<{ retired: boolean }> {
    if (!SESSION_KEY_RE.test(key)) throw badRequest('A session key is 1 to 80 letters, digits, _ . : or -', 'BAD_KEY');
    let row = await prisma.workSession.findUnique({ where: { userId_key: { userId, key } } });
    // The day's row: the key's own when it is that day's, else `<key>:d…` (also when the key's own row is gone).
    if (localDay && (!row || fromDbDay(row.day) !== localDay)) row = await prisma.workSession.findUnique({ where: { userId_key: { userId, key: dayKey(key, localDay as DayString) } } });
    if (!row) return { retired: false };
    if (row.source === 'hook' && !row.topicId && !row.nextStep) await prisma.workSession.delete({ where: { id: row.id } });
    else await prisma.workSession.update({ where: { id: row.id }, data: { minutes: 0, spans: [], timedBy: 'hook' }, select: { id: true } });
    return { retired: true };
}

/** TIME_TRUTH_PLAN stage 4.9: the user's rows whose key starts with `prefix` (one chat's rows, with their project's key), at most 200. */
export async function sessionKeys(userId: string, prefix: string): Promise<Array<{ key: string; day: DayString; source: SessionSource; spans: boolean; project: string | null }>> {
    const rows = await prisma.workSession.findMany({ where: { userId, key: { startsWith: prefix } }, select: { key: true, day: true, source: true, spans: true, timedBy: true, project: { select: { key: true } } }, orderBy: { day: 'asc' }, take: 200 });
    // `spans`: the row's time is kept already (spans, or the user's own minutes: review F2), so a rebuild leaves it.
    return rows.map((r) => ({ key: r.key!, day: fromDbDay(r.day), source: r.source, spans: Array.isArray(r.spans) || r.timedBy === 'user', project: r.project?.key ?? null }));
}

/** POST /api/sessions: a manual entry (no key), by the app. */
export async function createSession(userId: string, input: SessionInput & { title: string; day?: string | undefined }, now: Date = new Date()): Promise<SessionJson> {
    const ctx = await loadLearningContext(userId, now);
    const filing = await resolveFiling(userId, input);
    const title = cleanText(input.title, SESSION_TITLE_MAX);
    if (!title) throw badRequest('title cannot be empty');
    if (input.minutes !== undefined && input.minutes !== null && (!Number.isInteger(input.minutes) || input.minutes < 0 || input.minutes > MINUTES_MAX)) {
        throw badRequest(`minutes is a whole number from 0 to ${MINUTES_MAX}`);
    }
    const day = (input.day as DayString | undefined) ?? ctx.today;
    const project = input.project ? await findOrMakeProject(prisma, userId, input.project) : null;
    const made = await prisma.workSession.create({
        data: {
            userId,
            area: areaOfKind(project?.kind),
            kind: input.kind ?? 'study',
            title,
            day: toDbDay(day),
            startedAt: now,
            minutes: input.minutes ?? null,
            subjectId: filing.subjectId ?? null,
            topicId: filing.topic?.id ?? null,
            projectId: project?.id ?? null,
            ...(checkScore(input.score) ?? {}),
            outcome: input.outcome ?? null,
            problem: input.problem ? cleanText(input.problem, PROBLEM_MAX) : null,
            source: 'user',
        },
        select: { id: true },
    });
    poke('buddy'); // 11-22: the buddy's day reacts to what they do
    return serializeSession(await prisma.workSession.findUniqueOrThrow({ where: { id: made.id }, include: SESSION_INCLUDE }));
}

/** PATCH /api/sessions/:id: the user corrects an entry (any writer's). */
export async function updateSession(
    userId: string,
    id: string,
    patch: {
        title?: string | undefined;
        minutes?: number | null | undefined;
        kind?: SessionKind | undefined;
        day?: string | undefined;
        nextStep?: string | null | undefined;
        /** EASY_SETUP_PLAN §7: Personal, Study or Work, from the session row (the most trusted choice). */
        chatKind?: ChatKind | undefined;
    }
): Promise<SessionJson> {
    const row = await prisma.workSession.findFirst({ where: { id, userId }, select: { id: true, kind: true } });
    if (!row) throw notFound();
    const marked = patch.chatKind ? chatKindData(patch.chatKind, patch.kind ?? row.kind) : null;
    const title = patch.title !== undefined ? cleanText(patch.title, SESSION_TITLE_MAX) : undefined;
    if (title !== undefined && !title) throw badRequest('title cannot be empty');
    if (patch.minutes !== undefined && patch.minutes !== null && (!Number.isInteger(patch.minutes) || patch.minutes < 0 || patch.minutes > MINUTES_MAX)) {
        throw badRequest(`minutes is a whole number from 0 to ${MINUTES_MAX}`);
    }
    await prisma.workSession.update({
        where: { id },
        data: {
            ...(title !== undefined ? { title } : {}),
            // Review F2: their own minutes are the row's time now: its spans go, and an agent no longer estimates over it.
            ...(patch.minutes !== undefined ? { minutes: patch.minutes, spans: Prisma.DbNull, timedBy: 'user' as const } : {}),
            ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
            ...(patch.day !== undefined ? { day: toDbDay(patch.day as DayString) } : {}),
            ...(patch.nextStep !== undefined ? { nextStep: patch.nextStep === null ? null : cleanText(patch.nextStep, NEXT_STEP_MAX) || null } : {}),
            ...(marked ? { area: marked.area, kind: marked.kind, kindSetBy: 'app' as const } : {}),
        },
        select: { id: true },
    });
    // What counts may have changed: the buddy's day hears it.
    if (marked) poke('buddy');
    return serializeSession(await prisma.workSession.findUniqueOrThrow({ where: { id }, include: SESSION_INCLUDE }));
}

export interface ChatKindResult {
    session: SessionJson;
    /** False when a more trusted choice stands (their own word or the app's beats the agent's). */
    changed: boolean;
}

/**
 * PATCH /api/sessions/by-key/:key/kind (set_chat): what a chat is, said by the agent or by the user themselves. A
 * choice that weighs less than the one standing changes nothing (the answer says so). 404 when no session has the key.
 */
export async function setChatKindByKey(userId: string, key: string, chatKind: ChatKind, by: 'agent' | 'chat'): Promise<ChatKindResult> {
    if (!SESSION_KEY_RE.test(key)) throw badRequest('A session key is 1 to 80 letters, digits, _ . : or -', 'BAD_KEY');
    const row = await prisma.workSession.findUnique({ where: { userId_key: { userId, key } }, select: { id: true, kind: true, area: true, kindSetBy: true } });
    if (!row) throw new LearningHttpError(404, 'NO_SESSION', 'No session has that key yet');
    const same = chatKindOf(row) === chatKind;
    if (!mayReset(by, row.kindSetBy) || (same && row.kindSetBy === by)) {
        return { session: serializeSession(await prisma.workSession.findUniqueOrThrow({ where: { id: row.id }, include: SESSION_INCLUDE })), changed: false };
    }
    const to = chatKindData(chatKind, row.kind);
    await prisma.workSession.update({ where: { id: row.id }, data: { area: to.area, kind: to.kind, kindSetBy: by }, select: { id: true } });
    if (!same) poke('buddy');
    return { session: serializeSession(await prisma.workSession.findUniqueOrThrow({ where: { id: row.id }, include: SESSION_INCLUDE })), changed: !same };
}

/** DELETE /api/sessions/:id. Weak spots it opened stay (they are about the topic, not the entry). */
export async function deleteSession(userId: string, id: string): Promise<{ deleted: true }> {
    const { count } = await prisma.workSession.deleteMany({ where: { id, userId } });
    if (count === 0) throw notFound();
    return { deleted: true };
}

// ─── Reads ─────────────────────────────────────────────────────────────

export interface SessionDayTotal {
    day: DayString;
    /** Minutes per kind, each kind's own time (TIME_TRUTH_PLAN D5: chats at the same time counted once within a kind). */
    minutes: Record<SessionKind, number>;
    /** The day's time, counted once (the kinds may add up to more when they ran at the same time). */
    total: number;
    count: number;
    /** What counts as progress that day (the user's progress lens), when the list was asked with it: Home's line. */
    progress?: { minutes: Record<SessionKind, number>; total: number };
}

export interface SessionList {
    /** Each with `alongside`: how many other sessions of its day ran beside it (5 minutes or more). */
    sessions: Array<SessionJson & { alongside?: number }>;
    /** One per day that has sessions, newest first. */
    days: SessionDayTotal[];
}

/** GET /api/sessions: the last `days` local days (today included), newest first. */
export async function listSessions(
    userId: string,
    options: { days?: number | undefined; kind?: SessionKind | undefined; project?: string | undefined; subjectId?: string | undefined; lens?: Lens | undefined; progress?: Lens | undefined } = {},
    now: Date = new Date()
): Promise<SessionList> {
    const ctx = await loadLearningContext(userId, now);
    const days = Math.min(Math.max(Math.trunc(options.days ?? 14), 1), 90);
    const from = addDays(ctx.today, -(days - 1));
    const project = options.project
        ? await prisma.project.findFirst({ where: { userId, OR: [{ id: options.project }, { key: projectKey(options.project) }, { name: { equals: options.project.trim(), mode: 'insensitive' } }] }, select: { id: true } })
        : null;
    if (options.project && !project) return { sessions: [], days: [] };
    const rows = await prisma.workSession.findMany({
        where: {
            userId,
            day: { gte: toDbDay(from), lte: toDbDay(ctx.today) },
            ...(options.kind ? { kind: options.kind } : {}),
            ...(project ? { projectId: project.id } : {}),
            ...(options.subjectId ? { subjectId: options.subjectId } : {}),
            AND: [sessionsOf(options.lens ?? 'all')],
        },
        orderBy: [{ day: 'desc' }, { startedAt: 'desc' }, { id: 'desc' }],
        take: LIST_LIMIT,
        include: SESSION_INCLUDE,
    });
    // TIME_TRUTH_PLAN stage 5 (#1): a day's total and each kind's minutes are the time their rows cover, counted once.
    const rowsOfDay = new Map<DayString, typeof rows>();
    for (const r of rows) {
        const day = fromDbDay(r.day);
        rowsOfDay.set(day, [...(rowsOfDay.get(day) ?? []), r]);
    }
    const kindMinutes = (rs: typeof rows): Record<SessionKind, number> => {
        const by = clockMinutesBy(rs, (r) => r.kind);
        return { study: by.get('study') ?? 0, practice: by.get('practice') ?? 0, build: by.get('build') ?? 0, review: by.get('review') ?? 0 };
    };
    const dayTotals: SessionDayTotal[] = [...rowsOfDay].map(([day, rs]) => {
        const counted = options.progress ? rs.filter((r) => inLens(options.progress!, r.area, r.kind)) : null;
        return {
            day,
            minutes: kindMinutes(rs),
            total: clockMinutes(rs),
            count: rs.length,
            ...(counted ? { progress: { minutes: kindMinutes(counted), total: clockMinutes(counted) } } : {}),
        };
    });
    const sessions = rows.map((r) => ({ ...serializeSession(r), alongside: alongside(r, rowsOfDay.get(fromDbDay(r.day)) ?? []) }));
    return { sessions, days: dayTotals };
}

/** Days with a session in [from, to] that the lens sees (the rhythm counts them as active: the progress lens). */
export async function sessionDays(userId: string, from: DayString, to: DayString, lens: Lens, db: DbClient = prisma): Promise<DayString[]> {
    const rows = await db.workSession.findMany({ where: { userId, day: { gte: toDbDay(from), lte: toDbDay(to) }, AND: [sessionsOf(lens)] }, select: { day: true }, distinct: ['day'] });
    return rows.map((r) => fromDbDay(r.day));
}

export interface ProjectJson {
    _id: string;
    key: string;
    name: string;
    /** PERSONAL_OFFICE_PLAN: personal, study or work (Settings › Tracking). */
    kind: ProjectKind;
    /** EASY_SETUP_PLAN: what is logged there (its own choice, else its kind's), and whether that is its own choice. */
    tracking: FolderTracking;
    trackingSet: boolean;
    /** Who decided what it is (pc, chat, app), or null: nobody yet (a new folder asks once). */
    kindSetBy: KindSetBy | null;
    goal: { _id: string; title: string } | null;
    nextStep: string | null;
    isArchived: boolean;
    lastSession: { day: DayString; minutes: number | null; title: string } | null;
    sessions: number;
    /** Minutes logged in it over the last 28 days (today included). */
    minutes28: number;
}

/** How many days `minutes28` covers. */
export const PROJECT_RECENT_DAYS = 28;

/** GET /api/projects: newest activity first. */
export async function listProjects(userId: string, now: Date = new Date()): Promise<ProjectJson[]> {
    const { today } = await loadLearningContext(userId, now);
    const [rows, recent] = await Promise.all([
        prisma.project.findMany({
            where: { userId },
            include: {
                goal: { select: { id: true, title: true } },
                sessions: { orderBy: [{ day: 'desc' }, { startedAt: 'desc' }], take: 1, select: { day: true, minutes: true, title: true } },
                _count: { select: { sessions: true } },
            },
        }),
        // TIME_TRUTH_PLAN stage 5 (#4): a folder's 4 weeks are the time its chats cover, two at once counted once.
        prisma.workSession.findMany({
            where: { userId, projectId: { not: null }, day: { gte: toDbDay(addDays(today, -(PROJECT_RECENT_DAYS - 1))), lte: toDbDay(today) } },
            select: { projectId: true, key: true, spans: true, startedAt: true, endedAt: true, minutes: true },
        }),
    ]);
    const minutes = clockMinutesBy(recent, (r) => r.projectId);
    const json = rows.map(
        (p): ProjectJson => ({
            _id: p.id,
            key: p.key,
            name: p.name,
            kind: p.kind,
            tracking: trackingOf(p.kind, p.tracking),
            trackingSet: p.tracking !== null,
            kindSetBy: p.kindSetBy,
            goal: p.goal ? { _id: p.goal.id, title: p.goal.title } : null,
            nextStep: p.nextStep,
            isArchived: p.isArchived,
            lastSession: p.sessions[0] ? { day: fromDbDay(p.sessions[0].day), minutes: p.sessions[0].minutes, title: p.sessions[0].title } : null,
            sessions: p._count.sessions,
            minutes28: minutes.get(p.id) ?? 0,
        })
    );
    return json.sort((a, b) => (b.lastSession?.day ?? '').localeCompare(a.lastSession?.day ?? '') || a.name.localeCompare(b.name));
}

/** The project of a folder (its key), with its last session. */
export async function projectByKey(userId: string, key: string): Promise<ProjectJson | null> {
    const found = await prisma.project.findFirst({ where: { userId, key: projectKey(key) }, select: { id: true } });
    if (!found) return null;
    return (await listProjects(userId)).find((p) => p._id === found.id) ?? null;
}

/**
 * A folder's new kind moves its past with it (PERSONAL_OFFICE_PLAN §2.1), in the caller's transaction: its sessions'
 * area; its hook sessions between build and study (a chat's own kind stays); its work log lines' office mark. A chat
 * someone marked (EASY_SETUP_PLAN §7: the agent, their words, the app) keeps what it is.
 */
async function moveFolderPast(tx: DbClient, userId: string, project: { id: string; key: string }, from: ProjectKind, to: ProjectKind): Promise<void> {
    await tx.workSession.updateMany({ where: { userId, projectId: project.id, kindSetBy: 'folder' }, data: { area: areaOfKind(to) } });
    const codingKind = (k: ProjectKind): SessionKind => (k === 'study' ? 'study' : 'build');
    if (codingKind(from) !== codingKind(to)) {
        await tx.workSession.updateMany({ where: { userId, projectId: project.id, source: 'hook', kind: codingKind(from), kindSetBy: 'folder' }, data: { kind: codingKind(to) } });
    }
    if ((from === 'work') !== (to === 'work')) {
        await tx.workLine.updateMany({ where: { userId, project: project.key }, data: { office: to === 'work' } });
    }
}

/**
 * PATCH /api/projects/:id: rename, link a goal, archive, set the next step, its kind (personal, study, work) or what is
 * logged there (null: its kind's default). `setBy`: the app, or a chat on their word (an agent's update_project).
 */
export async function updateProject(
    userId: string,
    id: string,
    patch: {
        name?: string | undefined;
        goalId?: string | null | undefined;
        isArchived?: boolean | undefined;
        nextStep?: string | null | undefined;
        kind?: ProjectKind | undefined;
        tracking?: FolderTracking | null | undefined;
    },
    setBy: 'app' | 'chat' = 'app'
): Promise<ProjectJson> {
    const row = await prisma.project.findFirst({ where: { id, userId }, select: { id: true, key: true, kind: true } });
    if (!row) throw notFound();
    if (patch.goalId) {
        const goal = await prisma.goal.findFirst({ where: { id: patch.goalId, userId }, select: { id: true } });
        if (!goal) throw badRequest('No goal with that id');
    }
    const name = patch.name !== undefined ? cleanText(patch.name, PROJECT_NAME_MAX) : undefined;
    if (name !== undefined && !name) throw badRequest('name cannot be empty');
    const kindChange = patch.kind !== undefined && patch.kind !== row.kind ? patch.kind : undefined;
    await prisma.$transaction(async (tx) => {
        await tx.project.update({
            where: { id },
            data: {
                ...(name !== undefined ? { name } : {}),
                ...(patch.goalId !== undefined ? { goalId: patch.goalId } : {}),
                ...(patch.isArchived !== undefined ? { isArchived: patch.isArchived } : {}),
                ...(patch.nextStep !== undefined ? { nextStep: patch.nextStep === null ? null : cleanText(patch.nextStep, NEXT_STEP_MAX) || null } : {}),
                ...(kindChange ? { kind: kindChange } : {}),
                ...(patch.tracking !== undefined ? { tracking: patch.tracking } : {}),
                // Saying what a folder is (or what is logged there) decides it: it never asks again.
                ...(patch.kind !== undefined || patch.tracking !== undefined ? { kindSetBy: setBy } : {}),
            },
            select: { id: true },
        });
        if (kindChange) await moveFolderPast(tx, userId, row, row.kind, kindChange);
    });
    // What counts changed: the buddy's day hears it (as it hears a session logged).
    if (kindChange) poke('buddy');
    return (await listProjects(userId)).find((p) => p._id === id)!;
}

/** One folder as the hooks need it (GET /api/projects/rules). */
export interface FolderRuleJson {
    key: string;
    name: string;
    kind: ProjectKind;
    tracking: FolderTracking;
    /** Someone decided what it is (false: a new folder that still asks). */
    decided: boolean;
}

export interface FolderRulesJson {
    /** What a folder the server has never seen is (Settings › Tracking). */
    newFolders: NewFolders;
    folders: FolderRuleJson[];
}

/** GET /api/projects/rules: every folder's kind and what is logged there, for the hooks (kept 10 minutes on the PC). */
export async function folderRules(userId: string): Promise<FolderRulesJson> {
    const [user, rows] = await Promise.all([
        prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { newFolders: true } }),
        prisma.project.findMany({ where: { userId }, select: { key: true, name: true, kind: true, tracking: true, kindSetBy: true }, orderBy: { key: 'asc' }, take: 500 }),
    ]);
    return { newFolders: user.newFolders, folders: rows.map((p) => ({ key: p.key, name: p.name, kind: p.kind, tracking: trackingOf(p.kind, p.tracking), decided: p.kindSetBy !== null })) };
}

/**
 * PUT /api/projects/by-key/:key (set_folder: their answer to a new folder's question; the app): what a folder is and
 * what is logged there, made when the server has never seen it. Its past moves with a new kind.
 */
export async function setFolderByKey(
    userId: string,
    key: string,
    input: { kind?: ProjectKind | undefined; tracking?: FolderTracking | null | undefined; name?: string | undefined },
    setBy: 'app' | 'chat'
): Promise<ProjectJson> {
    if (input.kind === undefined && input.tracking === undefined) throw badRequest('Send kind, tracking or both');
    if (!projectKey(key)) throw badRequest('A folder needs a name');
    // A new folder takes its own spelling ("Second_Brain") when the name sent is the same folder.
    const project = await findOrMakeProject(prisma, userId, input.name && projectKey(input.name) === projectKey(key) ? input.name : key, input.kind);
    return updateProject(userId, project.id, { ...(input.kind !== undefined ? { kind: input.kind } : {}), ...(input.tracking !== undefined ? { tracking: input.tracking } : {}) }, setBy);
}

// ─── Recall ↔ weak spots (no model call of its own) ───────────────────

/**
 * After a Recall answer: a strong answer (or "Knew it") to a question about a weak spot clears it;
 * a weak answer opens one on the topic (the question's words), unless the question was about one.
 */
export async function weakSpotsAfterAnswer(
    userId: string,
    topicId: string | null,
    question: { prompt: string; weakSpotId?: string | undefined },
    grade: 'strong' | 'partial' | 'weak',
    now: Date = new Date()
): Promise<void> {
    if (!topicId) return;
    if (grade === 'strong' && question.weakSpotId) {
        await prisma.weakSpot.updateMany({ where: { id: question.weakSpotId, userId, topicId, status: 'open' }, data: { status: 'cleared', clearedAt: now } });
    } else if (grade === 'weak' && !question.weakSpotId) {
        await openWeakSpots(prisma, userId, { topicId, subjectId: null }, [question.prompt.slice(0, WEAK_SPOT_MAX_CHARS)], { source: 'recall' });
    }
}

/** The newest session of each of these topics (the brief's "last time on this"). */
export async function lastSessionsOf(userId: string, topicIds: readonly string[]): Promise<Map<string, SessionJson>> {
    const out = new Map<string, SessionJson>();
    if (topicIds.length === 0) return out;
    const rows = await prisma.workSession.findMany({
        where: { userId, topicId: { in: [...topicIds] } },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        distinct: ['topicId'],
        include: SESSION_INCLUDE,
    });
    for (const r of rows) if (r.topicId) out.set(r.topicId, serializeSession(r));
    return out;
}
