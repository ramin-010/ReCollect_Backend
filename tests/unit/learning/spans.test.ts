// TIME_TRUTH_PLAN stage 5: time that ran at the same time is counted once.
import { describe, expect, it } from 'vitest';
import { alongside, cleanSpans, clockMinutes, clockMinutesBy, rowSpans, type RowTime } from '../../../src/services/learning/spans';

const at = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 4, h, m));
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const hookRow = (from: Date, to: Date, project: string): RowTime & { project: string } => ({ key: `cc_${project}`, spans: [[sec(from), sec(to)]], startedAt: from, endedAt: to, minutes: Math.round((to.getTime() - from.getTime()) / 60_000), project });

describe('clockMinutes: the union', () => {
    it('three chats over the same three hours are three hours; each project still has its own three', () => {
        const rows = [hookRow(at(9), at(12), 'erp'), hookRow(at(9), at(12), 'upfly'), hookRow(at(9), at(12), 'kaaga')];
        expect(clockMinutes(rows)).toBe(180);
        expect(Object.fromEntries(clockMinutesBy(rows, (r) => r.project))).toEqual({ erp: 180, upfly: 180, kaaga: 180 });
    });
    it('two rows half overlapping count their union', () => {
        expect(clockMinutes([hookRow(at(9), at(11), 'a'), hookRow(at(10), at(12), 'b')])).toBe(180);
    });
    it('a row without spans is one span of its minutes ending at its end, when that fits inside its own life', () => {
        expect(rowSpans({ key: 'cc_o', startedAt: at(8), endedAt: at(12), minutes: 60 })).toEqual([[sec(at(11)), sec(at(12))]]);
        expect(rowSpans({ key: 'cc_o', startedAt: at(8), endedAt: at(9), minutes: null })).toEqual([]);
        // No end, or minutes longer than the row was open: said how long, not when.
        expect(rowSpans({ key: 'cc_o', startedAt: at(8), endedAt: null, minutes: 30 })).toEqual([]);
        expect(rowSpans({ key: 's_x', startedAt: at(12), endedAt: at(12, 1), minutes: 40 })).toEqual([]);
        // An old row and a new one over the same hour: one hour.
        expect(clockMinutes([{ key: 'cc_old', startedAt: at(11), endedAt: at(12), minutes: 60 }, hookRow(at(11), at(12), 'x')])).toBe(60);
    });
    it('an agent that logged 40 and 30 minutes in two writes at once: 70; its estimated checkpoint beside the hook’s row over the same hour: 60', () => {
        const now = at(12);
        expect(clockMinutes([{ key: 's_w1', startedAt: now, endedAt: now, minutes: 40 }, { key: 's_w2', startedAt: now, endedAt: now, minutes: 30 }])).toBe(70);
        expect(clockMinutes([{ key: 's_c', startedAt: at(11, 10), endedAt: at(12), minutes: 45 }, hookRow(at(11), at(12), 'x')])).toBe(60);
    });
    it('a typed entry (no key) is added, never placed: two typed at once, and one typed while a chat ran (review F1)', () => {
        const typed = (minutes: number): RowTime => ({ key: null, startedAt: at(12), endedAt: null, minutes });
        expect(rowSpans(typed(60))).toEqual([]);
        expect(clockMinutes([typed(60), typed(30)])).toBe(90);
        const chat = hookRow(at(11), at(13), 'x');
        expect(clockMinutes([typed(60), chat])).toBe(180);
        expect(alongside(chat, [chat, typed(60)])).toBe(0);
        expect(Object.fromEntries(clockMinutesBy([typed(60), typed(30), chat], (r) => (r.key ? 'chat' : 'typed')))).toEqual({ typed: 90, chat: 120 });
    });
    it('alongside: how many other rows ran beside one for 5 minutes or more', () => {
        const a = hookRow(at(9), at(12), 'a');
        const rows = [a, hookRow(at(10), at(11), 'b'), hookRow(at(12), at(13), 'c'), hookRow(at(11, 57), at(13), 'd')];
        expect(alongside(a, rows)).toBe(1);
    });
    it('cleanSpans keeps spans near the row and names a cut', () => {
        const start = at(9);
        const { spans, cut } = cleanSpans([[sec(at(9)), sec(at(10))], [sec(at(9)) - 3 * 86400, sec(at(9)) - 3 * 86400 + 60], [5, 5]], start);
        expect(spans).toEqual([[sec(at(9)), sec(at(10))]]);
        expect(cut).toBe(true);
    });
});
