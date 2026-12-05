/**
 * Revision schedules the user chooses (REVISION_SCHEDULE_PLAN §3.1). Pure.
 *
 * Three kinds (R5):
 *   - spaced: gaps in days from the start (1, 3, 7, 21 by default); a late or early review moves the later ones;
 *   - dates: set days; nothing moves;
 *   - repeating (weekly / monthly / every N days): one coming review at a time, until Stop (R6).
 *
 * The rows say which kind a chain is, so the engine's operations need no rule except to make a repeating chain's
 * next review: `intervalDays > 0` is spaced, `intervalDays === 0` a set date or a repeating review, `cycles === null`
 * repeating.
 */
import { LearningError } from './errors';
import { addDays, assertDay, endOfMonth, isValidDay, weekday, type DayString } from './time';

export type ScheduleRule =
  | { kind: 'spaced'; days: number[] }
  | { kind: 'dates'; dates: DayString[] }
  /** 1 = Monday … 7 = Sunday, sorted. */
  | { kind: 'weekly'; weekdays: number[] }
  /** 1..31; the month's last day when it is shorter. */
  | { kind: 'monthly'; day: number }
  | { kind: 'every'; days: number };

export const STANDARD_DAYS: readonly number[] = Object.freeze([1, 3, 7, 21]);
export const STANDARD: ScheduleRule = Object.freeze({ kind: 'spaced', days: [...STANDARD_DAYS] }) as ScheduleRule;
export const MAX_REVIEWS = 12;
export const MAX_DAYS_AHEAD = 730;

/** A row to insert (the engine's PlannedRevision). */
export interface PlannedReview {
  cycleNumber: number;
  intervalDays: number;
  scheduledFor: DayString;
  status: 'pending';
  completedAt: null;
  /** How many reviews the chain has; null on a repeating schedule. */
  cycles: number | null;
}

const bad = (message: string): never => {
  throw new LearningError('BAD_SCHEDULE', message);
};

const isWhole = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n);

function rising(list: readonly (number | string)[]): boolean {
  for (let i = 1; i < list.length; i++) if (!(list[i]! > list[i - 1]!)) return false;
  return true;
}

/**
 * A schedule from a request body, checked: throws BAD_SCHEDULE with a sentence the UI can show. `today` bounds a
 * set date (after today, at most MAX_DAYS_AHEAD ahead).
 */
export function parseSchedule(input: unknown, today: DayString, opts: { allowDates?: boolean; stored?: boolean } = {}): ScheduleRule {
  assertDay(today);
  if (!input || typeof input !== 'object') return bad('A schedule needs a kind: spaced, dates, weekly, monthly or every.');
  const o = input as Record<string, unknown>;
  switch (o['kind']) {
    case 'spaced': {
      const days = o['days'];
      if (!Array.isArray(days) || days.length === 0) return bad('Add at least one review.');
      if (days.length > MAX_REVIEWS) return bad(`At most ${MAX_REVIEWS} reviews.`);
      if (!days.every((d) => isWhole(d) && d >= 1 && d <= MAX_DAYS_AHEAD)) return bad(`Each gap is a whole number of days from 1 to ${MAX_DAYS_AHEAD}.`);
      if (!rising(days as number[])) return bad('The days must go up: each review after the one before.');
      return { kind: 'spaced', days: [...(days as number[])] };
    }
    case 'dates': {
      if (opts.allowDates === false) return bad('A default schedule can’t hold set dates.');
      const dates = o['dates'];
      if (!Array.isArray(dates) || dates.length === 0) return bad('Pick at least one day.');
      if (dates.length > MAX_REVIEWS) return bad(`At most ${MAX_REVIEWS} days.`);
      if (!dates.every((d) => isValidDay(d))) return bad('Each day is written YYYY-MM-DD.');
      // A rule read back from storage keeps its days (they were checked when it was saved, against that day).
      const last = addDays(today, MAX_DAYS_AHEAD);
      if (!opts.stored && !dates.every((d) => (d as string) > today && (d as string) <= last)) return bad('Pick days after today, at most two years ahead.');
      if (!rising(dates as string[])) return bad('Each day once, in order.');
      return { kind: 'dates', dates: [...(dates as DayString[])] };
    }
    case 'weekly': {
      const w = o['weekdays'];
      if (!Array.isArray(w) || w.length === 0) return bad('Pick at least one weekday.');
      if (!w.every((d) => isWhole(d) && d >= 1 && d <= 7)) return bad('Weekdays are 1 (Monday) to 7 (Sunday).');
      const set = [...new Set(w as number[])].sort((a, b) => a - b);
      return { kind: 'weekly', weekdays: set };
    }
    case 'monthly': {
      const d = o['day'];
      if (!isWhole(d) || d < 1 || d > 31) return bad('The day of the month is 1 to 31.');
      return { kind: 'monthly', day: d };
    }
    case 'every': {
      const d = o['days'];
      if (!isWhole(d) || d < 2 || d > 365) return bad('Every 2 to 365 days.');
      return { kind: 'every', days: d };
    }
    default:
      return bad('A schedule needs a kind: spaced, dates, weekly, monthly or every.');
  }
}

/** The user's default (Settings): any kind but set dates. */
export function parseDefault(input: unknown, today: DayString): ScheduleRule {
  return parseSchedule(input, today, { allowDates: false });
}

/** A stored column read back: null or unreadable is the standard 1, 3, 7, 21 (never throws). */
export function ruleOf(stored: unknown): ScheduleRule {
  if (!stored || typeof stored !== 'object') return STANDARD;
  try {
    return parseSchedule(stored, '1970-01-01', { stored: true });
  } catch {
    return STANDARD;
  }
}

/** The value to store: null for the standard rule (every row written before the column reads the same). */
export function storedRule(rule: ScheduleRule): ScheduleRule | null {
  return sameRule(rule, STANDARD) ? null : rule;
}

export function sameRule(a: ScheduleRule, b: ScheduleRule): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isRepeating(rule: ScheduleRule): boolean {
  return rule.kind === 'weekly' || rule.kind === 'monthly' || rule.kind === 'every';
}

/** ISO weekday, 1 = Monday … 7 = Sunday. */
const isoWeekday = (day: DayString): number => weekday(day) + 1;

function monthDay(month: DayString, day: number): DayString {
  const last = endOfMonth(month);
  const want = `${month.slice(0, 7)}-${String(day).padStart(2, '0')}`;
  return want > last ? last : want;
}

/** The first day strictly after `after` that a repeating rule names. */
export function nextOccurrence(rule: ScheduleRule, after: DayString): DayString {
  switch (rule.kind) {
    case 'weekly': {
      for (let i = 1; i <= 7; i++) {
        const d = addDays(after, i);
        if (rule.weekdays.includes(isoWeekday(d))) return d;
      }
      return addDays(after, 7);
    }
    case 'monthly': {
      const here = monthDay(after, rule.day);
      if (here > after) return here;
      const nextMonth = addDays(endOfMonth(after), 1);
      return monthDay(nextMonth, rule.day);
    }
    case 'every':
      return addDays(after, rule.days);
    default:
      throw new LearningError('BAD_SCHEDULE', 'Only a repeating schedule has a next occurrence.');
  }
}

/**
 * The rows a rule plans from `startDay`, numbered from `fromCycle` (after the done reviews of a chain that starts
 * again or changes).
 */
export function planFor(rule: ScheduleRule, startDay: DayString, fromCycle = 1): PlannedReview[] {
  assertDay(startDay);
  const row = (i: number, intervalDays: number, scheduledFor: DayString, cycles: number | null): PlannedReview => ({
    cycleNumber: fromCycle + i,
    intervalDays,
    scheduledFor,
    status: 'pending',
    completedAt: null,
    cycles,
  });
  switch (rule.kind) {
    case 'spaced': {
      const cycles = fromCycle - 1 + rule.days.length;
      return rule.days.map((gap, i) => row(i, gap, addDays(startDay, gap), cycles));
    }
    case 'dates': {
      const dates = rule.dates.filter((d) => d > startDay);
      if (dates.length === 0) return bad('Every day of that schedule has passed: pick days after today.');
      const cycles = fromCycle - 1 + dates.length;
      return dates.map((d, i) => row(i, 0, d, cycles));
    }
    default:
      return [row(0, 0, nextOccurrence(rule, startDay), null)];
  }
}

const WEEKDAY_WORDS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function andList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`;
}

/** Words both sides print: "1, 3, 7 and 21 days", "3 set days", "every Monday and Thursday", "the 15th of every month". */
export function describeSchedule(rule: ScheduleRule): string {
  switch (rule.kind) {
    case 'spaced':
      return `${andList(rule.days.map(String))} ${rule.days.length === 1 && rule.days[0] === 1 ? 'day' : 'days'}`;
    case 'dates':
      return rule.dates.length === 1 ? '1 set day' : `${rule.dates.length} set days`;
    case 'weekly':
      return rule.weekdays.length === 7 ? 'every day' : `every ${andList(rule.weekdays.map((d) => WEEKDAY_WORDS[d - 1]!))}`;
    case 'monthly':
      return `the ${ordinal(rule.day)} of every month`;
    case 'every':
      return `every ${rule.days} days`;
  }
}
