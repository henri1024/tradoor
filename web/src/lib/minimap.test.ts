import { assert, assertAlmostEquals, assertEquals } from 'jsr:@std/assert';
import { DAY, dateMarks, detailFor, dragged, firstFrom, followed, gripAt, HEIGHT, heightOf, heights, MIN_WINDOW, opensAt, timeAt, timeframeFor, viewAt, windowBox, withDetail, xOf, zoomed } from './minimap.ts';

const whole = { from: 0, to: 2_600 * DAY };
const span = (a: number, b: number) => ({ from: a * DAY, to: b * DAY });

Deno.test('a view stands about a time and never leaves the history', () => {
  assertEquals(viewAt(whole, 365 * DAY, 1_000 * DAY), span(817.5, 1_182.5));
  assertEquals(viewAt(whole, 365 * DAY, 10 * DAY), span(0, 365));
  assertEquals(viewAt(whole, 365 * DAY, 2_599 * DAY), span(2_235, 2_600));
  assertEquals(viewAt(whole, Number.POSITIVE_INFINITY, DAY), whole);
  // A coin listed last week is shown whole, whatever is asked.
  assertEquals(viewAt(span(0, 6), 30 * DAY, DAY), span(0, 6));
});

Deno.test('a zoom holds the time under the pointer', () => {
  const view = zoomed(whole, whole, 1_300 * DAY, 2);
  assertEquals(view, span(650, 1_950));
  assertAlmostEquals(xOf(view, 1_000, 1_300 * DAY), xOf(whole, 1_000, 1_300 * DAY));
  assertEquals(zoomed(whole, view, 1_300 * DAY, 0.1), whole);
  assertEquals(zoomed(whole, view, 1_300 * DAY, 1e6).to - zoomed(whole, view, 1_300 * DAY, 1e6).from, 2 * DAY);
});

Deno.test('the view follows the chart only once its window leaves it', () => {
  const view = span(1_000, 1_100);
  assert(followed(whole, view, span(1_050, 1_051)) === view);
  assertEquals(followed(whole, view, span(1_200, 1_201)), span(1_150.5, 1_250.5));
  // At the newest bars the strip is already at its end.
  const last = span(2_500, 2_600);
  assert(followed(whole, last, span(2_599.8, 2_600)) === last);
  // What a minute chart goes back to moves on with the hours: a view at its start moves with it.
  assertEquals(followed(span(100, 238), span(99, 129), span(110, 111)), span(100, 130));
});

Deno.test('the strip opens on what the chart\'s timeframe is read by, not on seven years of minutes', () => {
  assertEquals([60_000, 300_000, 3_600_000].map((ms) => opensAt(ms) / DAY), [30, 150, 1_800]);
  assertEquals(opensAt(1_000), 2 * DAY);
  // Where a timeframe goes back less far than that, all it has.
  assertEquals(viewAt(span(2_253, 2_600), opensAt(900_000), 2_600 * DAY), span(2_253, 2_600));
});

Deno.test('a window of an hour in seven years can still be seen and held', () => {
  const box = windowBox(whole, 1_500, { from: 1_300 * DAY, to: 1_300 * DAY + 3_600_000 });
  assertAlmostEquals(box.right - box.left, MIN_WINDOW);
  assertEquals(box.handles, false);
  assertEquals(gripAt(box, (box.left + box.right) / 2), 'move');
  assertEquals(gripAt(box, box.left - 40), null);
  // At the newest bars it stays whole on the strip.
  assertEquals(windowBox(whole, 1_500, { from: 2_600 * DAY - 1, to: 2_600 * DAY }).right, 1_500);
});

Deno.test('a wide window is held by its edges', () => {
  const box = windowBox(whole, 1_300, span(400, 800));
  assertEquals(box, { left: 200, right: 400, handles: true });
  assertEquals([194, 206, 300, 396, 405, 420].map((x) => gripAt(box, x)), ['from', 'from', 'move', 'to', 'to', null]);
});

Deno.test('dragged whole it keeps its length, by an edge it keeps the other', () => {
  const w = span(100, 110);
  const bounds = span(50, 2_600);
  assertEquals(dragged('move', w, 5 * DAY, bounds, DAY), span(105, 115));
  assertEquals(dragged('move', w, -500 * DAY, bounds, DAY), span(50, 60));
  assertEquals(dragged('move', w, 9_000 * DAY, bounds, DAY), span(2_590, 2_600));
  assertEquals(dragged('from', w, 50 * DAY, bounds, DAY), span(109, 110));
  assertEquals(dragged('from', w, -90 * DAY, bounds, DAY), span(50, 110));
  assertEquals(dragged('to', w, -50 * DAY, bounds, DAY), span(100, 101));
});

Deno.test('a window stretched past its timeframe takes a longer one', () => {
  const list = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];
  assertEquals(timeframeFor(DAY, '1m', list), '1m');
  assertEquals(timeframeFor(180 * DAY, '1m', list), '1d');
  assertEquals(timeframeFor(30 * DAY, '1m', list), '1h');
  assertEquals(timeframeFor(2_600 * DAY, '1h', list), '1w');
  // Never a shorter one, and its own where the reader keeps no longer.
  assertEquals(timeframeFor(DAY, '1d', list), '1d');
  assertEquals(timeframeFor(180 * DAY, '1m', ['1m']), '1m');
});

Deno.test('dates are marked as years, months or days', () => {
  const at = (from: string, to: string, most: number) => dateMarks({ from: Date.parse(from), to: Date.parse(to) }, most).map((m) => m.label);
  assertEquals(at('2019-09-08', '2026-12-24', 10), ['2020', '2021', '2022', '2023', '2024', '2025', '2026']);
  assertEquals(at('2025-11-10', '2026-12-24', 8), ['2026', 'Mar', 'May', 'Jul', 'Sep', 'Nov']);
  assertEquals(at('2026-11-24', '2026-12-24', 7), ['26', 'Dec', '6', '11', '16', '21']);
  assertEquals(at('2026-11-24', '2026-11-24', 7), []);
});

Deno.test('finer bars stand in for the days they cover', () => {
  const days = { time: Float64Array.of(0, 10, 20, 30), close: Float64Array.of(1, 2, 3, 4) };
  const fine = { time: Float64Array.of(10, 15, 20, 25), close: Float64Array.of(5, 6, 7, 8) };
  assertEquals([...withDetail(days, fine).time], [0, 10, 15, 20, 25, 30]);
  assertEquals([...withDetail(days, fine).close], [1, 5, 6, 7, 8, 4]);
  assert(withDetail(days, null) === days);
  assertEquals(firstFrom(days.time, 11), 2);
  assertEquals([detailFor(span(0, 2)), detailFor(span(0, 30)), detailFor(span(0, 150)), detailFor(span(0, 365))], ['15m', '1h', '4h', null]);
});

Deno.test('prices stand by their logarithm, and by themselves at or under zero', () => {
  assertAlmostEquals(heights(100, 10_000)(1_000), 0.5);
  assertAlmostEquals(heights(-1, 1)(0), 0.5);
  assertEquals(heights(5, 5)(5), 0.5);
  assertAlmostEquals(timeAt(whole, 1_000, xOf(whole, 1_000, 5 * DAY)), 5 * DAY);
});

Deno.test('a strip dragged stays between its least and its most, and one kept as no number is the usual height', () => {
  assertEquals([heightOf(60.4), heightOf(-300), heightOf(9999)], [60, 28, 200]);
  assertEquals(heightOf(Number('x')), HEIGHT);
});
