/**
 * Binance's spot wallet, beside its perpetuals (`binance.ts`): an account of
 * its own there, on a socket of its own. Everything goes over that one
 * socket — orders, what is read, and what happens to the account — since
 * Binance lets no page sign for its spot REST API.
 *
 * It takes market and limit orders, and the algos' own. Binance changes no
 * spot order's price: a moved one is cancelled and placed again in one
 * request, under a new id, and here it stays the same order.
 */
import type { BinanceHub } from './binance';
import { isOpen, PING, refusal, signedParams, statusOf, TIF_OUT, type Params } from './binance-api';
import { clientId, pooled, px, qty, type Ask, type Creds, type Ref, type Told, type ToldFill } from './cex';
import { num } from './common';
import { Line, loggedIn } from './reach';

/** What the wallet needs of its account's connection, and tells it. */
export interface SpotAccount {
  creds(quiet?: boolean): Promise<Creds>;
  /** Orders pushed; or, with `asked`, every open one as listed when that many pushes had come. */
  tell(list: Told[], asked?: number): void;
  asked(): number;
  forget(id: string): void;
  own(list: { asset: string; amount: number; available: number; value: number }[], whole: boolean): void;
  filled(list: ToldFill[]): void;
  usdOf(asset: string, coin: string, at: number): number;
  atMarket: Set<string>;
  /** Its open orders were read, or it has none tradoor may see. */
  known(): void;
  complain(why: string): void;
  prefix: string;
}

const WHY: Record<string, string> = {
  INSUFFICIENT_LIQUIDITY: 'the book had too little to fill it',
  WOULD_MATCH_IMMEDIATELY: 'post only, and it would have crossed the book',
  INSUFFICIENT_BALANCES: 'not enough free in the spot wallet',
};
const NO_LINE = 'The line to Binance spot is not up: try again in a moment';

export class BinanceSpot {
  private line: Line;
  /** The coins ordered or filled since the page opened. */
  private touched = new Set<string>();
  private fillsRead = false;
  /** An order moved gets a new client id: tradoor's own for it, by that id; and the latest id, by tradoor's own. */
  private ours = new Map<string, string>();
  private latest = new Map<string, string>();
  /** Orders on their way to another price: the old one's end is kept to itself until the new one is in. */
  private moving = new Map<string, Told | null>();
  private values = new Map<string, number>();

  constructor(
    private hub: BinanceHub,
    private account: SpotAccount,
  ) {
    this.line = new Line({
      name: 'Binance',
      open: async () => {
        const ws = await hub.reach.socket(hub.hosts.spotOrders, { env: hub.env, line: 'spot' });
        try {
          const params = await signedParams(await account.creds(true), {}, hub.reach.now());
          return await loggedIn(ws, 'Binance', { id: 'login', method: 'userDataStream.subscribe.signature', params }, (m) => (m.id === 'login' ? (m.status === 200 ? null : refusal(m.error, true)) : undefined));
        } catch (e) {
          ws.close();
          throw e;
        }
      },
      ping: PING,
      id: (m) => m.id ?? undefined,
      hear: (m) => this.hear(m.event),
      up: () => void this.readAll(),
      down: (why, first) => {
        if (first) account.complain(`Spot: ${why}`);
        // A key Binance refuses for spot has no spot orders tradoor could cancel.
        if (/for spot/.test(why)) account.known();
      },
    });
  }

  start = () => this.line.start();
  stop = () => this.line.stop();
  /** Read again, with the line up: beside what it pushes. */
  read(): void {
    if (this.line.live) void this.readAll();
  }

  private async ask(method: string, params: Params, quiet = false): Promise<{ error: string | null; result: any; raw?: any }> {
    if (!(await this.line.soon())) return { error: NO_LINE, result: null };
    const id = clientId();
    const m = await this.line.ask(id, { id, method, params: await signedParams(await this.account.creds(quiet), params, this.hub.reach.now()) });
    if (m.lost) return { error: m.lost, result: null };
    return m.status === 200 ? { error: null, result: m.result } : { error: refusal(m.error, true), result: null, raw: m.error };
  }

  private reading = false;
  private async readAll() {
    // The orders' names come with the list of pairs: read again once it is there.
    if (this.reading || !this.hub.spotBySymbol.size) return;
    this.reading = true;
    try {
      const asked = this.account.asked();
      const [a, o] = await Promise.all([this.ask('account.status', { omitZeroBalances: 'true' }, true), this.ask('openOrders.status', {}, true)]);
      if (!o.error) {
        this.account.tell((o.result as any[]).flatMap((x) => this.listed(x) ?? []), asked);
        this.account.known();
      }
      if (!a.error) {
        const list = a.result.balances as any[];
        await this.price(list.map((b) => b.asset));
        this.account.own(list.map((b) => this.holding(b.asset, num(b.free), num(b.locked))), true);
        if (!this.fillsRead) await this.readFills(list.map((b) => b.asset));
      }
    } finally {
      this.reading = false;
    }
  }

  /** What one of each coin owned is worth, for those with a market. */
  private async price(assets: string[]) {
    const symbols = assets.map((x) => `${x}USDT`).filter((s) => this.hub.spotBySymbol.has(s));
    if (!symbols.length || !(await this.line.soon())) return;
    const id = clientId();
    const m = await this.line.ask(id, { id, method: 'ticker.price', params: { symbols } });
    for (const t of m.status === 200 ? (m.result as any[]) : []) this.values.set(t.symbol.slice(0, -4), num(t.price));
  }

  private holding(asset: string, free: number, locked: number) {
    const amount = free + locked;
    return { asset, amount, available: free, value: amount * (asset === 'USDT' ? 1 : (this.values.get(asset) ?? 0)) };
  }

  /** The latest fills of the coins owned or on order, read once: Binance lists them a pair at a time. */
  private async readFills(assets: string[]) {
    this.fillsRead = true;
    for (const x of assets) if (this.touched.size < 10 && this.hub.spotBySymbol.has(`${x}USDT`)) this.touched.add(`${x}USDT`);
    const lists = await pooled([...this.touched], 3, (symbol) => this.ask('myTrades', { symbol, limit: 50 }, true));
    this.account.filled(lists.flatMap((r) => (r.error ? [] : (r.result as any[]).flatMap((f) => this.fill(f.symbol, f.id, f.orderId, !!f.isBuyer, f.price, f.qty, f.commission, f.commissionAsset, f.time, !!f.isMaker) ?? []))).sort((x, y) => x.time - y.time));
  }

  private fill(symbol: string, id: unknown, order: unknown, buy: boolean, price: unknown, size: unknown, fee: unknown, asset: string, time: unknown, maker: boolean, cid?: string): ToldFill | null {
    const m = this.hub.spotBySymbol.get(symbol);
    if (!m) return null;
    const at = num(price);
    return { coin: m.coin, price: at, size: num(size), buy, time: num(time), dir: buy ? 'Buy' : 'Sell', pnl: 0, fee: num(fee) * (this.values.get(asset) ?? this.account.usdOf(asset, m.coin, at)), orderId: `s${order}`, xid: `s${symbol}:${id}`, crossed: !maker, ...(cid ? { cloid: cid } : {}) };
  }

  // ---- what the account stream says ----

  hear(e: any) {
    switch (e?.e) {
      case 'executionReport':
        return this.heardOrder(e);
      case 'outboundAccountPosition': {
        this.account.own((e.B as any[]).map((b) => this.holding(b.a, num(b.f), num(b.l))), false);
        // A coin just bought has no price here yet.
        if ((e.B as any[]).some((b) => num(b.f) + num(b.l) > 0 && b.a !== 'USDT' && !this.values.has(b.a) && this.hub.spotBySymbol.has(`${b.a}USDT`))) this.read();
        return;
      }
      case 'eventStreamTerminated':
        return this.line.restart();
    }
  }

  private heardOrder(e: any) {
    // A cancel comes under an id of its own, the order's beside it.
    const wire = e.C || e.c;
    const cid = this.ours.get(wire) ?? wire;
    this.touched.add(e.s);
    if (e.x === 'TRADE') {
      const f = this.fill(e.s, e.t, e.i, e.S === 'BUY', e.L, e.l, e.n, e.N ?? 'USDT', e.T, !!e.m, cid);
      if (f) this.account.filled([f]);
    }
    const t = this.told({ symbol: e.s, id: `s${e.i}`, cid, side: e.S, type: e.o, tif: e.f, size: num(e.q), filled: num(e.z), price: num(e.p), stop: num(e.P), status: e.X, made: num(e.O), at: num(e.T) });
    if (!t) return;
    if (/^EXPIRED/.test(e.X)) t.why = WHY[e.eR] ?? (e.X === 'EXPIRED_IN_MATCH' ? 'it would have traded with your own order' : 'what did not fill at once was cancelled');
    else if (e.X === 'REJECTED') t.why = WHY[e.r] ?? 'Binance refused it';
    if (t.open && wire !== cid) this.latest.set(cid, wire);
    if (!t.open && this.moving.has(t.id)) this.moving.set(t.id, t);
    else this.account.tell([t]);
  }

  private listed = (o: any): Told | null => this.told({ symbol: o.symbol, id: `s${o.orderId}`, cid: this.ours.get(o.clientOrderId) ?? o.clientOrderId, side: o.side, type: o.type, tif: o.timeInForce, size: num(o.origQty), filled: num(o.executedQty), price: num(o.price), stop: num(o.stopPrice), status: o.status, made: num(o.time), at: num(o.updateTime) });

  private told(o: { symbol: string; id: string; cid: string; side: string; type: string; tif: string; size: number; filled: number; price: number; stop: number; status: string; made: number; at: number }): Told | null {
    const m = this.hub.spotBySymbol.get(o.symbol);
    if (!m) return null;
    const buy = o.side === 'BUY';
    const market = o.type === 'MARKET' || this.account.atMarket.has(o.cid);
    // A stop placed on Binance itself: listed, and cancelled like any other.
    const stop = o.stop > 0 && /STOP_LOSS|TAKE_PROFIT/.test(o.type);
    const tp = /TAKE_PROFIT/.test(o.type);
    return {
      id: o.id,
      open: isOpen(o.status),
      order: { coin: m.coin, cloid: o.cid, buy, price: market ? 0 : o.price, size: Math.max(0, num((o.size - o.filled).toFixed(m.szDecimals))), origSize: o.size, kind: stop ? `${tp ? 'Take Profit' : 'Stop'} ${/LIMIT/.test(o.type) ? 'Limit' : 'Market'}` : market ? 'Market' : 'Limit', trigger: stop ? o.stop : null, triggerCondition: stop ? `${tp !== buy ? '≥' : '≤'} ${o.stop}` : '', reduceOnly: false, positionTpsl: false, tif: market ? null : o.type === 'LIMIT_MAKER' ? 'Alo' : (TIF_OUT[o.tif] ?? null), time: o.made || o.at, status: statusOf(o.status), statusTime: o.at },
    };
  }

  // ---- orders ----

  /** Post only is a type of its own on spot, with no time in force. */
  private kind = (tif: string | null) => (tif === 'Alo' ? { type: 'LIMIT_MAKER' } : { type: 'LIMIT', timeInForce: tif === 'Ioc' ? 'IOC' : 'GTC' });

  async place(a: Ask): Promise<string | null> {
    this.touched.add(a.m.symbol);
    return (await this.ask('order.place', { symbol: a.m.symbol, side: a.buy ? 'BUY' : 'SELL', ...this.kind(a.tif), quantity: qty(a.m, a.size), price: px(a.m, a.price), newClientOrderId: a.id, newOrderRespType: 'RESULT' })).error;
  }

  /** The id Binance has an order under now. */
  private wire(r: Ref): string | null {
    const cid = r.cid ?? r.order?.cloid ?? null;
    return cid === null ? null : (this.latest.get(cid) ?? cid);
  }

  async cancel(r: Ref): Promise<string | null> {
    const wire = this.wire(r);
    return wire === null ? 'Binance has no such order' : (await this.ask('order.cancel', { symbol: r.m.symbol, origClientOrderId: wire })).error;
  }

  async amend(r: Ref, price: number, size: number, buy: boolean): Promise<string | null> {
    const wire = this.wire(r);
    const cid = r.cid ?? r.order?.cloid ?? null;
    if (wire === null || cid === null) return 'Binance has no such order';
    // What has filled stays filled: the new order is for the rest.
    const left = r.order?.size ?? size;
    if (left < r.m.minQty || left * price < r.m.minUsd) return 'What is left of it is too small for Binance to place again: it stays where it is';
    const id = clientId(this.account.prefix);
    this.ours.set(id, cid);
    if (r.id) this.moving.set(r.id, null);
    const partly = !!r.order && r.order.size < r.order.origSize;
    const a = await this.ask('order.cancelReplace', {
      symbol: r.m.symbol,
      side: buy ? 'BUY' : 'SELL',
      ...this.kind(r.order?.tif ?? null),
      quantity: qty(r.m, left),
      price: px(r.m, price),
      cancelReplaceMode: 'STOP_ON_FAILURE',
      // Filled in part on the way, it is left alone: the size asked for would be more than the rest.
      cancelRestrictions: partly ? 'ONLY_PARTIALLY_FILLED' : 'ONLY_NEW',
      cancelOrigClientOrderId: wire,
      newClientOrderId: id,
    });
    const ended = r.id ? this.moving.get(r.id) : null;
    if (r.id) this.moving.delete(r.id);
    if (!a.error) {
      this.latest.set(cid, id);
      if (r.id) this.account.forget(r.id);
      return null;
    }
    if (ended) this.account.tell([ended]);
    const d = a.raw?.data;
    if (d?.cancelResult === 'SUCCESS') return `${refusal(d.newOrderResponse, true)}. The order was cancelled to move it, and is not at its old price any more`;
    if (d?.cancelResult === 'FAILURE') return refusal(d.cancelResponse, true);
    return a.error;
  }

  async past(): Promise<Told[]> {
    if (!this.line.live) return [];
    const lists = await pooled([...this.touched].slice(0, 10), 3, (symbol) => this.ask('allOrders', { symbol, limit: 50 }, true));
    return lists.flatMap((r) => (r.error ? [] : (r.result as any[]).flatMap((o) => this.listed(o) ?? [])));
  }
}
