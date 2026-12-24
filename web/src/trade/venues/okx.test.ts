/**
 * What is OKX's own way of doing it: its signature, sizes in contracts, one
 * order that holds a take profit and a stop both, and an account that may be
 * in Spot mode. What it does as the others do is in `cex.test.ts`.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { rig, type Rig } from './cex.harness.ts';
import { login, readFunding, readMarkets, signedHeaders } from './okx.ts';
import { hmac256b64 } from './rest.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `okx: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
/** One algo order with both legs, as the stream gives it. */
const both = (r: Rig, o: object = {}) => r.c.hear({ arg: { channel: 'orders-algo' }, data: [{ instId: 'BTC-USDT-SWAP', algoId: '70', algoClOrdId: '', ordType: 'oco', side: 'sell', posSide: 'net', sz: '', closeFraction: '1', reduceOnly: 'true', state: 'live', tpTriggerPx: '47000', tpOrdPx: '-1', slTriggerPx: '44000', slOrdPx: '-1', cTime: '1', uTime: '1', ...o }] });
const legs = (r: Rig) => r.state().orders.map((o) => [o.kind, o.trigger]).sort();

test('the time, the method, the path with its query and the body are signed', async () => {
  const h = await signedHeaders({ k: 'KEY', s: 'SECRET', p: 'PASS' }, 0, 'POST', '/api/v5/trade/order', '{"a":1}');
  assertEquals(h['OK-ACCESS-TIMESTAMP'], '1970-01-01T00:00:00.000Z');
  assertEquals(h['OK-ACCESS-SIGN'], await hmac256b64('SECRET', '1970-01-01T00:00:00.000ZPOST/api/v5/trade/order{"a":1}'));
  assertEquals([h['OK-ACCESS-KEY'], h['OK-ACCESS-PASSPHRASE']], ['KEY', 'PASS']);
  assertEquals((await login({ k: 'KEY', s: 'SECRET', p: 'PASS' }, 5999)).args[0], { apiKey: 'KEY', passphrase: 'PASS', timestamp: '5', sign: await hmac256b64('SECRET', '5GET/users/self/verify') });
});

test('a contract may be a hundredth of a coin or a thousand of them: tradoor counts coins', async () => {
  const s = { instType: 'SWAP', state: 'live', settleCcy: 'USDT', ctType: 'linear', ctMult: '1', tickSz: '0.00001', lever: '50' };
  const [doge] = readMarkets([{ ...s, instId: 'DOGE-USDT-SWAP', instIdCode: 5, ctVal: '1000', lotSz: '0.01', minSz: '0.01' }], false);
  assertEquals([doge!.step, doge!.minQty, doge!.szDecimals, doge!.lot], [10, 10, 0, 1000]);
  const r = rig('okx');
  await r.c.place(req({ size: 0.0129 }));
  assertEquals(r.asked()[0]!.rows[0].sz, '1.29');
});

test('coin-margined and dated contracts, and other quotes, are not listed', () => {
  const s = { instId: 'BTC-USDT-SWAP', instIdCode: 1, state: 'live', settleCcy: 'USDT', ctType: 'linear', ctVal: '0.01', lotSz: '1', minSz: '1', tickSz: '0.1', lever: '100' };
  assertEquals(readMarkets([s, { ...s, settleCcy: 'BTC', ctType: 'inverse' }, { ...s, settleCcy: 'USDC' }, { ...s, state: 'suspend' }], false).length, 1);
});

test('a TP and a SL set together are one order, closing all of the position', async () => {
  const r = rig('okx');
  r.position(0.02);
  assertEquals(await r.c.exits('BTC', 47_000, 44_000), null);
  const { algoClOrdId: _, ...o } = r.asked()[0]!.rows[0];
  assertEquals(o, { instId: 'BTC-USDT-SWAP', tdMode: 'cross', side: 'sell', reduceOnly: true, ordType: 'oco', closeFraction: '1', tpTriggerPx: '47000.0', tpOrdPx: '-1', tpTriggerPxType: 'mark', slTriggerPx: '44000.0', slOrdPx: '-1', slTriggerPxType: 'mark' });
  both(r);
  assertEquals(legs(r), [['Stop Market', 44_000], ['Take Profit Market', 47_000]]);
});

test('each leg moves and goes by itself, and the order with the last', async () => {
  const r = rig('okx');
  r.position(0.02);
  both(r);
  const leg = (k: RegExp) => r.state().orders.find((o) => k.test(o.kind))!;
  assertEquals(await r.c.move(leg(/^Take/), 47_500), null);
  assertEquals(r.asked()[0], { op: 'POST /api/v5/trade/amend-algos', rows: [{ instId: 'BTC-USDT-SWAP', algoId: '70', newTpTriggerPx: '47500.0', newTpOrdPx: '-1' }], ws: false });
  assertEquals(await r.c.cancel([{ coin: 'BTC', oid: leg(/^Take/).oid }]), null);
  assertEquals(r.asked()[1]!.rows, [{ instId: 'BTC-USDT-SWAP', algoId: '70', newTpTriggerPx: '0', newTpOrdPx: '0' }]);
  both(r, { tpTriggerPx: '', tpOrdPx: '', uTime: '2' });
  assertEquals(legs(r), [['Stop Market', 44_000]]);
  assertEquals(await r.c.cancel([{ coin: 'BTC', oid: leg(/^Stop/).oid }]), null);
  assertEquals(r.asked()[2], { op: 'POST /api/v5/trade/cancel-algos', rows: [{ instId: 'BTC-USDT-SWAP', algoId: '70' }], ws: false });
});

test('both legs taken off together are one cancel', async () => {
  const r = rig('okx');
  r.position(0.02);
  both(r);
  assertEquals(await r.c.cancel(r.state().orders.map((o) => ({ coin: 'BTC', oid: o.oid }))), null);
  assertEquals(r.asked().map((s) => [s.op, s.rows.length]), [['POST /api/v5/trade/cancel-algos', 1]]);
});

test('an order and a move go with the time OKX is to drop them by, a cancel with none', async () => {
  const r = rig('okx');
  const asked: any[] = [];
  const real = r.c.user.ask;
  r.c.user.ask = async (id: string, m: any) => (asked.push(m), real(id, m));
  const child = { id: 'td9', coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  const from = Date.now();
  await r.c.childPlace([child, { ...child, id: 'td8' }], null);
  await r.c.childMove({ ...child, price: 44_010 }, null);
  await r.c.childCancel([child], null);
  assertEquals(asked.map((m) => m.op), ['batch-orders', 'amend-order', 'batch-cancel-orders']);
  for (const m of asked.slice(0, 2)) assert(Number(m.expTime) >= from + 10_000 && Number(m.expTime) <= Date.now() + 10_000, m.expTime);
  assertEquals(asked[2].expTime, undefined);
});

test('a leg added to one there makes one order of the two; refused, the first goes back on', async () => {
  const r = rig('okx');
  r.position(0.02);
  r.exit('92', false, 44_000);
  assertEquals(await r.c.exits('BTC', 47_000, null), null);
  assertEquals(r.asked().map((s) => s.op), ['POST /api/v5/trade/cancel-algos', 'POST /api/v5/trade/order-algo']);
  const o = r.asked()[1]!.rows[0];
  assertEquals([o.ordType, o.tpTriggerPx, o.slTriggerPx], ['oco', '47000.0', '44000.0']);
  r.sent.length = 0;
  r.refuse(/order-algo/, 51277);
  assertMatch((await r.c.exits('BTC', 40_000, null))!, /wrong side of the price/);
  const back = r.asked().at(-1)!.rows[0];
  assertEquals([back.ordType, back.tpTriggerPx, back.slTriggerPx], ['conditional', undefined, '44000.0']);
});

test('a stop that fired is told from its twin, which went with it', () => {
  const r = rig('okx');
  r.position(0.02);
  both(r);
  both(r, { state: 'effective', actualSide: 'sl', uTime: '2' });
  assertEquals(r.state().orders, []);
  assertEquals(r.c.closed.map((o: any) => [o.kind, o.status]).sort(), [['Stop Market', 'triggered'], ['Take Profit Market', 'canceled']]);
  assertEquals(r.notes, []);
});

test('a TP / SL that failed when its trigger was reached is said aloud', () => {
  const r = rig('okx');
  r.position(0.02);
  r.exit('92', false, 44_000);
  r.c.hear({ arg: { channel: 'orders-algo' }, data: [{ instId: 'BTC-USDT-SWAP', algoId: '92', ordType: 'conditional', side: 'sell', posSide: 'net', closeFraction: '1', reduceOnly: 'true', state: 'order_failed', failCode: '51008', slTriggerPx: '44000', slOrdPx: '-1', cTime: '1', uTime: '2' }] });
  assertMatch(r.notes[0]!.detail, /trigger was reached.*Not enough free/);
});

test('an entry’s TP / SL goes with it; a stop that may open is a trigger order, one that only reduces a TP / SL', async () => {
  const r = rig('okx');
  await r.c.place(req({ tp: 47_000, sl: 43_000 }));
  const [a] = r.asked()[0]!.rows[0].attachAlgoOrds;
  assertEquals([a.tpTriggerPx, a.tpOrdPx, a.slTriggerPx, a.slTriggerPxType], ['47000.0', '-1', '43000.0', 'mark']);
  await r.c.place(req({ kind: 'stopLimit', trigger: 46_000, price: 46_010 }));
  const t = r.asked()[1]!.rows[0];
  assertEquals([t.ordType, t.triggerPx, t.orderPx, t.sz], ['trigger', '46000.0', '46010.0', '1.00']);
  r.position(0.02);
  await r.c.place(req({ kind: 'stop', trigger: 44_000, price: undefined, buy: false, reduceOnly: true }));
  const s = r.asked()[2]!.rows[0];
  assertEquals([s.ordType, s.slTriggerPx, s.slOrdPx, s.reduceOnly, s.sz], ['conditional', '44000.0', '-1', true, '1.00']);
});

test('an order is in the margin mode of its position, else as set for the coin', async () => {
  const r = rig('okx');
  await r.c.place(req({}));
  await r.c.leverage('BTC', 5, false);
  await r.c.place(req({}));
  r.position(0.02, { cross: true });
  await r.c.place(req({}));
  assertEquals(r.asked().filter((s) => s.op === 'order').map((s) => s.rows[0].tdMode), ['cross', 'isolated', 'cross']);
  assertMatch((await r.c.leverage('BTC', 5, false))!, /only once it is closed/);
});

test('isolated and held both ways, each side is given the leverage', async () => {
  const r = rig('okx');
  r.c.setHedge(true);
  assertEquals(await r.c.leverage('BTC', 5, false), null);
  assertEquals(r.asked().map((s) => s.rows[0].posSide), ['long', 'short']);
});

test('an account in Spot mode trades no perpetual, and is told how to', async () => {
  const r = rig('okx');
  r.c.level = '1';
  assertMatch((await r.c.place(req({})))!, /Spot mode.*Futures mode on OKX/);
  assertEquals(r.asked(), []);
  assertEquals(await r.c.place(req({ coin: 'BTC/USDT' })), null);
});

test('twenty-one orders go twenty and one', async () => {
  const r = rig('okx');
  assertEquals(await r.c.childPlace(Array.from({ length: 21 }, (_, i) => ({ id: `tdk${i}`, coin: 'BTC', buy: true, size: 0.01, price: 44_000 - i, tif: 'Gtc' as const, reduceOnly: false })), 'Ladder'), null);
  assertEquals(r.asked().map((s) => [s.op, s.rows.length]).sort((a, b) => Number(b[1]) - Number(a[1])), [['batch-orders', 20], ['batch-orders', 1]]);
});

test('a fill on the order’s own message: contracts to coins, the fee above zero when paid', () => {
  const r = rig('okx');
  const o = { instId: 'BTC-USDT-SWAP', ordId: '5', clOrdId: 'td1', side: 'sell', posSide: 'net', ordType: 'limit', px: '45200', sz: '1', accFillSz: '0.4', state: 'partially_filled', reduceOnly: 'false', tradeId: '99', fillPx: '45200', fillSz: '0.4', fillFee: '-0.108', fillFeeCcy: 'USDT', fillPnl: '1.2', execType: 'M', fillTime: '1700000002000', cTime: '1', uTime: '2' };
  r.c.hear({ arg: { channel: 'orders' }, data: [o] });
  r.c.hear({ arg: { channel: 'orders' }, data: [o] });
  assertEquals(r.state().fills.map((f) => [f.size, f.dir, f.pnl, f.fee, f.crossed, f.cloid]), [[0.004, 'Close Long', 1.2, 0.108, false, 'td1']]);
  assertEquals(r.state().orders[0]!.size, 0.006);
});

test('funding: a bill of its kind, in coins', () => {
  const of = (s: string) => (s === 'BTC-USDT-SWAP' ? { coin: 'BTC', lot: 0.01 } : undefined);
  assertEquals(readFunding({ instId: 'BTC-USDT-SWAP', type: '8', balChg: '-0.375', sz: '2', ts: '1700000000000' }, of), { coin: 'BTC', time: 1_700_000_000_000, amount: -0.375, rate: NaN, size: 0.02 });
  assertEquals(readFunding({ instId: 'BTC-USDT-SWAP', type: '2', balChg: '-1', sz: '2', ts: '1' }, of), null);
});

test('two lists of positions on their way at once that differ: one more is read, and only then', () => {
  const { c } = rig('okx') as any;
  let read = 0;
  c.refresh = () => read++;
  const of = (size: number): any => [['p1', { coin: 'BTC', size, side: 'long', entry: 45_000, value: 0, pnl: 0, roe: 0, liquidation: null, leverage: 10, cross: true, margin: 0, funding: 0 }]];
  c.hold(of(0.03), { asked: c.asking() });
  const [a, b] = [c.asking(), c.asking()];
  c.hold(of(0.03), { asked: a });
  c.hold(of(0.02), { asked: b });
  assertEquals(read, 1);
  c.hold(of(0.01), { asked: c.asking() });
  assertEquals(read, 1);
});
