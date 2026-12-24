/**
 * Spot on Bitget and Gate, driven end to end as the perpetuals' connections are: what each pushes and lists
 * must read into the account's coins, orders and fills under the pair (`BTC/USDT`), never into the perpetual
 * of the same name, and an order must go out to the spot market, in coins, with no leverage about it.
 */
import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert';
import { PARTNER } from '../partner.ts';
import { baseOf, DEFAULT_GUARDS, isSpot, spotPair, type AccountRef, type AccountState, type OrderRequest } from '../protocol.ts';
import { BitgetConn } from './bitget.ts';
import { GateConn } from './gate.ts';
import { GateSpotHub } from './gate-spot.ts';
import type { Child } from './common.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const ref = (venue: string) => ({ id: 'acct', venue, network: 'testnet', owner: 'k', label: venue, mode: 'trade', agent: 'k' }) as unknown as AccountRef;
const env = (says: any[] = []) => ({ say: (m: any) => says.push(m), secret: async () => new TextEncoder().encode('{"k":"k","s":"s","p":"p"}'), activity: () => () => {}, auth: () => ({}) });
const BOOKS = () => ({ BTC: { bid: 45_000, ask: 45_000.1 }, 'BTC/USDT': { bid: 44_990, ask: 45_010 } }) as Record<string, { bid: number; ask: number }>;
const buy = (o: Partial<OrderRequest> = {}): OrderRequest => ({ coin: 'BTC/USDT', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: { ...DEFAULT_GUARDS, slippage: 0.01 }, ...o });

/** Bitget's connection, its hub knowing BTC as a perpetual and on spot. */
function bitget(answer: (m: any) => any = (m) => ({ event: 'trade', id: m.id, code: '0', args: m.args.map(() => ({ code: '0' })) })) {
  const perp = { coin: 'BTC', symbol: 'BTCUSDT', szDecimals: 4, pxDecimals: 1, maxLeverage: 100, minUsd: 5, tick: 0.1, step: 0.0001, minQty: 0.0001 };
  const spot = { coin: 'BTC/USDT', symbol: 'BTCUSDT', szDecimals: 6, pxDecimals: 2, maxLeverage: 1, minUsd: 1, tick: 0.01, step: 0.000001, minQty: 0.000001 };
  const books = BOOKS();
  const sent: any[] = [];
  const rest: { method: string; path: string; params: any }[] = [];
  const hub = { env: env(), network: 'testnet', books, byCoin: new Map([['BTC', perp], ['BTC/USDT', spot]]), bySymbol: new Map([['BTCUSDT', perp]]), spotBySymbol: new Map([['BTCUSDT', spot]]), best: async (c: string) => books[c]! };
  const c = new BitgetConn(ref('bitget'), hub as never) as any;
  c.stopped = false;
  c.ws = { readyState: WebSocket.OPEN, send: (s: string) => (sent.push(JSON.parse(s)), queueMicrotask(() => c.onMessage(answer(JSON.parse(s))))) };
  c.readyNow();
  c.rest = async (method: string, path: string, params: any) => (rest.push({ method, path, params }), { error: null, data: { list: [] } });
  const push = (topic: string, data: unknown[], action = 'update') => c.onMessage({ action, arg: { instType: 'UTA', topic }, data });
  return { c, sent, rest, push, state: () => c.state as AccountState };
}

/** Gate's, its spot side logged in on a socket of its own. */
function gate(o: { answer?: (m: any) => any; lists?: Record<string, unknown>; error?: string } = {}) {
  const perp = { coin: 'BTC', contract: 'BTC_USDT', q: 0.0001, tick: 0.1, minContracts: 1, szDecimals: 4, pxDecimals: 1, maxLeverage: 125, minUsd: 1 };
  const books = BOOKS();
  const hub: any = { env: env(), network: 'testnet', books, byCoin: new Map([['BTC', perp]]), byContract: new Map([['BTC_USDT', perp]]), best: async (c: string) => books[c]! };
  const pair = { coin: 'BTC/USDT', pair: 'BTC_USDT', szDecimals: 5, pxDecimals: 1, maxLeverage: 1, minUsd: 3, tick: 0.1, step: 0.00001, minQty: 0.00001 };
  hub.spot = { byCoin: new Map([['BTC/USDT', pair]]), byPair: new Map([['BTC_USDT', pair]]) };
  const c = new GateConn(ref('gate'), hub as never) as any;
  const sent: any[] = [];
  const futures: any[] = [];
  const rest: { method: string; path: string; params: any; json: any }[] = [];
  c.stopped = false;
  const socket = (to: any[], back: (m: any) => void) => ({ readyState: WebSocket.OPEN, send: (s: string) => (to.push(JSON.parse(s)), queueMicrotask(() => back(JSON.parse(s)))) });
  const ok = (m: any) => ({ request_id: m.payload.req_id, header: { status: '200', channel: m.channel }, data: { result: { req_id: m.payload.req_id } } });
  c.ws = socket(futures, (m) => c.onMessage(ok(m)));
  c.spot.stopped = false;
  c.spot.up = true;
  c.spot.ws = socket(sent, (m) => (c.spot.onMessage({ request_id: m.payload.req_id, ack: true }), c.spot.onMessage((o.answer ?? ok)(m))));
  c.readyNow();
  c.rest = async (method: string, path: string, params: any = {}, json?: any) => (rest.push({ method, path, params, json }), { error: o.error ?? null, data: o.lists?.[path] ?? [] });
  return { c, hub, sent, futures, rest, push: (channel: string, result: unknown[]) => c.spot.onMessage({ channel, event: 'update', result }), state: () => c.state as AccountState };
}

test('a spot market goes by its pair, a perpetual by its coin', () => {
  assertEquals([isSpot('BTC/USDT'), isSpot('BTC'), baseOf('BTC/USDT'), baseOf('BTC'), spotPair('ETH')], [true, false, 'BTC', 'BTC', 'ETH/USDT']);
});

// ---- Bitget ----

test('Bitget: the coins owned, each with its spot market; a push of one coin leaves the others', () => {
  const { push, state } = bitget();
  push('account', [{ totalEquity: '1450', coin: [{ coin: 'USDT', balance: '1000', available: '900', usdValue: '1000' }, { coin: 'BTC', balance: '0.01', available: '0.004', usdValue: '450' }, { coin: 'XYZ', balance: '5', available: '5', usdValue: '0' }] }], 'snapshot');
  assertEquals(state().holdings, [
    { asset: 'USDT', coin: null, amount: 1000, available: 900, value: 1000 },
    { asset: 'BTC', coin: 'BTC/USDT', amount: 0.01, available: 0.004, value: 450 },
    { asset: 'XYZ', coin: null, amount: 5, available: 5, value: 0 },
  ]);
  // What a buy and a sell can be: the free USDT at the price now, and the free coin.
  const d = state().assetData['BTC/USDT'];
  if (d) assertEquals([d.leverage, d.maxSell], [1, 0.004]);
  push('account', [{ totalEquity: '1450', coin: [{ coin: 'BTC', balance: '0', available: '0', usdValue: '0' }] }]);
  assertEquals(state().holdings!.map((h) => h.asset), ['USDT', 'XYZ']);
});

test("Bitget: a spot order and fill are the pair's, not the perpetual's of the same symbol; margin's are left out", () => {
  const { push, state } = bitget();
  const o = { symbol: 'BTCUSDT', orderId: '1', clientOid: 'td1', side: 'buy', orderType: 'limit', price: '44000', qty: '0.010000', cumExecQty: '0', orderStatus: 'live', timeInForce: 'gtc', createdTime: '1700000000000' };
  push('order', [{ ...o, category: 'spot' }, { ...o, orderId: '2', category: 'usdt-futures' }, { ...o, orderId: '3', category: 'margin' }]);
  assertEquals(state().orders.map((x) => x.coin).sort(), ['BTC', 'BTC/USDT']);
  const f = { symbol: 'BTCUSDT', category: 'spot', execId: '9', orderId: '1', side: 'buy', execPrice: '44000', execQty: '0.01', execPnl: '0', feeDetail: [{ feeCoin: 'BTC', fee: '0.00001' }], createdTime: '1700000001000', updatedTime: '1700000001000' };
  push('fill', [f]);
  const [x] = state().fills;
  // The fee was paid in BTC: in USD at the fill's price.
  assertEquals([x!.coin, x!.dir, x!.pnl, Math.round(x!.fee * 1e6) / 1e6], ['BTC/USDT', 'Buy', 0, 0.44]);
});

test("Bitget: open spot orders read whole replace spot's alone", () => {
  const { c, state } = bitget();
  const o = (orderId: string, category: string) => ({ symbol: 'BTCUSDT', orderId, side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live', category, createdTime: '1700000000000' });
  c.readOrders([o('1', 'spot'), o('2', 'usdt-futures')]);
  c.readOrders([o('3', 'spot')], c.lists.asking(), 'spot');
  assertEquals([...c.open.keys()].sort(), ['2', '3']);
  assertEquals(state().orders.length, 2);
});

test('Bitget: a spot limit goes to the spot category, in coins, with no side of a position or reduce-only', async () => {
  const { c, sent } = bitget();
  assertEquals(await c.place(buy({ size: 0.0123456789, tif: 'Alo' })), null);
  const m = sent[0];
  assertEquals([m.category, m.topic, m.apiCode], ['spot', 'place-order', PARTNER.bitget]);
  const { clientOid, ...o } = m.args[0];
  assert(clientOid.startsWith('td'));
  assertEquals(o, { symbol: 'BTCUSDT', side: 'buy', qty: '0.012345', orderType: 'limit', price: '44000.00', timeInForce: 'post_only' });
});

test('Bitget: a market buy and sell are limits within the slippage, filled at once or not at all, sized in coins', async () => {
  const { c, sent } = bitget();
  await c.place(buy({ kind: 'market', price: undefined }));
  await c.place(buy({ kind: 'market', price: undefined, buy: false }));
  const read = (i: number) => (({ side, qty, orderType, price, timeInForce, pxAmendType }) => [side, qty, orderType, price, timeInForce, pxAmendType])(sent[i].args[0]);
  assertEquals(read(0), ['buy', '0.010000', 'limit', '45460.10', 'ioc', 'yes']);
  assertEquals(read(1), ['sell', '0.010000', 'limit', '44540.10', 'ioc', 'yes']);
});

test('Bitget: with no socket the same order goes over REST under SPOT, and a perpetual under its own', async () => {
  const { c, rest } = bitget();
  c.ws = null;
  c.ready = new Promise(() => {});
  await c.place(buy());
  await c.place(buy({ coin: 'BTC' }));
  assertEquals(rest.filter((r) => r.path.endsWith('place-order')).map((r) => r.params.category), ['SPOT', 'USDT-FUTURES']);
});

test('Bitget: a spot order is cancelled and moved on spot; the kill switch takes both kinds off and sells no coin', async () => {
  const { c, sent, push, state } = bitget();
  push('account', [{ totalEquity: '450', coin: [{ coin: 'BTC', balance: '0.01', available: '0.01', usdValue: '450' }] }], 'snapshot');
  const o = (orderId: string, category: string) => ({ symbol: 'BTCUSDT', orderId, side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live', category, createdTime: '1700000000000' });
  push('order', [o('1', 'spot'), o('2', 'usdt-futures')]);
  const spot = state().orders.find((x) => x.coin === 'BTC/USDT')!;
  await c.move(spot, 43_000);
  assertEquals([sent[0].category, sent[0].topic, sent[0].args[0].price], ['spot', 'modify-order', '43000.00']);
  await c.cancel(state().orders.map(({ coin, oid }) => ({ coin, oid })));
  assertEquals(sent.slice(1).map((m) => [m.category, m.topic, m.args.length]), [['spot', 'cancel-order', 1], ['usdt-futures', 'cancel-order', 1]]);
  sent.length = 0;
  // Before the first reading it says what it could not take off; after, nothing is amiss.
  assertStringIncludes((await c.flatten(null, DEFAULT_GUARDS)) ?? '', 'not read yet');
  c.spotKnown = true;
  sent.length = 0;
  assertEquals(await c.flatten(null, DEFAULT_GUARDS), null);
  assertEquals(sent.filter((m) => m.topic.includes('cancel')).map((m) => m.category).sort(), ['spot', 'usdt-futures']);
  assert(!sent.some((m) => m.category === 'spot' && m.topic === 'place-order'), 'a coin owned was sold');
});

test('Bitget: spot takes no stop, TP / SL or reduce-only, and says so without asking the exchange', async () => {
  const { c, sent } = bitget();
  assertStringIncludes(await c.place(buy({ kind: 'stop', trigger: 46_000 })), 'no stops');
  assertStringIncludes(await c.place(buy({ tp: 50_000 })), 'no TP / SL');
  assertStringIncludes(await c.place(buy({ reduceOnly: true, buy: false })), 'only ever sells what you own');
  assertStringIncludes(await c.place(buy({ size: 0.0000001 })), 'smallest size');
  assertEquals(sent.length, 0);
});

// ---- Gate ----

test("Gate: the spot wallet's coins at the price now, beside the futures account and out of its value", async () => {
  const { c, state } = gate({ lists: { '/spot/accounts': [{ currency: 'USDT', available: '900', locked: '100' }, { currency: 'BTC', available: '0.004', locked: '0.006' }, { currency: 'GT', available: '0', locked: '0' }] } });
  await c.spot.snapshot();
  assertEquals(state().holdings, [
    { asset: 'USDT', coin: null, amount: 1000, available: 900, value: 1000 },
    { asset: 'BTC', coin: 'BTC/USDT', amount: 0.01, available: 0.004, value: 0.01 * 44_990 },
  ]);
  assertEquals(state().value, 0);
});

test("Gate: a spot order pushed joins the account's, leaves when finished; a fill once, its fee in USD", () => {
  const { push, state, c } = gate();
  const o = { id: '30784435', text: 't-td1', create_time_ms: '1700000000123.456', update_time_ms: '1700000000123.456', event: 'put', currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01', price: '44000', time_in_force: 'poc', left: '0.006', finish_as: 'open' };
  push('spot.orders', [o]);
  const [x] = state().orders;
  assertEquals([x!.coin, x!.buy, x!.price, x!.size, x!.origSize, x!.kind, x!.tif, x!.reduceOnly, x!.time], ['BTC/USDT', true, 44_000, 0.006, 0.01, 'Limit', 'Alo', false, 1_700_000_000_123]);
  push('spot.orders', [{ ...o, event: 'finish', left: '0', finish_as: 'filled' }]);
  assertEquals([state().orders.length, c.spot.lists.closed[0].status], [0, 'filled']);
  const f = { id: 5736713, order_id: '30784435', currency_pair: 'BTC_USDT', create_time_ms: '1700000001000.1', side: 'buy', amount: '0.01', role: 'taker', price: '44000', fee: '0.00001', fee_currency: 'BTC', text: 't-td1' };
  push('spot.usertrades', [f]);
  push('spot.usertrades', [f]);
  assertEquals(state().fills.length, 1);
  const [y] = state().fills;
  assertEquals([y!.coin, y!.dir, y!.size, y!.crossed, y!.xid, Math.round(y!.fee * 1e6) / 1e6], ['BTC/USDT', 'Buy', 0.01, true, '5736713', 0.44]);
});

test("Gate: a spot limit and a market sell go out on spot's socket in coins, none on the futures'", async () => {
  const { c, sent, futures } = gate();
  assertEquals(await c.place(buy({ size: 0.0123456, tif: 'Alo' })), null);
  assertEquals(await c.place(buy({ kind: 'market', price: undefined, buy: false })), null);
  const [a, b] = sent.map((m) => m.payload.req_param);
  assertEquals([sent[0].channel, sent[0].payload.req_header], ['spot.order_place', { 'X-Gate-Channel-Id': PARTNER.gate }]);
  assert(/^[0-9a-f]{128}$/.test(sent[0].payload.signature) && /^t-td/.test(a.text) && a.text !== b.text);
  delete a.text, delete b.text;
  assertEquals(a, { currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01234', price: '44000.0', time_in_force: 'poc' });
  assertEquals(b, { currency_pair: 'BTC_USDT', type: 'limit', side: 'sell', amount: '0.01000', price: '44540.1', time_in_force: 'ioc' });
  assertEquals(futures.length, 0);
});

test('Gate: a spot order is moved and cancelled by its id and pair; the kill switch cancels it and sells no coin', async () => {
  const { c, sent, push, state } = gate({ lists: { '/spot/accounts': [{ currency: 'BTC', available: '0.01', locked: '0' }] } });
  await c.spot.snapshot();
  push('spot.orders', [{ id: '77', event: 'put', currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01', price: '44000', time_in_force: 'gtc', left: '0.01', create_time_ms: '1700000000123' }]);
  const o = state().orders[0]!;
  await c.move(o, 43_000);
  assertEquals([sent[0].channel, sent[0].payload.req_param], ['spot.order_amend', { order_id: '77', currency_pair: 'BTC_USDT', price: '43000.0' }]);
  assertEquals(await c.flatten(null, DEFAULT_GUARDS), null);
  assertEquals(sent.slice(1).map((m) => [m.channel, m.payload.req_param]), [['spot.order_cancel', { order_id: '77', currency_pair: 'BTC_USDT' }]]);
});

test('Gate: with no spot socket the same goes over REST, a move as PATCH; a refusal is told in words', async () => {
  const { c, rest, push, state } = gate();
  push('spot.orders', [{ id: '77', event: 'put', currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01', price: '44000', time_in_force: 'gtc', left: '0.01', create_time_ms: '1700000000123' }]);
  const o = state().orders[0]!;
  c.spot.up = false;
  c.spot.ws = null;
  await c.place(buy());
  await c.move(o, 43_000);
  await c.cancel([{ coin: o.coin, oid: o.oid }]);
  assertEquals(rest.map((r) => [r.method, r.path]), [['POST', '/spot/orders'], ['PATCH', '/spot/orders/77'], ['DELETE', '/spot/orders/77']]);
  assertEquals([rest[0]!.json.currency_pair, rest[1]!.json, rest[2]!.params], ['BTC_USDT', { price: '43000.0' }, { currency_pair: 'BTC_USDT' }]);
  const no = gate({ answer: (m) => ({ request_id: m.payload.req_id, header: { status: '400', channel: m.channel }, data: { errs: { label: 'BALANCE_NOT_ENOUGH', message: 'Not enough balance' } } }) });
  assertStringIncludes(await no.c.place(buy()), 'Not enough free in your Gate spot account');
  // The kill switch before the spot side is read says so; a key with no right to spot has none to read.
  assertStringIncludes((await no.c.flatten(null, DEFAULT_GUARDS)) ?? '', 'not read yet');
  no.c.spot.refused = true;
  assertEquals(await no.c.flatten(null, DEFAULT_GUARDS), null);
});

test('Gate: the pairs it lists are the USDT ones that trade now, and a price pushed is the pair’s own', async () => {
  const books = {} as Record<string, { bid: number; ask: number }>;
  let read = 0;
  const list = [
    { id: 'BTC_USDT', base: 'BTC', quote: 'USDT', trade_status: 'tradable', precision: 1, amount_precision: 5, min_base_amount: '0.00001', min_quote_amount: '3' },
    { id: 'OLD_USDT', base: 'OLD', quote: 'USDT', trade_status: 'untradable', precision: 4, amount_precision: 1 },
    { id: 'ETH_BTC', base: 'ETH', quote: 'BTC', trade_status: 'tradable', precision: 6, amount_precision: 3 },
  ];
  const hub = new GateSpotHub('testnet', async () => list, books, { markets: () => read++, priced: () => {}, depth: () => {} });
  await hub.start();
  assertEquals([read, [...hub.byCoin.keys()]], [1, ['BTC/USDT']]);
  const m = hub.byCoin.get('BTC/USDT')!;
  assertEquals([m.tick, m.step, m.minUsd, m.szDecimals], [0.1, 0.00001, 3, 5]);
  hub.onMessage({ channel: 'spot.book_ticker', event: 'update', result: { s: 'BTC_USDT', b: '44990', a: '45010' } });
  assertEquals(books, { 'BTC/USDT': { bid: 44_990, ask: 45_010 } });
});

test('Gate: a list of spot orders read before a push came never undoes it', async () => {
  const order = (id: string, o: Record<string, unknown> = {}) => ({ id, text: `t-${id}`, currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', price: '44000', amount: '0.01', left: '0.01', time_in_force: 'gtc', create_time_ms: '1', status: 'open', ...o });
  const { c, push, state } = gate();
  push('spot.orders', [order('1', { event: 'put' })]);
  const plain = c.rest;
  let land = () => {};
  const held = new Promise<void>((r) => (land = r));
  c.rest = async (method: string, path: string, params: any) => (path === '/spot/open_orders' ? (await held, { error: null, data: [{ currency_pair: 'BTC_USDT', orders: [order('1'), order('3')] }] }) : plain(method, path, params));
  const read = c.spot.snapshot();
  await new Promise((r) => setTimeout(r, 0));
  // While the list is on its way: the first is cancelled, a second goes in.
  push('spot.orders', [order('1', { event: 'finish', finish_as: 'cancelled', status: 'cancelled' }), order('2', { event: 'put' })]);
  land();
  await read;
  assertEquals(state().orders.map((o) => o.cloid).sort(), ['t-2', 't-3']);
});

// ---- algorithms ----

const child = (o: Partial<Child> = {}): Child => ({ id: 't-td1', coin: 'BTC/USDT', buy: true, size: 0.01, price: 44_000, tif: 'Alo', reduceOnly: false, ...o });

test("Bitget: an algo's orders on spot are placed, moved and cancelled on spot, never on the perpetual of the same symbol, hedge mode or not", async () => {
  for (const hedge of [false, true]) {
    const { c, sent } = bitget();
    c.hedge = hedge;
    assertEquals(await c.childPlace([child()], null), null);
    assertEquals(await c.childPlace(Array.from({ length: 25 }, (_, i) => child({ id: `td${i}`, tif: 'Ioc', buy: false })), null), null);
    assertEquals(await c.childMove(child({ price: 44_100, size: 0.004 }), null), null);
    assertEquals(await c.childCancel([child()], null), null);
    assertEquals(await c.childCancel([child(), child({ id: 'td2' })], null), null);
    assertEquals(sent.map((m) => [m.category, m.topic, m.args.length]), [['spot', 'place-order', 1], ['spot', 'batch-place', 20], ['spot', 'batch-place', 5], ['spot', 'modify-order', 1], ['spot', 'cancel-order', 1], ['spot', 'batch-cancel', 2]]);
    assertEquals(sent[0].args[0], { symbol: 'BTCUSDT', side: 'buy', qty: '0.010000', orderType: 'limit', price: '44000.00', timeInForce: 'post_only', clientOid: 't-td1' });
    assertEquals([sent[1].args[0].side, sent[1].args[0].timeInForce, sent[1].args[0].pxAmendType, sent[1].args[0].posSide], ['sell', 'ioc', 'yes', undefined]);
    // The price alone: partly filled, the order keeps the size it was placed with.
    assertEquals(sent[3].args[0], { clientOid: 't-td1', symbol: 'BTCUSDT', price: '44100.00', autoCancel: 'no' });
    sent.length = 0;
    assertStringIncludes(await c.childPlace([child({ reduceOnly: true })], null), 'only ever sells what you own');
    assertEquals(sent.length, 0);
    // A perpetual's go where they went.
    await c.childPlace([child({ coin: 'BTC' })], null);
    assertEquals(sent[0].category, 'usdt-futures');
  }
});

test("Bitget: with no socket an algo's spot orders go over REST under SPOT", async () => {
  const { c, rest } = bitget();
  c.ws = null;
  c.ready = new Promise(() => {});
  await c.childPlace([child(), child({ id: 'td2' })], null);
  await c.childMove(child(), null);
  await c.childCancel([child()], null);
  assertEquals(rest.filter((r) => r.method === 'POST').map((r) => [r.path.split('/').pop(), r.params.category]), [['place-order', 'SPOT'], ['place-order', 'SPOT'], ['modify-order', 'SPOT'], ['cancel-order', 'SPOT']]);
});

test("Gate: an algo's orders on spot go out on spot's socket, moved and cancelled by id, or by text before Gate shows them", async () => {
  const { c, sent, futures, push } = gate();
  assertEquals(c.tick('BTC/USDT'), 0.1);
  assertEquals(await c.childPlace([child()], null), null);
  assertEquals(await c.childCancel([child()], null), null);
  push('spot.orders', [{ id: '77', text: 't-td1', event: 'put', currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01', price: '44000', time_in_force: 'poc', left: '0.004', create_time_ms: '1700000000123' }]);
  assertEquals(await c.childMove(child({ price: 44_100, size: 0.004 }), null), null);
  assertEquals(await c.childCancel([child()], null), null);
  assertEquals(sent.map((m) => [m.channel, m.payload.req_param]), [
    ['spot.order_place', { text: 't-td1', currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01000', price: '44000.0', time_in_force: 'poc' }],
    ['spot.order_cancel', { order_id: 't-td1', currency_pair: 'BTC_USDT' }],
    ['spot.order_amend', { order_id: '77', currency_pair: 'BTC_USDT', price: '44100.0' }],
    ['spot.order_cancel', { order_id: '77', currency_pair: 'BTC_USDT' }],
  ]);
  assertEquals(futures.length, 0);
  assertStringIncludes(await c.childPlace([child({ reduceOnly: true })], null), 'only ever sells what you own');
});

test("an algo's spot order over is counted by what it filled, told of its end before its fills", () => {
  const g = gate();
  g.push('spot.orders', [{ id: '77', text: 't-td1', event: 'finish', finish_as: 'cancelled', currency_pair: 'BTC_USDT', type: 'limit', side: 'buy', amount: '0.01', price: '44000', time_in_force: 'poc', left: '0.004', create_time_ms: '1700000000123' }]);
  const s = g.c.childState(child());
  assertEquals([s.open, s.known, Math.round(s.filled * 1e6) / 1e6], [false, true, 0.006]);
  const b = bitget();
  b.push('order', [{ symbol: 'BTCUSDT', category: 'spot', orderId: '1', clientOid: 't-td1', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0.01', orderStatus: 'filled', timeInForce: 'post_only', createdTime: '1700000000000' }]);
  assertEquals([b.c.childState(child()).filled, b.c.childState(child()).open], [0.01, false]);
});

test('Gate: ten spot orders a second, the rest waiting their turn; the kill switch drops those still waiting', async () => {
  const { c, sent } = gate();
  c.spot.known = true;
  const going = c.childPlace(Array.from({ length: 15 }, (_, i) => child({ id: `t-td${i}` })), null);
  await new Promise((r) => setTimeout(r, 200));
  assertEquals(sent.length, 10);
  assertEquals(await c.flatten(null, DEFAULT_GUARDS), null);
  assertStringIncludes(await going, 'kill switch');
  assertEquals(sent.filter((m) => m.channel === 'spot.order_place').length, 10);
  // Not pressed, the rest follow a second later.
  assertEquals(await c.childPlace([child({ id: 't-td20' })], null), null);
  assertEquals(sent.filter((m) => m.channel === 'spot.order_place').length, 11);
});
