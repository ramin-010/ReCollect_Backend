// REVISION_SCHEDULE_PLAN §3.3: schedules the user chooses (spaced, on dates, repeating).
import { describe, expect, it } from 'vitest';
import {
    completeRevision,
    describeSchedule,
    isMastered,
    nextOccurrence,
    nextRevisionAction,
    parseSchedule,
    planFor,
    replaceSchedule,
    rescheduleRevision,
    ruleOf,
    startPlan,
    STANDARD,
    samePlan,
    thenDay,
    uncompleteRevision,
    type Revision,
    type ScheduleRule,
} from '../../../src/services/learning';
import { planRank } from '../../../src/services/learning/plan';
import { IST, ist } from './_fixtures';

/** A chain from a rule started on `startDay`: ids r1..rn. */
function chainOf(rule: ScheduleRule, startDay: string): Revision[] {
    return planFor(rule, startDay).map((p) => ({ id: `r${p.cycleNumber}`, topicId: 't1', captureId: null, ...p }));
}

const days = (chain: readonly Revision[]) => Object.fromEntries([...chain].sort((a, b) => a.cycleNumber - b.cycleNumber).map((r) => [r.cycleNumber, r.scheduledFor]));

describe('planFor', () => {
    it('1. the standard rule plans today’s four reviews, cycles 4', () => {
        const rows = planFor(STANDARD, '2026-12-05');
        expect(rows.map((r) => r.scheduledFor)).toEqual(['2026-12-06', '2026-12-08', '2026-12-12', '2026-12-26']);
        expect(rows.every((r) => r.cycles === 4)).toBe(true);
    });
});

describe('spaced', () => {
    it('2. [2, 10]: a late review moves the next by as many days; the second done is mastered', () => {
        const chain = chainOf({ kind: 'spaced', days: [2, 10] }, '2026-12-05');
        expect(days(chain)).toEqual({ 1: '2026-12-07', 2: '2026-12-15' });
        const one = completeRevision(chain, 'r1', ist('2026-12-10', '09:00'), IST);
        expect(days(one.revisions)).toEqual({ 1: '2026-12-07', 2: '2026-12-18' });
        expect(one.mastered).toBe(false);
        expect(completeRevision(one.revisions, 'r2', ist('2026-12-18', '09:00'), IST).mastered).toBe(true);
    });

    it('3. six gaps: review 4 done is not mastered, review 6 is', () => {
        let chain = chainOf({ kind: 'spaced', days: [1, 2, 4, 8, 16, 32] }, '2026-12-05');
        for (const n of [1, 2, 3, 4]) chain = completeRevision(chain, `r${n}`, ist('2026-12-30', '09:00'), IST).revisions;
        expect(isMastered(chain)).toBe(false);
        for (const n of [5, 6]) chain = completeRevision(chain, `r${n}`, ist('2027-02-01', '09:00'), IST).revisions;
        expect(isMastered(chain)).toBe(true);
    });
});

describe('on set dates', () => {
    const rule: ScheduleRule = { kind: 'dates', dates: ['2026-12-10', '2026-12-12', '2027-01-04'] };

    it('4. a late review moves nothing; moving one past the next pushes that one a day after; undo moves nothing', () => {
        const chain = chainOf(rule, '2026-12-05');
        const late = completeRevision(chain, 'r1', ist('2026-12-11', '20:00'), IST);
        expect(days(late.revisions)).toEqual({ 1: '2026-12-10', 2: '2026-12-12', 3: '2027-01-04' });
        expect(days(uncompleteRevision(late.revisions, 'r1', late.undo, IST).revisions)).toEqual(days(chain));
        const moved = rescheduleRevision(chain, 'r1', '2026-12-13');
        expect(days(moved.revisions)).toEqual({ 1: '2026-12-13', 2: '2026-12-14', 3: '2027-01-04' });
    });
});

describe('repeating', () => {
    it('5. weekly Monday + Thursday from a Friday: Monday first; done late on Tuesday → Thursday; done early on Sunday → Thursday', () => {
        const rule: ScheduleRule = { kind: 'weekly', weekdays: [1, 4] };
        const chain = chainOf(rule, '2026-12-04'); // a Friday
        expect(chain).toHaveLength(1);
        expect(chain[0]!.scheduledFor).toBe('2026-12-07'); // Monday
        expect(chain[0]!.cycles).toBeNull();
        expect(completeRevision(chain, 'r1', ist('2026-12-08', '09:00'), IST, rule).spawn?.scheduledFor).toBe('2026-12-10');
        expect(completeRevision(chain, 'r1', ist('2026-12-06', '09:00'), IST, rule).spawn?.scheduledFor).toBe('2026-12-10');
    });

    it('6. monthly on the 31st: the month’s last day when it is shorter', () => {
        const rule: ScheduleRule = { kind: 'monthly', day: 31 };
        expect(nextOccurrence(rule, '2027-01-30')).toBe('2027-01-31');
        expect(nextOccurrence(rule, '2027-01-31')).toBe('2027-02-28');
        expect(nextOccurrence(rule, '2028-01-31')).toBe('2028-02-29');
        expect(nextOccurrence(rule, '2027-02-28')).toBe('2027-03-31');
    });

    it('7. every 14 days counts from the day it was done', () => {
        const rule: ScheduleRule = { kind: 'every', days: 14 };
        const chain = chainOf(rule, '2026-12-05');
        expect(chain[0]!.scheduledFor).toBe('2026-12-19');
        expect(completeRevision(chain, 'r1', ist('2026-12-22', '09:00'), IST, rule).spawn?.scheduledFor).toBe('2027-01-05');
    });

    it('8. never mastered; each completion makes the next; a later done review blocks the undo', () => {
        const rule: ScheduleRule = { kind: 'every', days: 7 };
        let chain = chainOf(rule, '2026-12-05');
        for (let n = 1; n <= 3; n++) {
            const res = completeRevision(chain, `r${n}`, ist('2026-12-31', '09:00'), IST, rule);
            expect(res.mastered).toBe(false);
            expect(res.spawn?.cycleNumber).toBe(n + 1);
            chain = [...res.revisions, { id: `r${n + 1}`, topicId: 't1', captureId: null, ...res.spawn! }];
        }
        expect(isMastered(chain)).toBe(false);
        expect(() => uncompleteRevision(chain, 'r1', null, IST)).toThrow(expect.objectContaining({ code: 'LATER_CYCLE_DONE' }));
        expect(() => completeRevision(chain, 'r4', ist('2027-01-10', '09:00'), IST)).toThrow(expect.objectContaining({ code: 'RULE_NEEDED' }));
    });
});

describe('changing, stopping, starting again', () => {
    it('9. replaceSchedule keeps the done reviews and numbers on', () => {
        let chain = chainOf(STANDARD, '2026-11-01');
        chain = completeRevision(chain, 'r1', ist('2026-11-02', '09:00'), IST).revisions;
        chain = completeRevision(chain, 'r2', ist('2026-11-04', '09:00'), IST).revisions;
        const r = replaceSchedule(chain, { kind: 'spaced', days: [5] }, '2026-12-05');
        expect(r.removeIds.sort()).toEqual(['r3', 'r4']);
        expect(r.add).toEqual([{ cycleNumber: 3, intervalDays: 5, scheduledFor: '2026-12-10', status: 'pending', completedAt: null, cycles: 3 }]);
        expect(r.cycles).toBe(3);
    });

    it('10. start again after done reviews numbers on; with a pending review it throws', () => {
        const chain = chainOf({ kind: 'spaced', days: [1] }, '2026-11-01');
        const done = completeRevision(chain, 'r1', ist('2026-11-02', '09:00'), IST).revisions;
        const again = startPlan('2026-12-05', done, { kind: 'spaced', days: [2, 4] });
        expect(again.rows.map((r) => [r.cycleNumber, r.scheduledFor])).toEqual([
            [2, '2026-12-07'],
            [3, '2026-12-09'],
        ]);
        expect(again.cyclesPatch).toBe(3);
        expect(() => startPlan('2026-12-05', chain, STANDARD)).toThrow(expect.objectContaining({ code: 'ALREADY_STARTED' }));
    });

    it('12. a stopped chain is completed with stopped; a mastered one without', () => {
        const chain = chainOf({ kind: 'spaced', days: [1, 3] }, '2026-11-01');
        const one = completeRevision(chain, 'r1', ist('2026-11-02', '09:00'), IST).revisions;
        expect(nextRevisionAction(one.filter((r) => r.status === 'done'), '2026-12-05')).toEqual({ kind: 'completed', stopped: true });
        const both = completeRevision(one, 'r2', ist('2026-11-04', '09:00'), IST).revisions;
        expect(nextRevisionAction(both, '2026-12-05')).toEqual({ kind: 'completed', stopped: false });
    });
});

describe('parseSchedule', () => {
    const today = '2026-12-05';
    it('11. refuses each bad schedule with a sentence', () => {
        const bads: unknown[] = [
            null,
            { kind: 'spaced', days: [] },
            { kind: 'spaced', days: Array.from({ length: 13 }, (_, i) => i + 1) },
            { kind: 'spaced', days: [3, 1] },
            { kind: 'dates', dates: ['2026-12-01'] },
            { kind: 'weekly', weekdays: [8] },
            { kind: 'monthly', day: 32 },
            { kind: 'every', days: 1 },
        ];
        for (const b of bads) expect(() => parseSchedule(b, today)).toThrow(expect.objectContaining({ code: 'BAD_SCHEDULE', message: expect.stringMatching(/\w+.*\./) }));
        expect(() => parseSchedule({ kind: 'dates', dates: ['2026-12-10'] }, today, { allowDates: false })).toThrow(expect.objectContaining({ code: 'BAD_SCHEDULE' }));
    });

    it('accepts and normalises', () => {
        expect(parseSchedule({ kind: 'weekly', weekdays: [4, 1, 4] }, today)).toEqual({ kind: 'weekly', weekdays: [1, 4] });
        expect(describeSchedule(STANDARD)).toBe('1, 3, 7 and 21 days');
        expect(describeSchedule({ kind: 'weekly', weekdays: [1, 4] })).toBe('every Monday and Thursday');
        expect(describeSchedule({ kind: 'monthly', day: 15 })).toBe('the 15th of every month');
        expect(describeSchedule({ kind: 'dates', dates: ['2026-12-10', '2026-12-11', '2026-12-12'] })).toBe('3 set days');
    });
});

describe('ruleOf', () => {
    it('a stored rule of any kind reads back as saved (set dates too); nothing stored is the standard', () => {
        const rules: ScheduleRule[] = [
            { kind: 'spaced', days: [2, 9] },
            { kind: 'dates', dates: ['2026-12-10', '2027-03-01'] },
            { kind: 'weekly', weekdays: [1, 4] },
            { kind: 'monthly', day: 31 },
            { kind: 'every', days: 14 },
        ];
        for (const r of rules) expect(ruleOf(JSON.parse(JSON.stringify(r)))).toEqual(r);
        expect(ruleOf(null)).toEqual(STANDARD);
        expect(ruleOf({ kind: 'nonsense' })).toEqual(STANDARD);
    });
});

describe('thenDay', () => {
    it('spaced re-anchors, dates keep, repeating follows the rule, the last review has none', () => {
        const spaced = chainOf(STANDARD, '2026-12-01');
        expect(thenDay(spaced, 'r1', '2026-12-05')).toBe('2026-12-07');
        expect(thenDay(spaced, 'r4', '2026-12-05')).toBeNull();
        const dates = chainOf({ kind: 'dates', dates: ['2026-12-10', '2026-12-20'] }, '2026-12-05');
        expect(thenDay(dates, 'r1', '2026-12-10')).toBe('2026-12-20');
        const rule: ScheduleRule = { kind: 'every', days: 7 };
        expect(thenDay(chainOf(rule, '2026-12-05'), 'r1', '2026-12-12', rule)).toBe('2026-12-19');
    });
});

// REVISION_SCHEDULE_PLAN §11 (B6, B9): two plans in one chain; a repeating review's place in the plan.
describe('two plans in one chain (§11, B6)', () => {
    const month = new Date('2026-11-05T06:00:00Z');
    const now = new Date('2026-12-05T06:00:00Z');
    it('a review done late moves the later reviews of its own plan, never the next plan’s', () => {
        const chain: Revision[] = [
            { id: 'r1', topicId: 't1', captureId: null, cycleNumber: 1, intervalDays: 1, scheduledFor: '2026-11-06', status: 'done', completedAt: month, cycles: 4, createdAt: month },
            { id: 'r2', topicId: 't1', captureId: null, cycleNumber: 2, intervalDays: 3, scheduledFor: '2026-11-08', status: 'pending', completedAt: null, cycles: 4, createdAt: month },
            { id: 'r3', topicId: 't1', captureId: null, cycleNumber: 3, intervalDays: 7, scheduledFor: '2026-12-12', status: 'pending', completedAt: null, cycles: 4, createdAt: now },
            { id: 'r4', topicId: 't1', captureId: null, cycleNumber: 4, intervalDays: 21, scheduledFor: '2026-12-26', status: 'pending', completedAt: null, cycles: 4, createdAt: now },
        ];
        const done = completeRevision(chain, 'r2', now, IST);
        expect(done.patches).toEqual([{ id: 'r2', status: 'done', completedAt: now }]);
        expect(thenDay(chain, 'r2', '2026-12-05')).toBe('2026-12-12');
    });

    it('rows without a stamp (an older caller) move as before', () => {
        const chain = chainOf({ kind: 'spaced', days: [1, 3, 7] }, '2026-12-01');
        const done = completeRevision(chain, 'r1', ist('2026-12-05', '10:00'), IST);
        expect(days(done.revisions)).toMatchObject({ 2: '2026-12-07', 3: '2026-12-11' });
    });

    it('samePlan: within a minute is one plan', () => {
        expect(samePlan({ createdAt: new Date(0) }, { createdAt: new Date(59_000) })).toBe(true);
        expect(samePlan({ createdAt: new Date(0) }, { createdAt: new Date(61_000) })).toBe(false);
        expect(samePlan({}, { createdAt: new Date(0) })).toBe(true);
    });
});

describe('a repeating review in the plan (§11, B9)', () => {
    it('ranks as a first review, not by its ever-growing number', () => {
        expect(planRank({ cycleNumber: 9, cycles: null })).toBe(1);
        expect(planRank({ cycleNumber: 3, cycles: 4 })).toBe(3);
        expect(planRank({ cycleNumber: 3 })).toBe(3);
    });
});
