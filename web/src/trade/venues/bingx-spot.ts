/**
 * BingX's spot wallet, beside its perpetuals (`bingx.ts`): an account of its
 * own there, with the same key, its orders over REST through tradoor's server
 * and what happens to them on a socket of its own. Its demo has none.
 *
 * It takes market and limit orders, and the algos' own. A moved order is
 * cancelled and placed again in one request, under a new id, and here it
 * stays the same order.
 */
import type { BingxHub } from './bingx';
import { cidIn, GONE, idIn, isOpen, KEY_REFUSED, movedOf, SPOT_PING, statusOf, TIF_IN, unmoved, Word, type Api } from './bingx-api';
import { clientId, pooled, px, qty, type Ask, type Ref, type Told, type ToldFill } from './cex';
import { num, throttle } from './common';
import { Line } from './reach';

/** What the wallet needs of its account's connection, and tells it. */
export interface SpotAccount {
  /** The key an account's streams open with. */
  listen(): Promise<string>;
  /** Orders pushed; or, with `asked`, every open one as listed when that many pushes had come. */
  tell(list: Told[], asked?: number): void;
  pushes(): number;
  forget(id: string): void;
  own(list: { asset: string; amount: number; available: number; value: number }[]): void;
  filled(list: ToldFill[]): void;
  usdOf(asset: string, coin: string, at: number): number;
  atMarket: Set<string>;
  /** Its open orders were read, or it has none tradoor may see. */
  known(): void;
  /** Its streams opened again, with a key that is good. */
  reopen(): void;
  complain(why: string): void;
}

interface Row {
  symbol: string;
  id: string;
  cid: string;
  buy: boolean;
  type: string;
  size: number;
  filled: number;
  price: number;
  stop: number;
  status: string;
  made: number;
  at: number;
}

export class BingxSpot {
  private line: Line;
  /** The coins ordered or filled since the page opened: BingX lists fills a pair at a time. */
  private touched = new Set<string>();
  private fillsRead = false;
  /** What tradoor asked of an order, by its client id: BingX tells neither back. */
  private sent = new Map<string, { tif: Ask['tif']; at: number }>();
  /** An order moved gets a new client id: tradoor's own for it, by that id; and the latest id, by tradoor's own. */
  private ours = new Map<string, string>();
  private latest = new Map<string, string>();
  private instead = new Map<string, string>();
  /** Orders on their way to another price: the old one's end is kept to itself until the new one is in. */
  private moving = new Map<string, Told | null>();
  private replaced = new Set<string>();
  private asked = new Set<string>();
  private resting = 'PENDING';
  private word = new Word(() => this.line.live, () => (this.account.reopen(), this.read()));
  private balancesSoon = throttle(250, () => void this.readBalances().catch(() => {}));

  constructor(
    private hub: BingxHub,
    private api: Api,
    private account: SpotAccount,
  ) {
    this.line = new Line({
      name: 'BingX',
      open: async () => {
        const key = await account.listen();
        return hub.reach.socket(`${hub.hosts.spotStreams}?listenKey=${key}`, { env: hub.env, line: 'spot', key });
      },
      ...SPOT_PING,
      id: () => undefined,
      hear: (m) => this.hear(m.data ?? m),
      up: () => {
        for (const dataType of ['spot.executionReport', 'ACCOUNT_UPDATE']) this.line.tell({ id: dataType, reqType: 'sub', dataType });
        this.read();
      },
      down: (why, first) => {
        if (first && !KEY_REFUSED.test(why)) account.complain(`Spot: ${why}`);
      },
    });
  }

  private get none(): boolean {
    return !this.hub.hosts.spotStreams;
  }
  start = () => this.none || this.line.start();
  stop = () => (this.word.stop(), this.line.stop());
  restart = () => this.line.restart();
  /** Read whole, over REST. */
  read(): void {
    if (!this.none) void this.readAll().catch(() => {});
  }

  private reading = false;
  private async readAll() {
    // The orders' names come with the list of pairs: read again once it is there.
    if (this.reading || !this.hub.spotBySymbol.size) return;
    this.reading = true;
    try {
      const asked = this.account.pushes();
      const [o, assets] = await Promise.all([this.api.ask('spotOpen'), this.readBalances()]);
      if (!o.error) {
        const rows = ((o.result?.orders ?? []) as any[]).map((x) => this.rowOf(x)).filter((x) => !this.replaced.has(x.id));
        this.account.tell(rows.flatMap((x) => this.told(x) ?? []), asked);
        this.account.known();
      } else if (KEY_REFUSED.test(o.error)) this.account.known();
      if (!this.fillsRead && assets) await this.readFills(assets);
    } finally {
      this.reading = false;
    }
  }

  /** What the wallet holds: the stream says that it changed, the list by how much. */
  private async readBalances(): Promise<string[] | null> {
    const [b, prices] = await Promise.all([this.api.ask('spotBalance'), this.hub.spotPrices()]);
    if (b.error) return null;
    const list = ((b.result?.balances ?? []) as any[]).map((x) => ({ asset: String(x.asset), free: num(x.free), amount: num(x.free) + num(x.locked) })).filter((x) => x.amount > 0);
    this.account.own(list.map((x) => ({ asset: x.asset, amount: x.amount, available: x.free, value: x.amount * (x.asset === 'USDT' ? 1 : (prices.get(x.asset) ?? 0)) })));
    return list.map((x) => x.asset);
  }

  private async readFills(assets: string[]) {
    this.fillsRead = true;
    for (const x of assets) if (this.touched.size < 10 && this.hub.spotBySymbol.has(`${x}-USDT`)) this.touched.add(`${x}-USDT`);
    const lists = await pooled([...this.touched], 3, (symbol) => this.api.ask('spotFills', { symbol, limit: 50 }));
    this.account.filled(lists.flatMap((r) => (r.error ? [] : ((r.result?.fills ?? []) as any[]).flatMap((f) => this.fill(f.symbol, f.id, f.orderId, !!f.isBuyer, f.price, f.qty, f.commission, f.commissionAsset, f.time, !!f.isMaker) ?? []))).sort((x, y) => x.time - y.time));
  }

  private fill(symbol: string, id: unknown, order: unknown, buy: boolean, price: unknown, size: unknown, fee: unknown, asset: string, time: unknown, maker: boolean, cid?: string): ToldFill | null {
    const m = this.hub.spotBySymbol.get(symbol);
    if (!m) return null;
    const at = num(price);
    // A fee is told as what it took from the wallet, below zero, on the stream and in the list alike.
    return { coin: m.coin, price: at, size: num(size), buy, time: num(time), dir: buy ? 'Buy' : 'Sell', pnl: 0, fee: -num(fee) * this.account.usdOf(asset, m.coin, at), orderId: `s${order}`, xid: `s${symbol}:${id}`, crossed: !maker, ...(cid ? { cloid: cid } : {}) };
  }

  // ---- what the account stream says ----

  hear(e: any) {
    if (e?.e === 'executionReport') this.word.came(), this.heardOrder(e);
    else if (e?.e === 'ACCOUNT_UPDATE') this.balancesSoon();
    else if (/listenKeyExpired/.test(`${e?.e} ${e?.dataType}`)) this.line.restart();
  }

  private heardOrder(e: any) {
    const wire = String(e.C || e.c || '');
    const cid = this.ours.get(wire) ?? wire;
    this.touched.add(e.s);
    if (e.x === 'TRADE' && num(e.l) > 0) {
      const f = this.fill(e.s, e.t, e.i, e.S === 'BUY', e.L, e.l, e.n, e.N ?? 'USDT', e.T, !!e.m, cid);
      if (f) this.account.filled([f]);
    }
    this.balancesSoon();
    const id = `s${e.i}`;
    if (this.replaced.has(id)) return;
    const t = this.told({ symbol: e.s, id, cid: wire, buy: e.S === 'BUY', type: e.o, size: num(e.q), filled: num(e.z), price: num(e.p), stop: num(e.P ?? e.sp), status: e.X, made: num(e.O), at: num(e.T) || num(e.E) });
    if (!t) return;
    const old = t.open ? this.instead.get(wire) : undefined;
    if (old) this.account.forget(old), this.instead.delete(wire);
    const sent = this.sent.get(wire);
    if (!t.open && t.order.status !== 'filled' && !this.asked.has(id)) {
      if (sent?.tif === 'Ioc') t.why = 'what did not fill at once was cancelled';
      else if (sent?.tif === 'Alo' && !num(e.z) && Date.now() - sent.at < 5_000) t.why = 'post only, and it would have crossed the book';
      else if (t.order.status === 'rejected') t.why = 'BingX could not place it';
    }
    if (!t.open && this.moving.has(id)) this.moving.set(id, t);
    else this.account.tell([t]);
  }

  private rowOf = (o: any): Row => ({ symbol: o.symbol, id: `s${idIn(o)}`, cid: cidIn(o), buy: o.side === 'BUY', type: o.type, size: num(o.origQty), filled: num(o.executedQty), price: num(o.price), stop: num(o.stopPrice) || num(o.StopPrice), status: o.status, made: num(o.time), at: num(o.updateTime) || num(o.time) });

  private told(o: Row): Told | null {
    const m = this.hub.spotBySymbol.get(o.symbol);
    if (!m) return null;
    const cid = this.ours.get(o.cid) ?? o.cid;
    const stop = o.stop > 0 && /STOP|TRIGGER|PROFIT/.test(o.type);
    const market = !stop && (o.type === 'MARKET' || this.account.atMarket.has(cid));
    return {
      id: o.id,
      open: isOpen(o.status),
      // A stop placed on BingX itself: listed, and cancelled like any other.
      order: { coin: m.coin, cloid: cid || null, buy: o.buy, price: market ? 0 : o.price, size: Math.max(0, num((o.size - o.filled).toFixed(m.szDecimals))), origSize: o.size, kind: stop ? `Stop ${/LIMIT/.test(o.type) ? 'Limit' : 'Market'}` : market ? 'Market' : 'Limit', trigger: stop ? o.stop : null, triggerCondition: stop ? `at ${o.stop}` : '', reduceOnly: false, positionTpsl: false, tif: market || stop ? null : (this.sent.get(o.cid)?.tif ?? 'Gtc'), time: o.made || o.at, status: statusOf(o.status), statusTime: o.at },
    };
  }

  // ---- orders ----

  private wording(m: Ask['m'], buy: boolean, size: number, price: number, tif: Ask['tif'], id: string) {
    this.sent.set(id, { tif, at: Date.now() });
    if (this.sent.size > 1000) this.sent.delete(this.sent.keys().next().value!);
    return { symbol: m.symbol, side: buy ? 'BUY' : 'SELL', type: 'LIMIT', timeInForce: TIF_IN[tif], quantity: qty(m, size), price: px(m, price), newClientOrderId: id };
  }

  async place(a: Ask): Promise<string | null> {
    this.touched.add(a.m.symbol);
    const since = Date.now();
    const { error } = await this.api.ask('spotOrder', this.wording(a.m, a.buy, a.size, a.price, a.tif, a.id));
    if (!this.line.live) this.read();
    this.word.due(since, [error]);
    return error;
  }

  /** How BingX knows an order: by its own id, or by the client id it is under there now. */
  private named(r: Ref) {
    const cid = r.cid ?? r.order?.cloid ?? null;
    return { id: r.id?.slice(1) ?? null, cid: cid === null ? null : (this.latest.get(cid) ?? cid) };
  }

  async cancel(r: Ref): Promise<string | null> {
    if (r.id) this.asked.add(r.id);
    const { id, cid } = this.named(r);
    if (!id && !cid) return GONE;
    const since = Date.now();
    const { error } = await this.api.ask('spotCancel', { symbol: r.m.symbol, ...(id ? { orderId: id } : { clientOrderId: cid! }) });
    if (!this.line.live) this.read();
    this.word.due(since, [error]);
    return error;
  }

  async amend(r: Ref, price: number, size: number, buy: boolean): Promise<string | null> {
    const { id: from, cid: wire } = this.named(r);
    const cid = r.cid ?? r.order?.cloid ?? null;
    if (!from && !wire) return GONE;
    // What has filled stays filled: the new order is for the rest.
    const left = r.order?.size ?? size;
    if (left < r.m.minQty || left * price < r.m.minUsd) return 'What is left of it is too small for BingX to place again: it stays where it is';
    const [id, since] = [clientId(), Date.now()];
    if (cid) this.ours.set(id, cid);
    if (r.id) this.moving.set(r.id, null), this.asked.add(r.id), this.instead.set(id, r.id);
    const tif = (wire ? this.sent.get(wire)?.tif : undefined) ?? ((r.order?.tif ?? 'Gtc') as Ask['tif']);
    const params = { ...this.wording(r.m, buy, left, price, tif, id), cancelReplaceMode: 'STOP_ON_FAILURE', ...(from ? { cancelOrderId: from } : { cancelClientOrderId: wire! }) };
    // Filled in part on the way, it is left alone: the size asked for would be more than the rest.
    const only = async (cancelRestrictions: string) => movedOf(await this.api.ask('spotMove', { ...params, cancelRestrictions }));
    const partly = !!r.order && r.order.size < r.order.origSize;
    let done = await only(partly ? 'PARTIALLY_FILLED' : this.resting);
    if (!partly && !done.off && done.why !== GONE && !/check the order|fewer requests|answered|reached/.test(done.why!) && !KEY_REFUSED.test(done.why!)) {
      const other = this.resting === 'PENDING' ? 'NEW' : 'PENDING';
      const again = await only(other);
      if (again.off) this.resting = other;
      done = again;
    }
    const ended = r.id ? this.moving.get(r.id) : null;
    if (r.id) this.moving.delete(r.id);
    if (!this.line.live) this.read();
    if (!done.on) {
      this.instead.delete(id);
      if (ended) this.account.tell([ended]);
      return unmoved(done);
    }
    if (cid) this.latest.set(cid, id);
    if (r.id) this.replaced.add(r.id), this.account.forget(r.id);
    this.word.due(since, [null]);
    // More of it had filled than was known when it was asked: the new one gives that back.
    const over = partly ? num((done.filled - (r.order!.origSize - r.order!.size)).toFixed(r.m.szDecimals)) : 0;
    if (over < r.m.step / 2) return null;
    const next: Ref = { m: r.m, id: done.id ? `s${done.id}` : null, cid, order: { ...r.order!, size: num((left - over).toFixed(r.m.szDecimals)), origSize: left - over } };
    return next.order!.size >= r.m.minQty && next.order!.size * price >= r.m.minUsd ? this.amend(next, price, next.order!.size, buy) : this.cancel(next);
  }

  async past(): Promise<Told[]> {
    if (this.none || !this.hub.spotBySymbol.size) return [];
    const r = await this.api.ask('spotPast', { pageSize: 100, pageIndex: 1 });
    return r.error ? [] : ((r.result?.orders ?? []) as any[]).flatMap((o) => this.told(this.rowOf(o)) ?? []);
  }
}
