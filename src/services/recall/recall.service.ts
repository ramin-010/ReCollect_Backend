// Recall mode (HOME_DOCS_AGENT_PLAN §4): a due revision's questions, answers graded against the
// notes, and a result that moves the schedule through the existing revision services.
//
//   startRecall    the revision's ready set (pre-written by the nightly batch), else written now
//   answerRecall   "Knew it" / "Didn't know" or a chosen option (no model call), or a typed answer graded by Claude
//   finishRecall   counts → result → complete (strong) or reschedule (partial +2 days, weak +1)
//
// At most one unfinished set per revision: sets are created or taken over only inside a
// transaction holding the revision row (FOR UPDATE). Model calls never run inside a transaction.
// Every call is recorded in AiUsage before its output is read (the tokens are billed either way).
//
// QUIZ_TESTS_PLAN stage 1: the questions follow the subject's quiz settings (count, difficulty, kind of question), the
// set keeps the settings it was written with (RecallSet.settings), and a ready set nobody has answered that was written
// with other settings is written again at the next start.
import type { Prisma, RecallAttempt, RecallGrade, RecallSet } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { serializeRecallAttempt, serializeRecallSet, type HeldAnswerJson, type RecallAttemptJson, type RecallSetJson } from '../../db/serializers/recall';
import type { ChainRevisionJson } from '../../db/serializers/learning';
import { addDays, isMastered, LearningError } from '../learning';
import { loadLearningContext, toEngineRevision } from '../learningDb/common';
import { completeRevisionForUser, rescheduleRevisionForUser } from '../learningDb/revisions.service';
import { aiModel, callClaude, isAiConfigured } from '../claude/client';
import { aiBadRequest, aiConflict, aiFailed, aiNotConfigured, aiNotFound, noContent } from '../claude/errors';
import { assertUnderCap, recordAiUsage } from '../claude/usage.service';
import { docMaterial, earlierQuestions, findRecallRevision, itemTitle, materialOf, settingsForRevision, type RecallRevision } from './material';
import { lessonOf } from '../docs/docTree.service';
import { finishExam, finishTest } from './tests.service';
import { MAX_QUESTIONS, ModelOutputError, parseGradeOutput, parseQuestionsOutput, parseStoredQuestions, responseText, type RecallQuestion } from './output';
import { AGAIN_IN_DAYS, countGrades, intendedEffect, parseStoredOutcome, recallResult, type RecallEffect, type RecallOutcome } from './outcome';
import { gradeRequest, hasEnoughContent, questionsRequest, withRefusalFallbacks, type RecallMaterial } from './prompts';
import { effectiveSettings, reviewQuestionOptions, sameReviewQuiz, type QuizSettings } from './quizSettings';
import { openWeakSpotsOf, weakSpotsAfterAnswer } from '../learningDb/sessions.service';

type SetWithAttempts = RecallSet & { attempts: RecallAttempt[] };

/**
 * A response to a question-writing request (on demand or from a batch) → at most `max` questions (the subject's count);
 * with `choice` (the request asked for multiple choice) the questions with four good options keep them, shuffled.
 */
export function questionsFromMessage(
    message: { stop_reason: string | null; content: ReadonlyArray<{ type: string; text?: unknown }> },
    max: number = MAX_QUESTIONS,
    choice = false
): RecallQuestion[] {
    return parseQuestionsOutput(responseText(message), max, { choice });
}

/**
 * QUIZ_TESTS_PLAN §4.3: a ready set written with other settings than the subject's now, that nobody has answered yet
 * (a null snapshot is the defaults). A set he has started is kept as it is.
 */
function isStale(set: SetWithAttempts, now: QuizSettings): boolean {
    return set.attempts.length === 0 && !sameReviewQuiz(effectiveSettings(set.settings), now);
}

/** An unusable model output as the 502 the app answers with. */
function outputFailure(err: unknown, what: string): unknown {
    if (!(err instanceof ModelOutputError)) return err;
    console.error(`[recall] unusable ${what}: ${err.message}`);
    if (err.reason === 'refused') return aiFailed(`The AI declined to write the ${what} for these notes.`, 'AI_REFUSED');
    return aiFailed(`The AI's ${what} could not be read. Try again.`);
}

const asJson = (value: unknown): Prisma.InputJsonValue => value as Prisma.InputJsonValue;

function liveSet(revisionId: string): Promise<SetWithAttempts | null> {
    return prisma.recallSet.findFirst({ where: { revisionId, finishedAt: null }, orderBy: { createdAt: 'desc' }, include: { attempts: true } });
}

// ─── Start ─────────────────────────────────────────────────────────────

/**
 * POST /api/recall/start { revisionId }. The revision's ready set when there is one (the nightly
 * batch wrote it, or an earlier start did); otherwise the questions are written now.
 * Errors: 404 not the user's revision, 409 NOT_PENDING (already done), 503 AI_NOT_CONFIGURED,
 * 422 NO_CONTENT (under MIN_CONTENT_CHARS), 402 AI_CAP_REACHED, 502 when the model call fails.
 */
export async function startRecall(userId: string, revisionId: string, now: Date = new Date()): Promise<RecallSetJson> {
    const rev = await findRecallRevision(userId, revisionId);
    if (!rev) throw aiNotFound();
    const live = await liveSet(rev.id);
    const { settings } = await settingsForRevision(userId, rev);
    if (live?.status === 'ready') {
        if (!isStale(live, settings)) return serializeRecallSet(live, itemTitle(rev));
        // Written before the settings changed and not started: written again. When that can't run (no AI, the cap, a
        // failed call) the set is still a usable review, so it opens as it is.
        try {
            if (rev.status !== 'pending' || !isAiConfigured()) return serializeRecallSet(live, itemTitle(rev));
            return await writeReviewSet(userId, rev, settings, live, now);
        } catch (err) {
            console.error(`[recall] rewriting the set of revision ${rev.id} for new quiz settings failed: ${err instanceof Error ? err.message : String(err)}`);
            return serializeRecallSet(live, itemTitle(rev));
        }
    }
    if (rev.status !== 'pending') throw aiConflict('This review is already done.', 'NOT_PENDING');
    if (!isAiConfigured()) throw aiNotConfigured();
    return writeReviewSet(userId, rev, settings, live, now);
}

/** Writes the review's questions now, with the subject's settings, and stores them as its live set. */
async function writeReviewSet(userId: string, rev: RecallRevision, settings: QuizSettings, live: SetWithAttempts | null, now: Date): Promise<RecallSetJson> {
    const material = await materialOf(userId, rev);
    if (!hasEnoughContent(material)) throw noContent();
    await assertUnderCap(userId, now);

    const earlier = await earlierQuestions(rev, live?.id);
    const weakSpots = rev.topicId ? (await openWeakSpotsOf(userId, [rev.topicId])).get(rev.topicId) ?? [] : [];
    const options = reviewQuestionOptions(settings);
    const request = questionsRequest({ model: aiModel(), material, cycleNumber: rev.cycleNumber, cycles: rev.cycles, earlier, weakSpots, options });
    const message = await callClaude(userId, withRefusalFallbacks(request), 'recall questions');
    await recordAiUsage(userId, 'recall_questions', message);
    let questions: RecallQuestion[];
    try {
        questions = questionsFromMessage(message, settings.count, settings.answers === 'choice');
    } catch (err) {
        throw outputFailure(err, 'questions');
    }

    const replaceId = live?.status === 'ready' ? live.id : null;
    const setId = await storeReadySet(userId, rev, material, questions, message.model, settings, replaceId);
    const set = await prisma.recallSet.findUniqueOrThrow({ where: { id: setId }, include: { attempts: true } });
    return serializeRecallSet(set, itemTitle(rev));
}

/**
 * Store freshly written questions as the revision's live set (taking over a pending/failed one, or the ready set
 * `replaceId` written with other settings while still nobody has answered it).
 */
async function storeReadySet(
    userId: string,
    rev: RecallRevision,
    material: RecallMaterial,
    questions: RecallQuestion[],
    model: string,
    settings: QuizSettings,
    replaceId: string | null
): Promise<string> {
    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Revision" WHERE "id" = ${rev.id} FOR UPDATE`;
        const live = await tx.recallSet.findFirst({
            where: { revisionId: rev.id, finishedAt: null },
            orderBy: { createdAt: 'desc' },
            select: { id: true, status: true },
        });
        // A concurrent start stored its questions first: use those (this call's usage is recorded). The stale set is
        // replaced only while it is still the live one and unanswered (its row lock keeps an answer from slipping in).
        if (live?.status === 'ready') {
            if (live.id !== replaceId) return live.id;
            await tx.$queryRaw`SELECT "id" FROM "RecallSet" WHERE "id" = ${live.id} FOR UPDATE`;
            if ((await tx.recallAttempt.count({ where: { setId: live.id } })) > 0) return live.id;
        }
        const data = {
            status: 'ready' as const,
            questions: asJson(questions),
            model: model.slice(0, 100),
            batchId: null,
            error: null,
            docId: material.docId,
            cycleNumber: rev.cycleNumber,
            settings: asJson(settings),
        };
        if (live) {
            await tx.recallSet.update({ where: { id: live.id }, data, select: { id: true } });
            return live.id;
        }
        const created = await tx.recallSet.create({ data: { userId, revisionId: rev.id, ...data }, select: { id: true } });
        return created.id;
    });
}

// ─── Answer ────────────────────────────────────────────────────────────

export interface RecallAnswerInput {
    questionId: string;
    answer?: string | undefined;
    selfMark?: 'knew' | 'didnt' | undefined;
    /** QUIZ_TESTS_PLAN §4.3: the chosen option of a multiple-choice question (0 to 3). */
    choice?: number | undefined;
}

interface AttemptData {
    answer: string | null;
    selfMark: 'knew' | 'didnt' | null;
    grade: RecallGrade;
    feedback: string;
    quote: string | null;
}

/**
 * The text a set's answers are graded against: a test's doc (QUIZ_TESTS_PLAN §4.5), else the review's item. An exam's
 * typed answers are graded without the notes (§4.6: against the question's answer key and source quote), which keeps
 * each grading call small.
 */
async function materialForSet(userId: string, set: Pick<RecallSet, 'revisionId' | 'kind' | 'docId'>): Promise<RecallMaterial | null> {
    if (set.kind === 'exam') return null;
    if (set.kind === 'test') return set.docId ? docMaterial(userId, set.docId) : null;
    const rev = set.revisionId ? await findRecallRevision(userId, set.revisionId) : null;
    return rev ? materialOf(userId, rev) : null;
}

/**
 * Where an answer's weak spot opens or clears: a review's topic; a test's lesson (the doc's, or the lesson above a
 * page); an exam question's own lesson (none when the question names none).
 */
async function weakSpotTopicOf(userId: string, set: Pick<RecallSet, 'revisionId' | 'kind' | 'docId'>, question: RecallQuestion): Promise<string | null> {
    if (set.kind === 'exam') return question.docId ? ((await lessonOf(question.docId, userId))?.topicId ?? null) : null;
    if (set.kind === 'test') return set.docId ? ((await lessonOf(set.docId, userId))?.topicId ?? null) : null;
    const rev = set.revisionId ? await prisma.revision.findUnique({ where: { id: set.revisionId }, select: { topicId: true } }) : null;
    return rev?.topicId ?? null;
}

/** A test's or an exam's first answer to a question stands (a second could turn a wrong one right once it is shown). */
const alreadyAnswered = (sitting: string) => aiConflict(`This question of the ${sitting} is answered already.`, 'ALREADY_ANSWERED');

/**
 * POST /api/recall/sets/:id/answer. A self-mark grades without a model call (knew → strong,
 * didnt → weak; the quote is the question's source passage). A typed answer is graded by Claude.
 * Re-answering a review's question replaces its attempt. 409 once the set is finished.
 * QUIZ_TESTS_PLAN Q5: a test or an exam takes no "Knew it" (400 NO_SELF_MARK); "Didn't know" is weak.
 * Stage 5: a chosen option is graded by code, with no model call: strong when it is the right one, else weak; the
 * attempt keeps the option's text. An answer to a multiple-choice question says which option was right (`correct`).
 * Stage 6: in a test or an exam the first answer to a question stands (409 ALREADY_ANSWERED, before any model call).
 * An exam's answer is held (Q6): `{ questionId, held: true }`; its grade, words and right option come with the finish.
 */
export async function answerRecall(userId: string, setId: string, input: RecallAnswerInput, now: Date = new Date()): Promise<RecallAttemptJson | HeldAnswerJson> {
    const set = await prisma.recallSet.findFirst({ where: { id: setId, userId } });
    if (!set) throw aiNotFound();
    const sitting = set.kind;
    if (input.selfMark === 'knew' && set.kind !== 'review') throw aiBadRequest(`${sitting === 'exam' ? 'An' : 'A'} ${sitting} takes an answer or "Didn't know": a self-mark is not a ${sitting}.`, 'NO_SELF_MARK');
    if (set.finishedAt) throw aiConflict(`This ${sitting} is finished.`, 'FINISHED');
    if (set.status !== 'ready') throw aiConflict(`This ${sitting} has no questions yet.`, 'NOT_READY');
    const question = parseStoredQuestions(set.questions).find((q) => q.id === input.questionId);
    if (!question) throw aiBadRequest(`There is no such question in this ${sitting}.`, 'UNKNOWN_QUESTION');
    const firstStands = set.kind !== 'review';
    if (firstStands && (await prisma.recallAttempt.count({ where: { setId, questionId: question.id } })) > 0) throw alreadyAnswered(sitting);

    let attempt: AttemptData;
    if (input.choice !== undefined) {
        if (!question.options || question.correct === undefined) throw aiBadRequest('This question takes a typed answer.', 'NOT_MULTIPLE_CHOICE');
        const chosen = question.options[input.choice];
        if (chosen === undefined) throw aiBadRequest('There is no such option.', 'UNKNOWN_OPTION');
        const right = input.choice === question.correct;
        attempt = {
            answer: chosen,
            selfMark: null,
            grade: right ? 'strong' : 'weak',
            // What a reader of the history (and an agent) sees beside a missed question.
            feedback: right ? '' : `You chose "${chosen}"; the answer is "${question.options[question.correct] ?? ''}".`,
            quote: question.sourceQuote || null,
        };
    } else if (input.selfMark) {
        attempt = {
            answer: null,
            selfMark: input.selfMark,
            grade: input.selfMark === 'knew' ? 'strong' : 'weak',
            feedback: '',
            quote: question.sourceQuote || null,
        };
    } else {
        const answer = input.answer?.trim() ?? '';
        if (!answer) throw aiBadRequest('Send an answer or a self-mark.');
        if (!isAiConfigured()) throw aiNotConfigured();
        await assertUnderCap(userId, now);
        const material = await materialForSet(userId, set);
        const message = await callClaude(userId, withRefusalFallbacks(gradeRequest({ model: aiModel(), material, question, answer })), 'recall grading');
        await recordAiUsage(userId, 'recall_grade', message);
        try {
            attempt = { answer, selfMark: null, ...parseGradeOutput(responseText(message), question.sourceQuote) };
        } catch (err) {
            throw outputFailure(err, 'grade');
        }
    }

    await prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ finishedAt: Date | null }>>`SELECT "finishedAt" FROM "RecallSet" WHERE "id" = ${setId} FOR UPDATE`;
        if (!rows[0]) throw aiNotFound();
        if (rows[0].finishedAt) throw aiConflict(`This ${sitting} is finished.`, 'FINISHED');
        if (firstStands) {
            // Under the set's row lock: a concurrent answer to the same question stored first, so this one is refused.
            if ((await tx.recallAttempt.count({ where: { setId, questionId: question.id } })) > 0) throw alreadyAnswered(sitting);
            await tx.recallAttempt.create({ data: { setId, questionId: question.id, ...attempt }, select: { id: true } });
            return;
        }
        await tx.recallAttempt.upsert({
            where: { setId_questionId: { setId, questionId: question.id } },
            create: { setId, questionId: question.id, ...attempt },
            update: { ...attempt, createdAt: now },
            select: { id: true },
        });
    });
    // Weak spots both ways (SYNC_SPINE_SPEC 1.2): never fails the answer.
    try {
        await weakSpotsAfterAnswer(userId, await weakSpotTopicOf(userId, set, question), question, attempt.grade, now);
    } catch (err) {
        console.error('[recall] weak spots after an answer:', err);
    }
    // Q6: an exam's grade is stored and not shown; nothing of it (nor the right option) leaves before the finish.
    if (set.kind === 'exam') return { questionId: question.id, held: true };
    return serializeRecallAttempt({ questionId: question.id, ...attempt }, question);
}

// ─── Finish ────────────────────────────────────────────────────────────

/** The day the item comes back after a completion: its earliest pending cycle. */
function nextPendingDay(chain: readonly ChainRevisionJson[]): string | null {
    const pending = chain.filter((r) => r.status === 'pending').sort((a, b) => (a.scheduledFor < b.scheduledFor ? -1 : a.scheduledFor > b.scheduledFor ? 1 : a.cycleNumber - b.cycleNumber));
    return pending[0]?.scheduledFor ?? null;
}

/** The schedule as it stands (the revision was marked revised elsewhere during the review). */
async function currentEffect(revisionId: string): Promise<RecallEffect> {
    const rev = await prisma.revision.findUnique({ where: { id: revisionId }, select: { topicId: true, captureId: true } });
    if (!rev) return { kind: 'advanced', nextDay: null };
    const rows = await prisma.revision.findMany({ where: rev.topicId ? { topicId: rev.topicId } : { captureId: rev.captureId }, orderBy: { cycleNumber: 'asc' } });
    const chain = rows.map(toEngineRevision);
    if (isMastered(chain)) return { kind: 'mastered', nextDay: null };
    const next = chain
        .filter((r) => r.status === 'pending')
        .sort((a, b) => (a.scheduledFor < b.scheduledFor ? -1 : a.scheduledFor > b.scheduledFor ? 1 : a.cycleNumber - b.cycleNumber))[0];
    return { kind: 'advanced', nextDay: next?.scheduledFor ?? null };
}

/** Moves the revision with the existing services (streaks, history and undo stay right). */
async function applyResult(userId: string, revisionId: string, result: RecallGrade, now: Date): Promise<RecallEffect> {
    try {
        if (result === 'strong') {
            const done = await completeRevisionForUser(userId, revisionId, now);
            return done.mastered ? { kind: 'mastered', nextDay: null } : { kind: 'advanced', nextDay: nextPendingDay(done.chain) };
        }
        const { today } = await loadLearningContext(userId, now);
        const day = addDays(today, AGAIN_IN_DAYS[result]);
        await rescheduleRevisionForUser(userId, revisionId, day, now);
        return { kind: intendedEffect(result), nextDay: day };
    } catch (err) {
        // Already marked revised (another tab, or "Mark as revised"): leave the schedule alone.
        if (err instanceof LearningError && err.code === 'NOT_PENDING') return currentEffect(revisionId);
        throw err;
    }
}

/**
 * POST /api/recall/sets/:id/finish. Unanswered questions count as weak. Idempotent: the outcome is
 * stored on the set and a second finish returns it (a concurrent second finish re-applies the
 * same effect, which the revision services make a no-op, and gets the first outcome back).
 */
export async function finishRecall(userId: string, setId: string, now: Date = new Date()): Promise<RecallOutcome> {
    const set = await prisma.recallSet.findFirst({ where: { id: setId, userId }, include: { attempts: true } });
    if (!set) throw aiNotFound();
    const stored = parseStoredOutcome(set.outcome);
    if (stored) return stored;
    if (set.status !== 'ready') throw aiConflict('This review has no questions yet.', 'NOT_READY');
    // QUIZ_TESTS_PLAN §4.5-4.6: a test or an exam works out its percent and verdict and moves nothing (an exam adds its
    // lessons' rows and every answer). Only a review moves a revision.
    if (set.kind === 'test') return finishTest(userId, set, now);
    if (set.kind === 'exam') return finishExam(userId, set, now);
    if (!set.revisionId) throw aiConflict('This sitting is not a review.', 'NOT_A_REVIEW');

    const counts = countGrades(
        parseStoredQuestions(set.questions).map((q) => q.id),
        set.attempts
    );
    const result = recallResult(counts);
    const effect = await applyResult(userId, set.revisionId, result, now);
    const outcome: RecallOutcome = { result, effect, counts };

    return prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "RecallSet" WHERE "id" = ${setId} FOR UPDATE`;
        const current = await tx.recallSet.findUnique({ where: { id: setId }, select: { outcome: true } });
        if (!current) throw aiNotFound();
        const first = parseStoredOutcome(current.outcome);
        if (first) return first;
        await tx.recallSet.update({ where: { id: setId }, data: { finishedAt: now, result, outcome: asJson(outcome) }, select: { id: true } });
        return outcome;
    });
}
