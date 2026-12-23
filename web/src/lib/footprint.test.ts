/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { dayPaths, followHistory, SeenBars, type Levels } from './footprint.ts';

const MINUTE = 60_000;
const bar = (time: number, bought = 1): Levels => ({ time, levels: [[100, bought, 0]], maxDelta: 0, minDelta: 0 });
const times = (bars: Levels[]) => bars.map((b) => b.time);
const bought = (bars: Levels[], time: number) => bars.find((b) => b.time === time)?.levels[0]?.[1];

Deno.test('the bar under way lies over what the server has of it', () => {
  const seen = new SeenBars(MINUTE);
  const out = seen.over([bar(0), bar(MINUTE, 5)], bar(MINUTE, 7), MINUTE);
  assertEquals(times(out), [0, MINUTE]);
  assertEquals(bought(out, MINUTE), 7);
});

Deno.test('a bar that closes stays until the server has it', () => {
  const seen = new SeenBars(MINUTE);
  seen.over([bar(0)], bar(MINUTE, 7), MINUTE);
  // The next minute, the server still without the one that closed.
  const out = seen.over([bar(0)], bar(2 * MINUTE), 2 * MINUTE);
  assertEquals(times(out), [0, MINUTE, 2 * MINUTE]);
  assertEquals(bought(out, MINUTE), 7);
  // Before any trade of the new minute, too.
  assertEquals(times(new SeenBars(MINUTE).over([bar(0)], undefined, MINUTE)), [0]);
  const quiet = new SeenBars(MINUTE);
  quiet.over([], bar(MINUTE), MINUTE);
  assertEquals(times(quiet.over([], undefined, 2 * MINUTE)), [MINUTE]);
});

Deno.test("the server's bar takes over once it has written all of it", () => {
  const seen = new SeenBars(MINUTE);
  seen.over([], bar(MINUTE, 7), MINUTE);
  seen.over([], undefined, 2 * MINUTE);
  const closedAt = 2 * MINUTE;
  // Asked straight after the close, its copy may be short of the last minute.
  seen.answered([bar(MINUTE, 6)], closedAt + 1_000);
  assertEquals(bought(seen.over([bar(MINUTE, 6)], undefined, 2 * MINUTE), MINUTE), 7);
  seen.answered([bar(MINUTE, 8)], closedAt + 11_000);
  assertEquals(bought(seen.over([bar(MINUTE, 8)], undefined, 2 * MINUTE), MINUTE), 8);
});

Deno.test('a bar the server never gets stays, and an answer without it changes nothing', () => {
  const seen = new SeenBars(MINUTE);
  seen.over([], bar(MINUTE, 7), MINUTE);
  seen.over([], bar(2 * MINUTE), 2 * MINUTE);
  seen.answered([bar(0)], 10 * MINUTE);
  assertEquals(bought(seen.over([bar(0)], undefined, 3 * MINUTE), MINUTE), 7);
});

Deno.test('days settled are asked for as files, the latest from the server, in bars the chart is made of', () => {
  const at = (iso: string) => Date.parse(`${iso}Z`);
  const now = at('2026-12-23T07:30:00');
  const days = (barMs: number, from: string, when = now) => dayPaths('binance-perp:BTCUSDT', barMs, at(from), when, when);
  assertEquals(days(15 * MINUTE, '2026-12-19T09:00:00'), [
    '/data/footprint-bars/binance-perp/BTCUSDT/15m/2026-12-19.tfb.gz',
    '/data/footprint-bars/binance-perp/BTCUSDT/15m/2026-12-20.tfb.gz',
    // Two days over, or not yet: a server back after a day away still reads minutes into them.
    '/api/footprint/day?market=binance-perp%3ABTCUSDT&bar=15&day=2026-12-21',
    '/api/footprint/day?market=binance-perp%3ABTCUSDT&bar=15&day=2026-12-22',
    '/api/footprint/day?market=binance-perp%3ABTCUSDT&bar=15&day=2026-12-23',
  ]);
  // The longest bars each length is made of: any other would lose where its bars begin.
  const bar = (minutes: number) => new URL(days(minutes * MINUTE, '2026-12-23T00:00:00')[0]!, 'http://x').searchParams.get('bar');
  assertEquals([1, 4, 7, 9, 20, 45, 90, 2 * 1440].map(bar), ['1', '2', '1', '3', '10', '15', '30', '30']);
});

Deno.test('an open chart of hours is the whole answer each time, however little of it was sent', async () => {
  const bar = (time: number, buy: number): Levels => ({ time, levels: [[100, buy, 0]], maxDelta: buy, minDelta: 0 });
  const held: (string | null | undefined)[] = [];
  const answers = [
    { grid: 1, fitted: true, mark: '2.a', bars: [1, 2, 3, 4].map((t) => bar(t, 1)) },
    // The last ones moved and another began.
    { grid: 1, fitted: true, mark: '3.b', after: 2, bars: [bar(3, 2), bar(4, 5), bar(5, 1)] },
    // One long past replaced: the server sent all of them.
    { grid: 1, fitted: true, mark: '3.c', bars: [bar(1, 9), bar(2, 1), bar(3, 2), bar(4, 5), bar(5, 2)] },
    { grid: 1, fitted: true, mark: '3.c', after: 3, bars: [bar(4, 5), bar(5, 3)] },
  ];
  const ask = (...a: unknown[]) => (held.push(a[6] as string | null | undefined), Promise.resolve(answers.shift()!));
  const next = followHistory('a:B', 3_600_000, 0, { ticks: 0, unit: 'coins' }, ask);
  const seen = async (to: number) => (await next(to)).bars.map((b) => [b.time, b.levels[0]![1]]);
  assertEquals(await seen(10), [[1, 1], [2, 1], [3, 1], [4, 1]]);
  assertEquals(await seen(11), [[1, 1], [2, 1], [3, 2], [4, 5], [5, 1]]);
  assertEquals(await seen(12), [[1, 9], [2, 1], [3, 2], [4, 5], [5, 2]]);
  assertEquals(await seen(13), [[1, 9], [2, 1], [3, 2], [4, 5], [5, 3]]);
  assertEquals(held, [undefined, '2.a', '3.b', '3.c']);
});
