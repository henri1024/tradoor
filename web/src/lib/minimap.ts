/**
 * The minimap's arithmetic, apart from its drawing (workspace/Minimap): which
 * stretch of a market's history the strip shows, where the chart's window
 * stands on it, what a press on it takes hold of and where a drag leaves it.
 * Times are UTC milliseconds.
 */
import { tfCompare, tfMs } from './timeframes';

export interface Span {
  from: number;
  to: number;
}

/** Closes against time, oldest first. */
export interface Line {
  time: Float64Array;
  close: Float64Array;
}

export const DAY = 86_400_000;

/** What the strip's button steps through: all there is, then the time about the chart's window. */
export const SPANS: readonly { label: string; ms: number }[] = [
  { label: 'All', ms: Number.POSITIVE_INFINITY },
  { label: '1Y', ms: 365 * DAY },
  { label: '3M', ms: 91 * DAY },
  { label: '1M', ms: 30 * DAY },
  { label: '1W', ms: 7 * DAY },
];

/** The closest the strip is zoomed in, and the fewest bars its window is dragged to. */
const MIN_VIEW = 2 * DAY;
export const MIN_BARS = 10;
/** The window is drawn no narrower than this, and takes handles from this on. */
export const MIN_WINDOW = 7;
export const HANDLES_FROM = 18;
/** How near a handle a press takes it. */
const NEAR = 6;

const length = (s: Span): number => s.to - s.from;

/** How much of the history the strip opens on for a chart of `barMs` bars: a month of minutes, five of 5m, years of hours. With all of it a chart's few hours are a hair at the right edge. */
export const opensAt = (barMs: number): number => Math.max(MIN_VIEW, 43_200 * barMs);

/** `ms` of the history about `at`, within it. */
export function viewAt(whole: Span, ms: number, at: number): Span {
  if (!(ms < length(whole))) return whole;
  const from = Math.min(whole.to - ms, Math.max(whole.from, at - ms / 2));
  return { from, to: from + ms };
}

/** Zoomed by `factor` (above 1: closer) with the time under the pointer held there. */
export function zoomed(whole: Span, view: Span, at: number, factor: number): Span {
  const ms = Math.max(MIN_VIEW, length(view) / factor);
  if (!(ms < length(whole))) return whole;
  const from = Math.min(whole.to - ms, Math.max(whole.from, at - ((at - view.from) / length(view)) * ms));
  return { from, to: from + ms };
}

/** The view kept while the chart's window stands in it, else moved to have it in the middle; within the history, which loses its oldest hour as each new one comes. */
export function followed(whole: Span, view: Span, window: Span): Span {
  if (view.from < whole.from) return viewAt(whole, length(view), (view.from + view.to) / 2);
  const middle = (window.from + window.to) / 2;
  const edge = length(view) * 0.03;
  const [least, most] = [view.from <= whole.from ? view.from : view.from + edge, view.to >= whole.to ? view.to : view.to - edge];
  return middle >= least && middle <= most ? view : viewAt(whole, length(view), middle);
}

export const xOf = (view: Span, width: number, t: number): number => ((t - view.from) / length(view)) * width;
export const timeAt = (view: Span, width: number, x: number): number => view.from + (x / width) * length(view);

/** Where the window is drawn: its true place, widened about its middle to be seen and held. */
export function windowBox(view: Span, width: number, window: Span): { left: number; right: number; handles: boolean } {
  const [a, b] = [xOf(view, width, window.from), xOf(view, width, window.to)];
  if (b - a >= MIN_WINDOW) return { left: a, right: b, handles: b - a >= HANDLES_FROM };
  const middle = Math.min(width - MIN_WINDOW / 2, Math.max(MIN_WINDOW / 2, (a + b) / 2));
  return { left: middle - MIN_WINDOW / 2, right: middle + MIN_WINDOW / 2, handles: false };
}

/** What a press at `x` takes: an edge of the window, the window, or (null) the strip beside it. */
export type Grip = 'from' | 'to' | 'move';
export function gripAt(box: { left: number; right: number; handles: boolean }, x: number): Grip | null {
  if (box.handles && Math.abs(x - box.left) <= NEAR) return 'from';
  if (box.handles && Math.abs(x - box.right) <= NEAR) return 'to';
  return x >= box.left - (box.handles ? 0 : 3) && x <= box.right + (box.handles ? 0 : 3) ? 'move' : null;
}

/** The window dragged by `ms`: moved whole at its own length, or by one edge, no nearer the other than `least`; within `bounds`. */
export function dragged(grip: Grip, window: Span, ms: number, bounds: Span, least: number): Span {
  if (grip === 'from') return { from: Math.min(window.to - least, Math.max(bounds.from, window.from + ms)), to: window.to };
  if (grip === 'to') return { from: window.from, to: Math.max(window.from + least, Math.min(bounds.to, window.to + ms)) };
  const from = Math.max(bounds.from, Math.min(bounds.to - length(window), window.from + ms));
  return { from, to: from + length(window) };
}

/** The bars a chart is asked to show at once: past them a longer timeframe reads better, and a short one shows no more. */
const MAX_BARS = 1_500;
const GOOD_BARS = 750;

/** The timeframe for a window stretched to `ms`: the chart's own while it can show it, else the first longer one that shows it well. */
export function timeframeFor(ms: number, timeframe: string, list: readonly string[]): string {
  if (ms / tfMs(timeframe) <= MAX_BARS) return timeframe;
  const longer = [...list].sort(tfCompare).filter((tf) => tfMs(tf) > tfMs(timeframe));
  return longer.find((tf) => ms / tfMs(tf) <= GOOD_BARS) ?? longer.at(-1) ?? timeframe;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The dates marked along a view, `most` at the most: years, then months, then days. */
export function dateMarks(view: Span, most: number): { time: number; label: string }[] {
  if (!(length(view) > 0) || most < 1) return [];
  const start = new Date(view.from);
  const [y, m] = [start.getUTCFullYear(), start.getUTCMonth()];
  const days = length(view) / DAY;
  const months = [1, 2, 3, 6, 12, 24, 36, 60, 120].find((n) => days / (n * 30.4) <= most) ?? 240;
  const step = [1, 2, 5, 10].find((n) => days / n <= most);
  const out: { time: number; label: string }[] = [];
  const add = (time: number, label: string) => {
    if (time > view.from && time < view.to) out.push({ time, label });
  };
  const named = (d: Date) => (d.getUTCMonth() === 0 ? String(d.getUTCFullYear()) : MONTHS[d.getUTCMonth()]!);
  if (step !== undefined && days < 75) {
    // Days counted within each month, so the first of one is always marked.
    for (let t = Date.UTC(y, m, start.getUTCDate() + 1); t < view.to; t += DAY) {
      const d = new Date(t);
      const n = d.getUTCDate();
      if (n === 1) add(t, named(d));
      else if ((n - 1) % step === 0 && n <= 31 - step / 2) add(t, String(n));
    }
    return out;
  }
  for (let i = Math.ceil((y * 12 + m) / months) * months; ; i += months) {
    const t = Date.UTC(Math.floor(i / 12), i % 12);
    if (t >= view.to) return out;
    add(t, named(new Date(t)));
  }
}

/** The first of `times` at or after `t`. */
export function firstFrom(times: Float64Array, t: number): number {
  let [lo, hi] = [0, times.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The days with a stretch of finer bars in their place, where there are any. */
export function withDetail(days: Line, fine: Line | null): Line {
  const n = fine?.time.length ?? 0;
  if (!fine || n === 0) return days;
  const [a, b] = [firstFrom(days.time, fine.time[0]!), firstFrom(days.time, fine.time[n - 1]!)];
  const join = (d: Float64Array, f: Float64Array) => {
    const out = new Float64Array(a + n + d.length - b);
    out.set(d.subarray(0, a));
    out.set(f, a);
    out.set(d.subarray(b), a + n);
    return out;
  };
  return { time: join(days.time, fine.time), close: join(days.close, fine.close) };
}

/** The bars a view is read again in, finer than days: enough for a line, and one request of an exchange. */
export function detailFor(view: Span): string | null {
  const days = length(view) / DAY;
  return days <= 5 ? '15m' : days <= 45 ? '1h' : days <= 200 ? '4h' : null;
}

/** A price's height up the strip, 0 to 1: by its logarithm, so a coin's first years are not a flat line. */
export function heights(least: number, most: number): (price: number) => number {
  const f = least > 0 ? Math.log : (v: number) => v;
  const [a, b] = [f(least), f(most)];
  return (price) => (b > a ? (f(price) - a) / (b - a) : 0.5);
}

/** How tall a strip stands until it is dragged, and the least and most it can be. */
export const HEIGHT = 37;
const HEIGHTS = [28, 200] as const;
/** A height that may be: as dragged or as kept, the usual one where it is no number. */
export const heightOf = (px: number): number => (Number.isFinite(px) ? Math.min(HEIGHTS[1], Math.max(HEIGHTS[0], Math.round(px))) : HEIGHT);
