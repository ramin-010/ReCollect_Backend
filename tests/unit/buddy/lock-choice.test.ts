// The pin or the buddy's line (11-29, the owner: "the buddy should decide which weighs more at the moment"). On his
// account a chat's standing pins covered 13 hours a day for three days, and no line of the buddy's reached the lock screen.
import { describe, expect, it } from 'vitest';
import { LINE_TURN_MIN, PIN_FRESH_MS, lockChoice, pinKind, type ActivePin } from '../../../src/services/reminders/lockPins.service';

const at = (h: number, m = 0) => new Date(Date.UTC(2026, 10, 27, h, m));
const iso = (h: number, m = 0) => at(h, m).toISOString();
const pin = (over: Partial<ActivePin> = {}): ActivePin => ({ id: 'p1', text: 'Easy now or glad later?', until: iso(12), kind: 'standing', ageMs: 3600_000, ...over });

describe('what a pin is', () => {
    const made = at(4);
    it('one day and at most two hours: a reminder; longer or repeating: standing', () => {
        expect(pinKind({ fromMin: 1182, toMin: 1260, days: [], untilDay: new Date(Date.UTC(2026, 10, 27)), createdAt: made })).toBe('reminder');
        expect(pinKind({ fromMin: 720, toMin: 1050, days: [], untilDay: new Date(Date.UTC(2026, 10, 27)), createdAt: made })).toBe('standing');
        expect(pinKind({ fromMin: 1320, toMin: 1380, days: [0, 5, 6], untilDay: null, createdAt: made })).toBe('standing');
        expect(pinKind({ fromMin: 600, toMin: 660, days: [], untilDay: new Date(Date.UTC(2026, 11, 5)), createdAt: made })).toBe('standing');
        // The whole day (from == to), and a window across midnight.
        expect(pinKind({ fromMin: 0, toMin: 0, days: [], untilDay: null, createdAt: made })).toBe('standing');
        expect(pinKind({ fromMin: 1410, toMin: 30, days: [], untilDay: null, createdAt: made })).toBe('reminder');
    });
});

describe('the lock screen’s choice', () => {
    const line = { since: iso(9, 30), until: iso(12) };

    it('no pin: an open question, else the line, else nothing', () => {
        expect(lockChoice({ pin: null, line, ask: { until: iso(11) }, nextLineAt: null, now: at(10) })).toEqual({ show: 'ask', until: iso(11) });
        expect(lockChoice({ pin: null, line, ask: null, nextLineAt: null, now: at(10) })).toEqual({ show: 'line', until: iso(12) });
        expect(lockChoice({ pin: null, line: null, ask: null, nextLineAt: null, now: at(10) })).toEqual({ show: 'none', until: null });
    });

    it('a reminder pin wins its window, whatever the buddy has', () => {
        const p = pin({ kind: 'reminder', until: iso(11) });
        expect(lockChoice({ pin: p, line, ask: { until: iso(11) }, nextLineAt: null, now: at(10) })).toEqual({ show: 'pin', until: iso(11) });
    });

    it('a standing pin gives each line the first part of its hours, then is back', () => {
        const p = pin();
        // 09:30 to 11:00 is the line's turn.
        expect(lockChoice({ pin: p, line, ask: null, nextLineAt: null, now: at(9, 40) })).toEqual({ show: 'line', until: at(9, 30 + LINE_TURN_MIN).toISOString() });
        expect(lockChoice({ pin: p, line, ask: null, nextLineAt: null, now: at(11, 5) })).toEqual({ show: 'pin', until: iso(12) });
        // A short line keeps only its own hours.
        expect(lockChoice({ pin: p, line: { since: iso(9, 30), until: iso(10) }, ask: null, nextLineAt: null, now: at(9, 40) })).toEqual({ show: 'line', until: iso(10) });
    });

    it('the pin’s turn ends where the next line begins, so the phone asks again', () => {
        expect(lockChoice({ pin: pin({ until: iso(17, 30) }), line: null, ask: null, nextLineAt: iso(15), now: at(13) })).toEqual({ show: 'pin', until: iso(15) });
        expect(lockChoice({ pin: pin({ until: iso(14) }), line: null, ask: null, nextLineAt: iso(15), now: at(13) })).toEqual({ show: 'pin', until: iso(14) });
    });

    it('an open question takes a standing pin’s place', () => {
        expect(lockChoice({ pin: pin(), line, ask: { until: iso(11) }, nextLineAt: null, now: at(10, 30) })).toEqual({ show: 'ask', until: iso(11) });
    });

    it('a standing pin older than two days gives a line all of its hours', () => {
        const old = pin({ ageMs: PIN_FRESH_MS + 1 });
        expect(lockChoice({ pin: old, line, ask: null, nextLineAt: null, now: at(11, 30) })).toEqual({ show: 'line', until: iso(12) });
        expect(lockChoice({ pin: old, line: null, ask: null, nextLineAt: null, now: at(11, 30) })).toEqual({ show: 'pin', until: iso(12) });
    });
});
