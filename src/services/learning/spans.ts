// TIME_TRUTH_PLAN: when a session's time happened. A row keeps spans [[fromSec, toSec], ...] (whole seconds since
// 1970); its `minutes` is their total. Stage 3: what a client sends is cleaned here. Stage 5 adds the union, so time
// from chats that ran at the same time is counted once.

export type Span = [number, number];

/** The most spans a row keeps (the hook sends at most as many). */
export const SPANS_MAX = 200;
/** A span further than this from the row's start is not this row's (a wrong clock, a mixed-up payload). */
const SPAN_REACH_SEC = 36 * 3600;

/** Sorted, overlapping or touching spans joined, empty and broken ones dropped. */
export function joinSpans(spans: readonly unknown[]): Span[] {
    const ok = spans
        .filter((s): s is Span => Array.isArray(s) && s.length === 2 && Number.isInteger(s[0]) && Number.isInteger(s[1]) && (s[1] as number) > (s[0] as number))
        .map((s) => [s[0], s[1]] as Span)
        .sort((a, b) => a[0] - b[0]);
    const out: Span[] = [];
    for (const [f, t] of ok) {
        const last = out[out.length - 1];
        if (last && f <= last[1]) last[1] = Math.max(last[1], t);
        else out.push([f, t]);
    }
    return out;
}

/** At most `max`: the two neighbours with the smallest gap between them become one, until they fit. */
export function fitSpans(spans: readonly Span[], max: number = SPANS_MAX): Span[] {
    const out = spans.map((s) => [s[0], s[1]] as Span);
    while (out.length > max) {
        let best = 0;
        for (let i = 1; i < out.length - 1; i++) if (out[i + 1]![0] - out[i]![1] < out[best + 1]![0] - out[best]![1]) best = i;
        out.splice(best, 2, [out[best]![0], out[best + 1]![1]]);
    }
    return out;
}

/**
 * What a client sent, made safe to keep: joined, within 36 hours of the row's start, at most SPANS_MAX. `cut` is true
 * when something was dropped or joined to fit.
 */
export function cleanSpans(sent: readonly unknown[], startedAt: Date): { spans: Span[]; cut: boolean } {
    const start = Math.floor(startedAt.getTime() / 1000);
    const all = joinSpans(sent);
    const near = all.filter(([f, t]) => f >= start - SPAN_REACH_SEC && t <= start + SPAN_REACH_SEC);
    const spans = fitSpans(near);
    return { spans, cut: near.length !== all.length || spans.length !== near.length };
}

/** The spans a row keeps, read back (anything else stored there reads as none). */
export const storedSpans = (v: unknown): Span[] | null => (Array.isArray(v) ? joinSpans(v) : null);

// ─── Stage 5: time counted once ────────────────────────────────────────

/** What the union needs of a row. */
export interface RowTime {
    spans?: unknown;
    /** The row's key (null: an entry typed in the app). Not used by the rule below; readers select it for the record. */
    key?: string | null;
    startedAt: Date;
    endedAt: Date | null;
    minutes: number | null;
}

/** A row's own life may start a little after its time is said to (rounding of minutes, clocks a moment apart). */
const FIT_SLACK_SEC = 120;

/**
 * Where a row without spans sits on the clock: one span of `minutes` ending at `endedAt`, **only when that span fits
 * inside the row's own life** (it does not begin before `startedAt`). Such a row's minutes are time that passed while it
 * was open: a hook row from before 12-04, an agent's checkpoint whose minutes the server estimated from the chat's
 * elapsed time. A row whose minutes do not fit (an agent that logged "40 minutes" in one write, an entry typed in the
 * app, a row with no end) says how long, not when: it is never placed, and totals add its minutes (review F1, widened
 * 12-04 evening: the first rule, "no key", missed agents' rows that claim minutes).
 */
function placedSpan(r: RowTime): Span | null {
    const minutes = r.minutes ?? 0;
    if (minutes <= 0 || !r.endedAt) return null;
    const to = Math.floor(r.endedAt.getTime() / 1000);
    const from = to - minutes * 60;
    return from >= Math.floor(r.startedAt.getTime() / 1000) - FIT_SLACK_SEC ? [from, to] : null;
}

const storedOf = (r: RowTime): Span[] => (Array.isArray(r.spans) ? joinSpans(r.spans) : []);

/** A row whose minutes are added to a total, not placed (see `placedSpan`). */
const placeless = (r: RowTime): boolean => !storedOf(r).length && (r.minutes ?? 0) > 0 && !placedSpan(r);

/** A session as the API answers it (ISO times), read for the union. */
export const rowTimeOf = (s: { key: string | null; spans?: unknown; startedAt: string; endedAt: string | null; minutes: number | null }): RowTime => ({
    key: s.key,
    spans: s.spans ?? null,
    startedAt: new Date(s.startedAt),
    endedAt: s.endedAt ? new Date(s.endedAt) : null,
    minutes: s.minutes,
});

/** A row's place on the clock: its stored spans, else its placed span (see `placedSpan`), else none. */
export function rowSpans(r: RowTime): Span[] {
    const stored = storedOf(r);
    if (stored.length) return stored;
    const placed = placedSpan(r);
    return placed ? [placed] : [];
}

/** The minutes a set of rows covers, time that ran at the same time counted once; typed entries are added. */
export function clockMinutes(rows: readonly RowTime[]): number {
    const all = joinSpans(rows.flatMap(rowSpans));
    const typed = rows.filter(placeless).reduce((a, r) => a + Math.max(0, r.minutes ?? 0), 0);
    return Math.round(all.reduce((a, [f, t]) => a + (t - f), 0) / 60) + typed;
}

/** The minutes each group of rows covers (each group's own union; groups may overlap one another). */
export function clockMinutesBy<R extends RowTime, K>(rows: readonly R[], keyOf: (r: R) => K | null): Map<K, number> {
    const groups = new Map<K, R[]>();
    for (const r of rows) {
        const k = keyOf(r);
        if (k === null) continue;
        groups.set(k, [...(groups.get(k) ?? []), r]);
    }
    return new Map([...groups].map(([k, g]) => [k, clockMinutes(g)]));
}

/** How many of the other rows ran beside this one for 5 minutes or more (a typed entry runs beside none). */
export function alongside(row: RowTime, rows: readonly RowTime[]): number {
    const mine = rowSpans(row);
    let n = 0;
    for (const other of rows) {
        if (other === row) continue;
        let overlap = 0;
        for (const [f, t] of mine) for (const [of, ot] of rowSpans(other)) overlap += Math.max(0, Math.min(t, ot) - Math.max(f, of));
        if (overlap >= 300) n++;
    }
    return n;
}
