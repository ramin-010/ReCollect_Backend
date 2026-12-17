// TOOL_ACCESS_PLAN §4.7 (11-27): a chat renames or describes a subject, or deletes one.
//   PATCH /api/agent/subjects/:id { name?, description?, quiz? }   learning:write; Undo puts the old values back
//   POST  /api/agent/subjects/:id/delete { reason? }               learning:write
// A subject that holds nothing (no topics, notes or docs) is deleted at once through the app's own subject deletion,
// and Undo is that deletion's undo. One that holds something only asks: a "Do it" card on Home (the delete_subject
// action), and only their tap deletes it (with the app's week of undo). The subject may be named by id or by name.
// QUIZ_TESTS_PLAN §5.1 (12-18): `quiz` sets the subject's quiz settings the way the app does (a patch, or null for
// every default). Stage 2: the edit's `before` holds only what that edit changed (the name, the description, and of the
// quiz settings only the values it changed), so its Undo never puts back what was changed since in anything else.
import { Prisma } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { LearningHttpError } from '../learning/http';
import { deleteSubjectWithUndo, deletionPreview, undoSubjectDeletion } from '../learningDb/subjectDeletion.service';
import { requestAction } from '../actions/actions.service';
import { effectiveSettings, isDefault, mergeQuizSettings, parseQuizSettings, sameSettings, type QuizSettings, type QuizSettingsPatch } from '../recall/quizSettings';
import { quoted, recordAgentEdit, type AgentActor } from './agentEditLog';

/** A subject of theirs by id, else by name (any case). */
export async function subjectOf(userId: string, idOrName: string): Promise<{ id: string; name: string; description: string | null; quizSettings: Prisma.JsonValue }> {
    const key = idOrName.trim();
    const select = { id: true, name: true, description: true, quizSettings: true } as const;
    const row = (await prisma.subject.findFirst({ where: { id: key, userId }, select })) ?? (await prisma.subject.findFirst({ where: { userId, name: { equals: key, mode: 'insensitive' } }, select }));
    if (row) return row;
    const all = await prisma.subject.findMany({ where: { userId }, select: { name: true }, orderBy: { name: 'asc' }, take: 30 });
    throw new LearningHttpError(404, 'NOT_FOUND', `No subject ${quoted(key, 80)}.${all.length ? ` Their subjects: ${all.map((s) => s.name).join(', ')}.` : ' They have no subjects yet.'}`);
}

/** Stored quiz settings → the Json write (null: every default, so no value at all). */
const quizData = (stored: object | null): Prisma.InputJsonValue | typeof Prisma.DbNull => (stored === null ? Prisma.DbNull : (stored as Prisma.InputJsonValue));

/** PATCH /api/agent/subjects/:id → the subject with its effective quiz settings, and editId. */
export async function updateSubjectForAgent(
    actor: AgentActor,
    idOrName: string,
    input: { name?: string | undefined; description?: string | null | undefined; quiz?: QuizSettingsPatch | null | undefined }
) {
    const s = await subjectOf(actor.userId, idOrName);
    const name = input.name?.trim();
    if (input.name !== undefined && !name) throw new LearningHttpError(400, 'EMPTY', 'A subject needs a name.');
    if (name && name.toLowerCase() !== s.name.toLowerCase()) {
        const clash = await prisma.subject.findFirst({ where: { userId: actor.userId, id: { not: s.id }, name: { equals: name, mode: 'insensitive' } }, select: { id: true } });
        if (clash) throw new LearningHttpError(409, 'SUBJECT_EXISTS', `They already have a subject named ${quoted(name, 80)}.`);
    }
    const description = input.description === undefined ? undefined : input.description?.trim() ? input.description.trim().slice(0, 500) : null;
    const quiz = input.quiz === undefined ? undefined : mergeQuizSettings(s.quizSettings, input.quiz);
    const renamed = name !== undefined && name !== s.name;
    const described = description !== undefined && description !== s.description;
    const settingsWere = effectiveSettings(s.quizSettings);
    const quizChanged = quiz !== undefined && !sameSettings(effectiveSettings(quiz), settingsWere);
    const changes = [
        renamed ? `renamed it ${quoted(name, 60)}` : null,
        described ? (description ? 'set its description' : 'cleared its description') : null,
        quizChanged ? (quiz === null ? 'put its quiz settings back to the defaults' : 'changed its quiz settings') : null,
    ].filter(Boolean);
    const settingsNow = effectiveSettings(quizChanged ? quiz : s.quizSettings);
    const out = { id: s.id, quiz: settingsNow, quizDefault: isDefault(settingsNow) };
    if (!changes.length) return { ...out, name: s.name, description: s.description, editId: null };
    const editId = await prisma.$transaction(async (tx) => {
        await tx.subject.update({
            where: { id: s.id },
            data: { ...(renamed ? { name } : {}), ...(described ? { description } : {}), ...(quizChanged ? { quizSettings: quizData(quiz ?? null) } : {}) },
            select: { id: true },
        });
        // Only what this edit changed, so its Undo leaves alone whatever was changed since in the rest: of the quiz
        // settings, the values it changed as they were (e.g. { count: 5 }), not the whole stored value.
        const before = {
            ...(renamed ? { name: s.name } : {}),
            ...(described ? { description: s.description } : {}),
            ...(quizChanged ? { quiz: changedFrom(settingsWere, settingsNow) } : {}),
        };
        return recordAgentEdit(actor, { kind: 'subject_update', summary: `Subject ${quoted(s.name, 60)}: ${changes.join(', ')}`, entityId: s.id, undoData: { before } }, tx);
    });
    return { ...out, name: renamed ? name : s.name, description: described ? description : s.description, editId };
}

/** The values that differ between two settings, as they were in `was`. */
function changedFrom(was: QuizSettings, now: QuizSettings): Partial<QuizSettings> {
    return Object.fromEntries((Object.keys(was) as Array<keyof QuizSettings>).filter((k) => was[k] !== now[k]).map((k) => [k, was[k]]));
}

/** POST /api/agent/subjects/:id/delete → deleted at once (empty), or a card that waits for their tap. */
export async function deleteSubjectForAgent(actor: AgentActor, idOrName: string, input: { reason?: string | undefined }) {
    const s = await subjectOf(actor.userId, idOrName);
    const { counts, undoDays } = await deletionPreview(actor.userId, s.id);
    const holds = counts.topics + counts.notes + counts.docs;
    if (holds > 0) {
        const card = await requestAction(actor.userId, actor.agentName, { action: 'delete_subject', input: { subjectId: s.id }, reason: input.reason ?? null });
        return { id: s.id, name: s.name, deleted: false as const, asked: true as const, suggestionId: card.id, text: card.text, counts };
    }
    const deletion = await deleteSubjectWithUndo(actor.userId, s.id);
    const editId = await recordAgentEdit(actor, { kind: 'subject_delete', summary: `Deleted the empty subject ${quoted(s.name, 60)}`, entityId: s.id, undoData: { deletionId: deletion._id } });
    return { id: s.id, name: s.name, deleted: true as const, asked: false as const, editId, undoDays };
}

// ─── Undo (agentEdits.service.ts) ────────────────────────────────────

type Json = Record<string, unknown>;

/**
 * Puts back what `before` holds and nothing else. Since QUIZ_TESTS_PLAN stage 2 an edit keeps only what it changed: a
 * name, a description, and the quiz values it changed (merged into the settings as they are now). Rows written before
 * it hold the name and the description always (both go back, as they did) and, from stage 1, the whole stored settings.
 */
export async function undoSubjectUpdate(userId: string, id: string, before: Json): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Subject" WHERE "id" = ${id} AND "userId" = ${userId} FOR UPDATE`;
        const row = await tx.subject.findFirst({ where: { id, userId }, select: { quizSettings: true } });
        if (!row) return; // deleted since: nothing to put back
        const quiz = before['quiz'];
        const quizSettings =
            quiz && typeof quiz === 'object'
                ? { quizSettings: quizData(mergeQuizSettings(row.quizSettings, parseQuizSettings(quiz))) }
                : 'quizSettings' in before
                  ? { quizSettings: quizData(mergeQuizSettings(before['quizSettings'], {})) }
                  : {};
        await tx.subject.update({
            where: { id },
            data: {
                ...(typeof before['name'] === 'string' ? { name: before['name'] } : {}),
                ...('description' in before ? { description: typeof before['description'] === 'string' ? before['description'] : null } : {}),
                ...quizSettings,
            },
            select: { id: true },
        });
    });
}

export async function undoSubjectDelete(userId: string, data: Json): Promise<void> {
    const deletionId = typeof data['deletionId'] === 'string' ? data['deletionId'] : null;
    if (!deletionId) throw new LearningHttpError(409, 'CANNOT_UNDO', 'This edit cannot be undone');
    await undoSubjectDeletion(userId, deletionId);
}
