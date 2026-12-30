// What the phone app reads (PHONE_APP_RN_PLAN P9). The app lives in another repository and is installed on phones: a
// field renamed or dropped here would show only there, on a version nobody can change from the server. So every
// field its screens read (phone/src/api/types.ts) is pinned here, from the real answer of the real route.
// More fields may be added freely. A test that fails here means: keep the old field until no phone reads it.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { prisma } from '../../src/db/prisma';
import { addMessage, createThread } from '../../src/services/assistant/threads.service';
import type { SafeUser } from '../../src/services/users/users.service';
import { createTestUser } from '../helpers/auth';
import { api } from '../helpers/learning';

const id = z.string().min(1);
const iso = z.iso.datetime({ offset: true });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}/);
const o = z.looseObject;
/** At least one, so that an empty list never passes for a kept promise. */
const some = <T extends z.ZodType>(item: T) => z.array(item).min(1);

const planItem = o({ _id: id, title: z.string(), cycleNumber: z.number(), cycles: z.number().nullable(), docId: id.nullable(), subject: o({ _id: id, name: z.string() }).nullable() });
const thread = o({
    _id: id,
    title: z.string(),
    stage: z.enum(['noticed', 'active', 'committed', 'paused', 'done', 'dropped']),
    sensitive: z.boolean(),
    firstDay: day,
    lookAgainOn: day.nullable(),
    last: z.array(o({ day, kind: z.string(), text: z.string() })),
    noAsk: z.boolean(),
    onScreens: z.boolean(),
    quietUntil: iso.nullable(),
});
const tool = o({ name: z.string(), level: z.number(), result: z.string(), ok: z.boolean() });
const chatMessage = o({ _id: id, role: z.enum(['user', 'assistant']), text: z.string(), tools: z.array(tool), createdAt: iso });
const settings = o({ enabled: z.boolean(), paused: z.boolean(), name: z.string().nullable(), tone: z.enum(['candid', 'gentle', 'bro']), asksOn: z.boolean() });

let me: SafeUser;
let docId: string;
let followId: string;
let chatId: string;

/** The route's data, after its shape was checked. */
async function read<T extends z.ZodType>(path: string, shape: T): Promise<z.infer<T>> {
    const res = await api(me).get(path);
    expect(res.status, path).toBe(200);
    expect(res.body.success, path).toBe(true);
    const got = shape.safeParse(res.body.data);
    if (!got.success) throw new Error(`${path}: ${z.prettifyError(got.error)}\n${JSON.stringify(res.body.data).slice(0, 600)}`);
    return got.data;
}
async function make(path: string, body: Record<string, unknown>) {
    const res = await api(me).post(path).send(body);
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
    return res.body.data;
}

beforeAll(async () => {
    process.env.CLAUDE_API_KEY = 'test-key-not-real'; // nothing here calls a model
    // Two in the afternoon of the day it runs (only the clock is held): at night the buddy says nothing.
    const indiaDay = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${indiaDay}T14:00:00+05:30`) });
    me = await createTestUser();
    const soon = new Date(Date.now() + 60_000).toISOString();
    await make('/api/todos', { title: 'Renew the passport', dueDate: soon });
    await make('/api/focus', { text: 'Finish the slides' });
    const subject = await make('/api/subjects', { name: 'Spanish' });
    docId = (await make('/api/docs', { title: 'Ordering food' }))._id;
    await make('/api/topics', { subjectId: subject._id, docId, startRevisions: true });
    followId = (await make('/api/buddy/threads', { title: 'Walk every evening' }))._id;
    await make('/api/buddy/memories', { text: 'Does not eat mushrooms', kind: 'fact' });

    const { timezone } = await prisma.user.findUniqueOrThrow({ where: { id: me.id }, select: { timezone: true } });
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const today = new Date(`${local}T00:00:00Z`);
    await prisma.revision.updateMany({ where: { userId: me.id, cycleNumber: 1 }, data: { scheduledFor: today } });
    // The first chat with their own words in it.
    const chat = await createThread(me.id, 'What is on today?');
    chatId = chat._id;
    await addMessage(me.id, chatId, { role: 'user', text: 'What is on today?' });
    await addMessage(me.id, chatId, { role: 'assistant', text: 'Two things.', tools: [{ name: 'get_today', level: 1, input: '{}', result: 'Two things', ok: true }] });
    // What the buddy says and asks.
    await prisma.buddyState.upsert({ where: { userId: me.id }, create: { userId: me.id, enabled: true, loop: true }, update: { enabled: true, paused: false, loop: true } });
    await prisma.buddyDay.create({ data: { userId: me.id, day: today, kind: 'night', model: 'test', lines: ['morning', 'afternoon', 'evening'].map((slot) => ({ slot, text: 'A quiet start.', form: 'observation', lockOk: true })) } });
    await prisma.buddyAsk.create({
        data: { userId: me.id, threadId: followId, text: 'Did you get your walk in?', answers: [{ label: 'Yes', meaning: 'done' }], fromAt: new Date(Date.now() - 60_000), untilAt: new Date(Date.now() + 3600_000), state: 'open', lockOk: true },
    });
});

afterAll(() => {
    vi.useRealTimers();
    process.env.CLAUDE_API_KEY = '';
});

describe('what the phone app reads', () => {
    it('who is signed in', async () => {
        await read('/api/get-me', o({ user: o({ _id: id, name: z.string(), email: z.string() }) }));
    });

    it('Home: the day', async () => {
        await make('/api/learning/ensure-today', {});
        await read(
            '/api/today',
            o({
                today: day,
                timezone: z.string(),
                plan: o({ planned: some(planItem), doneToday: z.array(planItem) }),
                revisions: o({ dueToday: z.array(planItem), overdue: z.array(planItem), doneToday: z.array(planItem) }),
                focus: o({ items: some(o({ _id: id, text: z.string(), done: z.boolean() })) }),
                tasks: some(o({ _id: id, title: z.string(), status: z.string(), dueDate: iso.nullable(), completedAt: iso.nullable() })),
            }),
        );
    });

    it('Home: today’s reminders', async () => {
        const at = new Date(Date.now() + 1000);
        await make('/api/reminders', { title: 'Take the medicine', at: at.toISOString(), ring: true });
        await read('/api/reminders/today', o({ items: some(o({ _id: id, at: iso, text: z.string(), ring: z.boolean(), repeat: z.string().nullable(), past: z.boolean(), by: z.enum(['you', 'buddy']) })) }));
    });

    it('Home: what Kaaga says and asks', async () => {
        await read(
            '/api/buddy/today',
            o({
                enabled: z.literal(true),
                paused: z.boolean(),
                name: z.string().nullable(),
                line: o({ slot: z.string(), text: z.string(), dayId: id }),
                asks: some(o({ _id: id, text: z.string(), answers: some(o({ label: z.string() })), threadId: id.nullable(), until: iso })),
            }),
        );
    });

    it('the conversation', async () => {
        await read('/api/assistant/threads', some(o({ _id: id, title: z.string(), createdAt: iso, updatedAt: iso })));
        const chat = await read(`/api/assistant/threads/${chatId}`, o({ _id: id, title: z.string(), messages: some(chatMessage) }));
        expect(chat.messages.some((m) => m.tools.length > 0)).toBe(true);
        await read('/api/ai/access', o({ source: z.enum(['none', 'own_key', 'house']), state: z.string() }));
        await read('/api/ai/usage', o({ spentUsd: z.number(), capUsd: z.number() }));
    });

    it('Library', async () => {
        await read('/api/docs', some(o({ _id: id, title: z.string(), updatedAt: iso, trashedAt: iso.nullable(), parentId: id.nullable(), folderId: id.nullable() })));
        await read('/api/docs/search?q=ordering', some(o({ _id: id, title: z.string(), updatedAt: iso, snippet: z.string(), marks: z.array(z.tuple([z.number(), z.number()])), path: z.array(z.string()) })));
        await read('/api/docs/previews', z.record(z.string(), z.array(o({ t: z.string(), text: z.string() }))));
    });

    it('You: what Kaaga follows and keeps', async () => {
        await read('/api/buddy/threads?limit=50', some(thread));
        await read(`/api/buddy/threads/${followId}`, thread.extend({ history: z.array(o({ day, kind: z.string(), text: z.string(), via: z.string() })) }));
        await read(
            '/api/buddy/you',
            o({
                settings,
                memories: some(o({ _id: id, text: z.string(), status: z.string(), lasting: z.boolean(), byUser: z.boolean(), source: z.string(), sensitivity: z.enum(['open', 'private']), firstSeenDay: day })),
                sources: z.array(o({ source: z.string(), last: z.string().nullable(), seen7: z.number(), silent: z.boolean() })),
            }),
        );
    });

    it('Settings and Look: the changes answer with the settings, a code for this phone, the styles', async () => {
        const changed = await api(me).patch('/api/buddy/settings').send({ tone: 'gentle' });
        expect(settings.safeParse(changed.body.data).success).toBe(true);
        expect(changed.body.data.tone).toBe('gentle');
        expect(o({ token: z.string().min(20) }).safeParse(await make('/api/tokens', { name: 'Phone app', scopes: ['ambient'] })).success).toBe(true);
        await read('/api/ambient/styles', some(o({ id, name: z.string(), colors: some(o({ id, name: z.string(), swatch: z.string() })) })));
    });
});
