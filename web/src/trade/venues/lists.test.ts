import { assertEquals } from 'jsr:@std/assert';
import type { PastOrder } from '../protocol.ts';
import { Kids, noneOr, OrderLists, Turns } from './lists.ts';

const order = (id: string, size = 1, status = 'open', cloid: string | null = null) => ({ oid: Number(id), coin: 'BTC', buy: true, price: 100, size, origSize: 1, status, statusTime: 0, cloid }) as unknown as PastOrder;
const shown = (l: OrderLists) => [...l.open].map(([id, o]) => `${id}:${o.size}`);

Deno.test('answers to one question: one asked for before another that is in is dropped, and so is every one a push overtook', () => {
  const t = new Turns();
  const [a, b, c] = [t.ask(), t.ask(), t.ask()];
  assertEquals([t.takes(b), t.takes(a), t.takes(c)], [true, false, true]);
  const d = t.ask();
  t.told();
  assertEquals([t.takes(d), t.takes(t.ask())], [false, true]);
});

Deno.test('a list made before a push undoes none of it: an order just placed stays, one that ended does not come back', () => {
  const l = new OrderLists();
  l.take('1', order('1'), true);
  const before = l.asking();
  l.take('2', order('2'), true);
  l.take('1', order('1', 0, 'filled'), false);
  assertEquals(l.listed(['1'], before), true);
  assertEquals(l.take('1', order('1'), true, before), false);
  assertEquals(shown(l), ['2:1']);
  // Nor by a list asked for since, which the exchange may still make from before.
  assertEquals(l.take('1', order('1'), true, l.asking()), false);
  assertEquals([shown(l), l.closed.map((o) => o.status)], [['2:1'], ['filled']]);
});

Deno.test('two lists on their way at once: the older landing last changes nothing, nor does a size from before a fill', () => {
  const l = new OrderLists();
  const [old, late] = [l.asking(), l.asking()];
  assertEquals(l.listed(['1'], late), true);
  l.take('1', order('1', 0.4), true, late);
  assertEquals(l.listed([], old), false);
  assertEquals(l.take('1', order('1', 1), true, l.asking()), false);
  assertEquals(shown(l), ['1:0.4']);
});

Deno.test('an order the exchange never had is let go, unless it was pushed since the asking', () => {
  const l = new OrderLists();
  l.take('1', order('1', 1, 'open', 'a'), true);
  const asked = l.asking();
  l.take('2', order('2', 1, 'open', 'b'), true);
  l.none('a', asked);
  l.none('b', asked);
  assertEquals(shown(l), ['2:1']);
});

Deno.test("an algo's order: unsure until something is said of it, settled by a refusal, not by a lost answer", () => {
  const k = new Kids();
  for (const id of ['refused', 'lost', 'over']) k.add(id);
  k.answered('refused', 'Not enough margin');
  k.answered('lost', 'Bitget did not answer in 10 s');
  k.told('over', '9', { filled: 0.5, avg: 101 });
  const now = (id: string) => (({ open, filled, avg, sure }) => [open, filled, avg, !!sure])(k.now(id, [], [], []));
  assertEquals([now('refused'), now('lost'), now('over')], [[false, 0, 0, true], [false, 0, 0, false], [false, 0.5, 101, true]]);
  assertEquals([k.idOf('over'), k.idOf('lost'), k.has('someone'), k.has(null)], ['9', '', false, false]);
});

Deno.test('an answer about one order: there is none, it will not say, or it is worth asking again', () => {
  assertEquals(noneOr('Bitget has no such order'), 'none');
  assertEquals(noneOr('The API key lacks a permission this needs'), 'refused');
  assertEquals(noneOr("tradoor's server did not answer in 15 s"), 'unanswered');
  assertEquals(noneOr('Too Many Requests (429)'), 'unanswered');
});
