// The phone app's reply to the buddy's line (PHONE_APP_RN_PLAN P10): POST /api/assistant/messages
// { text, line: { dayId, key } } on a new chat keeps that line as the chat's first message, read on the
// server (never taken from the app), so the model and the buddy's ear know what is being answered.
// A line that is not theirs, not there, or only a stand-in opens the chat plain; a running chat ignores it.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import app from '../../src/app';
import { prisma } from '../../src/db/prisma';
import { setAiClientForTests, type AiClient, type BetaMessage, type StreamOptions } from '../../src/services/claude/client';
import { createThread } from '../../src/services/assistant/threads.service';
import { authCookie, createTestUser } from '../helpers/auth';

const message = (text: string): BetaMessage =>
    ({
        id: 'msg_line',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 700, output_tokens: 40, cache_read_input_tokens: 12_000, cache_creation_input_tokens: 0 },
    }) as unknown as BetaMessage;

/** Each request the model got, as text (to see what it was shown and in which order). */
let seen: string[] = [];

beforeAll(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterAll(() => {
    vi.restoreAllMocks();
});
beforeEach(() => {
    process.env.CLAUDE_API_KEY = 'test-key-not-real';
    seen = [];
    setAiClientForTests({
        createMessage: () => Promise.reject(new Error('the streamed call is used')),
        streamMessage: (params: { messages: unknown }, options: StreamOptions) => {
            seen.push(JSON.stringify(params.messages));
            options.onText?.('Good. Friday it is.');
            return Promise.resolve(message('Good. Friday it is.'));
        },
    } as unknown as AiClient);
});
afterEach(() => {
    setAiClientForTests(null);
    process.env.CLAUDE_API_KEY = '';
});

const events = (body: string) =>
    body
        .split('\n\n')
        .filter(Boolean)
        .map((chunk) => {
            const [eventLine, dataLine] = chunk.split('\n');
            return { event: eventLine!.replace('event: ', ''), data: JSON.parse(dataLine!.replace('data: ', '')) };
        });

const say = (cookie: string[], body: Record<string, unknown>) =>
    request(app)
        .post('/api/assistant/messages')
        .set('Cookie', cookie)
        .send(body)
        .buffer(true)
        .parse((r, cb) => {
            let text = '';
            r.on('data', (c: Buffer) => (text += c.toString()));
            r.on('end', () => cb(null, text));
        });

const MORNING = 'You wanted to renew your passport this week. Did the appointment get booked?';
const TIMED = 'The call with the bank is at seven.';

/** A day's step with a morning line, a timed evening line and a stand-in line for the afternoon. */
async function stepFor(userId: string) {
    return prisma.buddyDay.create({
        data: {
            userId,
            day: new Date('2026-12-25T00:00:00Z'),
            kind: 'night',
            model: 'test',
            lines: [
                { slot: 'morning', text: `From your notes: ${MORNING}`, form: 'question', lockOk: true },
                { slot: 'afternoon', text: 'Two reviews left today.', form: 'plain', lockOk: true, fallback: true },
                { slot: 'evening', from: '19:00', until: '21:00', text: TIMED, form: 'observation', lockOk: true },
            ],
        },
    });
}

const stored = async (threadId: string) => (await prisma.assistantMessage.findMany({ where: { threadId }, orderBy: { createdAt: 'asc' }, select: { role: true, text: true } })).map((m) => `${m.role}: ${m.text}`);

describe('A reply to the buddy’s line (the phone app’s Home → Reply)', () => {
    it('opens the new chat with that line, read on the server, and the model sees it before his words', async () => {
        const me = await createTestUser();
        const step = await stepFor(me.id);
        const res = await say(authCookie(me), { text: 'Yes, booked for Friday.', line: { dayId: step.id, key: 'morning' } });
        const all = events(res.body as string);
        const threadId = all.find((e) => e.event === 'thread')?.data._id as string;
        expect(all[all.length - 1]?.event).toBe('done');
        // The label an old line carried is gone, as on every screen that shows it.
        expect(await stored(threadId)).toEqual([`assistant: ${MORNING}`, 'user: Yes, booked for Friday.', 'assistant: Good. Friday it is.']);
        expect(seen).toHaveLength(1);
        expect(seen[0]!.indexOf(MORNING)).toBeGreaterThan(-1);
        expect(seen[0]!.indexOf(MORNING)).toBeLessThan(seen[0]!.indexOf('Yes, booked for Friday.'));
        // The chat reads back with the line first (what the phone shows when it is opened again).
        const read = await request(app).get(`/api/assistant/threads/${threadId}`).set('Cookie', authCookie(me));
        expect(read.body.data.messages.map((m: { role: string }) => m.role)).toEqual(['assistant', 'user', 'assistant']);
    });

    it('names a timed line by its start, as a thumb does', async () => {
        const me = await createTestUser();
        const step = await stepFor(me.id);
        const res = await say(authCookie(me), { text: 'Moved to eight.', line: { dayId: step.id, key: '19:00' } });
        const threadId = events(res.body as string).find((e) => e.event === 'thread')?.data._id as string;
        expect((await stored(threadId))[0]).toBe(`assistant: ${TIMED}`);
    });

    it('opens plain when the line is someone else’s, not there, or only a stand-in', async () => {
        const me = await createTestUser();
        const other = await createTestUser();
        const theirs = await stepFor(other.id);
        const mine = await stepFor(me.id);
        for (const line of [
            { dayId: theirs.id, key: 'morning' },
            { dayId: mine.id, key: 'night' },
            { dayId: mine.id, key: 'afternoon' },
            { dayId: 'nothing-by-this-id', key: 'morning' },
        ]) {
            const res = await say(authCookie(me), { text: 'Hello there.', line });
            const all = events(res.body as string);
            const threadId = all.find((e) => e.event === 'thread')?.data._id as string;
            expect(all[all.length - 1]?.event).toBe('done');
            expect(await stored(threadId)).toEqual(['user: Hello there.', 'assistant: Good. Friday it is.']);
        }
        expect(seen.join('\n')).not.toContain(MORNING);
    });

    it('is ignored in a chat that is already running, and a broken shape is refused before any model call', async () => {
        const me = await createTestUser();
        const step = await stepFor(me.id);
        const thread = await createThread(me.id, 'An earlier chat', null);
        const res = await say(authCookie(me), { threadId: thread._id, text: 'And another thing.', line: { dayId: step.id, key: 'morning' } });
        expect(events(res.body as string).find((e) => e.event === 'done')).toBeTruthy();
        expect(await stored(thread._id)).toEqual(['user: And another thing.', 'assistant: Good. Friday it is.']);

        const before = seen.length;
        const bad = await request(app).post('/api/assistant/messages').set('Cookie', authCookie(me)).send({ text: 'Hi', line: { dayId: step.id } });
        expect(bad.status).toBe(400);
        expect(seen.length).toBe(before);
    });
});
