// QUIZ_TESTS_PLAN §4.7 and §5.3 (stage 3): a test a chat ran (agents), and reading tests (the app and agents).
// §4.5 and §5.2 (stage 4): the app's own test, started or resumed, and an unfinished one deleted (cookie only).
// Thin: validate with zod, call services/recall/tests.service.ts and testResults.service.ts.
import { z } from 'zod';
import { requireUser } from '../middlwares/auth';
import { agentActor } from '../services/agent/agentEditLog';
import { TEST_ANSWER_MAX, TEST_FEEDBACK_MAX, TEST_PROMPT_MAX, TEST_QUESTIONS_MAX, discardTest, recordAgentTest, startExam, startTest } from '../services/recall/tests.service';
import { docTests, testSummary } from '../services/recall/testResults.service';
import { handler, ok, parse, zId } from './learning/common';

const questionSchema = z.object({
    prompt: z.string().trim().min(1, 'A question needs its words').max(TEST_PROMPT_MAX),
    answer: z.string().max(TEST_ANSWER_MAX).optional(),
    grade: z.enum(['strong', 'partial', 'weak']),
    feedback: z.string().max(TEST_FEEDBACK_MAX).optional(),
    docId: zId.optional(),
});

const recordSchema = z
    .object({
        docId: zId.optional(),
        subject: z.string().trim().min(1).max(100).optional(),
        questions: z.array(questionSchema).min(1, 'Send at least one question').max(TEST_QUESTIONS_MAX),
    })
    .refine((v) => Number(!!v.docId) + Number(!!v.subject) === 1, 'Send docId (a test on a doc) or subject (an exam on a subject), one of them');

/** POST /api/agent/tests { docId? | subject?, questions: [{ prompt, answer?, grade, feedback?, docId? }] } (201) */
export const recordTest = handler(async (req, res) => {
    ok(res, await recordAgentTest(agentActor(req), parse(recordSchema, req.body)), 201);
});

/** A test of a doc, or (stage 6) an exam on a subject's lessons: exactly one of docId and subjectId. */
const startSchema = z.union([
    z.strictObject({ docId: zId, fresh: z.boolean().optional() }),
    z.strictObject({ subjectId: zId, topicIds: z.array(zId).max(200).optional(), fresh: z.boolean().optional() }),
]);

/**
 * POST /api/tests { docId, fresh? } → the test's set (Recall's set JSON, kind test): resumed, or written now.
 * POST /api/tests { subjectId, topicIds?, fresh? } → the exam's set (kind exam) with its lessons and those left out.
 */
export const startTestHandler = handler(async (req, res) => {
    const body = parse(startSchema, req.body);
    const userId = requireUser(req).id;
    ok(res, 'subjectId' in body ? await startExam(userId, body) : await startTest(userId, body));
});

/** DELETE /api/tests/:id → { deleted: true } (an unfinished app test of his). */
export const discardTestHandler = handler(async (req, res) => {
    const { id } = parse(z.object({ id: zId }), req.params);
    ok(res, await discardTest(requireUser(req).id, id));
});

/** GET /api/tests?docId= */
export const docTestsHandler = handler(async (req, res) => {
    const { docId } = parse(z.object({ docId: zId }), req.query);
    ok(res, await docTests(requireUser(req).id, docId));
});

/** GET /api/tests/summary?subjectId= */
export const testSummaryHandler = handler(async (req, res) => {
    const { subjectId } = parse(z.object({ subjectId: zId }), req.query);
    ok(res, await testSummary(requireUser(req).id, subjectId));
});
