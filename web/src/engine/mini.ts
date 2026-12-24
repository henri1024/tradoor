/**
 * The engine's side of the minimaps: each told what its chart shows after
 * each frame, and the chart taken where its minimap is moved to, older bars
 * read for it. A file of its own, loaded by the chart worker with the first
 * minimap shown — every visitor's worker would carry it otherwise.
 */
import type { CandleSeries } from './history';
import type { MiniDays } from '../lib/minimap-days';
import type { MiniView, ToWorker } from './protocol';
import type { ChartEngine } from '../wasm/pkg/tradoor_wasm';

/**
 * How far back of now a move goes, in the chart's bars, where the reader sets no
 * days for it (lib/minimap-days): every hour or day there is, two days of seconds. The
 * engine holds them all while the chart stands there and works them over with each
 * bar that closes, half a second at half a million.
 */
const MAX_GO_BARS = 200_000;
/** The same where every bar is asked of the exchange, a page at a time: three weeks of minutes. */
const MAX_GO_REST = 30_000;
/** Bars held older than the place gone to, so scrolling on from it has some. */
const SPARE_BARS = 4_000;

/** What of a chart's slot (worker.ts) this reads and does. */
export interface MiniSlot {
  readonly id: string;
  readonly engine: ChartEngine;
  readonly series: CandleSeries | null;
  readonly timeframe: string;
  readonly gen: number;
  readonly candlesIn: boolean;
  readonly replayAt: number | null;
  window: number;
  readOlder(series: CandleSeries, ask: () => Promise<unknown>): Promise<void>;
  refold(): void;
  afterInput(): void;
}

type Go = Extract<ToWorker, { t: 'go' }>;

/** Each minimap on show, by its number: the chart it is of, where that is told of, and what it was last told. */
const strips = new Map<number, { chart: string | null; port: MessagePort; told?: string }>();
/** The worker's own sums, handed over rather than carried twice. */
let info: (timeframe: string) => { barMs: number };
let intervalMs: (interval: string) => number;
/** A chart being moved: several may be at once. */
interface Move {
  /** The last one asked for while the bars for it are still coming: made once they are in. */
  due: { msg: Go; gen: number } | null;
  /** The series whose older bars are being read, and back to when: a drag's later moves put that on, for each reading of its own would fetch one file more. */
  reading: CandleSeries | null;
  aim: number;
}
const moves = new WeakMap<MiniSlot, Move>();
function moveOf(slot: MiniSlot): Move {
  let m = moves.get(slot);
  if (!m) moves.set(slot, (m = { due: null, reading: null, aim: 0 }));
  return m;
}
/** The days back the reader set, for 1m and for longer minutes. */
let days: MiniDays = [138, 347];

function hear(msg: Extract<ToWorker, { t: 'mini' | 'go' }>, slots: ReadonlyMap<string, MiniSlot>, ...sums: [typeof info, typeof intervalMs]): void {
  [info, intervalMs] = sums;
  if (msg.t === 'mini') {
    days = msg.days;
    const port = msg.port ?? strips.get(msg.strip)?.port;
    if (msg.gone) strips.delete(msg.strip);
    else if (port) strips.set(msg.strip, { chart: msg.id, port });
  }
  const slot = msg.id === null ? undefined : slots.get(msg.id);
  if (!slot) return;
  if (msg.t === 'go') void go(slot, msg);
  else tell(slot);
}

/** The oldest time the chart can be taken to, by the hour (by the millisecond it would be news each frame), and no older than its market. */
function reach({ timeframe }: MiniSlot, series: CandleSeries): number {
  const { barMs } = info(timeframe);
  const set = barMs < 60_000 || barMs >= 3.6e6 ? MAX_GO_BARS * barMs : days[barMs > 60_000 ? 1 : 0] * 864e5;
  const back = series.source === 'archive' ? set : Math.min(set, MAX_GO_REST * intervalMs(series.interval));
  return Math.max(series.exhausted ? (series.cols.time[0] ?? 0) : 0, Math.ceil((Date.now() - back) / 3.6e6) * 3.6e6);
}

/** How far back a move goes: there, or, the chart scrolled on past that by hand, half as far again beyond the oldest bar held, as its strip then stands (lib/minimap `beyond`). */
function limit(slot: MiniSlot, series: CandleSeries): number {
  const [usual, held] = [reach(slot, series), series.cols.time[0]!];
  return held < usual ? held - (series.exhausted ? 0 : (Date.now() - usual) / 2) : usual;
}

/** After a frame of the chart, and at the end of a move. */
function tell(slot: MiniSlot, done = false): void {
  if (!slot.series || !slot.candlesIn) return;
  let view: MiniView | undefined;
  for (const strip of strips.values()) {
    if (strip.chart !== slot.id) continue;
    const e = slot.engine;
    view ??= [e.bar_time_at(0) ?? 0, e.edge_time() ?? 0, reach(slot, slot.series), slot.replayAt ?? 0, done, slot.timeframe];
    // A chart is drawn ten times a second for its last price alone. Not the same news once it has been
    // given another market or timeframe (`gen`): the page has let go of what it was told before.
    const news = `${slot.gen} ${view}`;
    if (done || news !== strip.told) strip.port.postMessage(view);
    strip.told = news;
  }
}

/** The chart's bars are in: the move that waited for them is made, with what there is once older ones were asked for. */
function loaded(slot: MiniSlot, read = false): void {
  const move = moves.get(slot);
  const waiting = move?.due;
  if (!waiting) return;
  move.due = null;
  if (waiting.gen === slot.gen) void go(slot, waiting.msg, read);
}

async function go(slot: MiniSlot, msg: Go, read = false): Promise<void> {
  const { gen, series, engine: e } = slot;
  const move = moveOf(slot);
  move.due = slot.candlesIn ? null : { msg, gen };
  if (move.due || !series || slot.replayAt !== null) return;
  const { to, from } = msg;
  const barMs = info(slot.timeframe).barMs;
  const left = (move.aim = Math.max(limit(slot, series), from ?? to - ((e.edge_time() ?? 0) - (e.bar_time_at(0) ?? 0))));
  if (series.cols.time[0]! > left && !read) {
    move.due = { msg, gen };
    if (move.reading === series) return;
    move.reading = series;
    await slot.readOlder(series, async () => {
      // Stored files all at once; an exchange's pages in turns, for others wait on them.
      const more = () => series.older(series.source === 'archive' ? (series.cols.time[0]! - move.aim) / intervalMs(series.interval) : undefined);
      while (gen === slot.gen && series.cols.time[0]! > move.aim && (await more()));
    });
    if (move.reading === series) move.reading = null;
    return loaded(slot, true);
  }
  // A quarter more than asked for: dragged on back, every step would have them all worked over again.
  const bars = (Date.now() - left) / barMs;
  if (bars + SPARE_BARS / 4 > slot.window) {
    slot.window = Math.max(bars, Math.min(bars * 1.25, (Date.now() - limit(slot, series)) / barMs)) + SPARE_BARS;
    slot.refold();
  }
  const zoom = e.bar_spacing();
  // `show_span` leaves three bars of room either side. A move alone starts with it too: it counts
  // the bars just handed over, which `set_edge_time` measures from and would have as they were.
  e.show_span((from ?? left) + 3 * barMs, to - 3 * barMs);
  // Held as a view: a span would be framed again with each bar that closes.
  e.set_view(from === undefined ? zoom : e.bar_spacing(), e.right_room());
  if (from === undefined) e.set_edge_time(to);
  e.set_auto_scale(true);
  slot.afterInput();
  tell(slot, true);
}

// Bundled as a file of its own (worker.ts), which keeps no exports: the engine finds it here.
export const mini = { hear, tell, loaded };
(self as unknown as { tradoorMini: typeof mini }).tradoorMini = mini;
