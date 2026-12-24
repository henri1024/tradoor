/**
 * What Binance, Bybit, OKX, BingX and Bitunix share in the trade worker: a hub of markets,
 * best prices and the books a DOM draws, and an account's connection — its
 * balance, positions, orders, TP / SL and fills kept as the exchange tells
 * of them, and every order held to the same guards and sent the same way.
 * Each exchange's own module says only how it words these things.
 *
 * Every order is a limit. One at the market is a limit that fills at once or
 * not at all, no further from the best price than the slippage guard and
 * inside the exchange's own band: so the guard holds on all of them, and both
 * sides of a spot order take coins.
 */
import { baseOf, isSpot, spotPair, SPOT_QUOTE, VENUE_INFO, type AccountRef, type Fill, type FundingPay, type Guards, type Holding, type Link, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position, type Tif, type Venue } from '../protocol';
import { positionFills } from '../position-fills';
import { midOf, reprice } from '../reprice';
import { childOf, emptyState, Follows, guard, isPartial, marketBound, num, partialSize, SPOT_REDUCE, SPOT_UNREAD, spotRefusal, throttle, tpslOf, unanswered, type Candle, type Child, type Conn, type Env, type Hub } from './common';
import { Reach, words, type Feed } from './reach';

export interface Market extends MarketInfo {
  symbol: string;
  tick: number;
  /** The smallest change of a size, in coins. */
  step: number;
  /** The smallest size, in coins. */
  minQty: number;
  /** Coins in one of the exchange's units: a contract's on OKX, 1 elsewhere; and the decimals its sizes are written with. */
  lot: number;
  digits: number;
  /** How far from the mark a limit may be, a fraction; 0 where the exchange brings it inside itself. */
  band: number;
  /** OKX's number for the market, which its sockets take in place of its name. */
  code?: number;
}

/** A number as an exchange takes it: a plain decimal string, never an exponent. */
export const fixed = (v: number, decimals: number): string => v.toFixed(Math.max(0, Math.min(12, decimals)));
/** The decimals a step is written with: 3 for 0.001, none for 10. */
export const decimals = (step: number): number => (step.toFixed(12).replace(/0+$/, '').split('.')[1] ?? '').length;
/** Coins on the market's grid: rounded down, never more than asked. */
export const onStep = (m: Market, size: number): number => num(fixed(Math.floor(size / m.step + 1e-9) * m.step, m.szDecimals));
/** A size as the exchange takes it. */
export const qty = (m: Market, size: number): string => fixed((Math.floor(size / m.step + 1e-9) * m.step) / m.lot, m.digits);
export const px = (m: Market, price: number): string => fixed(Math.round(price / m.tick) * m.tick, m.pxDecimals);
/** A market order's worst price on the grid: rounded towards the book, never past the guard. */
const pxWithin = (m: Market, price: number, buy: boolean): number => num(fixed((buy ? Math.floor(price / m.tick + 1e-9) : Math.ceil(price / m.tick - 1e-9)) * m.tick, m.pxDecimals));

type Levels = [number, number][];

export abstract class CexHub implements Hub {
  markets = new Map<string, MarketInfo>();
  byCoin = new Map<string, Market>();
  bySymbol = new Map<string, Market>();
  /** The spot markets, by symbol: on some exchanges the perpetuals' share their names. */
  spotBySymbol = new Map<string, Market>();
  books: Record<string, { bid: number; ask: number }> = {};
  /** Each perpetual's mark price: what a position's PnL is worked out at. */
  marks: Record<string, number> = {};
  link: Link = 'closed';
  readonly name: string;
  readonly reach: Reach;
  protected conns = new Map<string, CexConn>();
  /** The public sockets, the perpetuals' first: its line is the hub's. */
  protected abstract readonly feeds: Feed[];
  private followed = new Set<string>();
  private ladders = new Set<string>();
  private sides = new Map<string, { bids: Map<number, number>; asks: Map<number, number> }>();
  private depthOut = new Map<string, () => void>();
  private closed = false;
  private sayBooks = throttle(80, () => this.env.say({ t: 'books', venue: this.venue, network: this.network, books: this.books }));

  constructor(
    readonly venue: Venue,
    readonly network: Network,
    readonly env: Env,
  ) {
    this.name = VENUE_INFO[venue].name;
    this.reach = new Reach(this.name, venue, network === 'testnet', !VENUE_INFO[venue].direct);
  }

  /** The exchange's markets priced in USDT, over public REST. */
  protected abstract perps(): Promise<Market[]>;
  protected abstract spots(): Promise<Market[]>;
  protected abstract setClock(): Promise<void>;
  /** The topics that give a market's prices, by feed; with `ladder`, its book too. */
  protected abstract topics(m: Market, ladder: boolean): [feed: number, topic: string][];
  protected abstract askBest(m: Market): Promise<{ bid: number; ask: number }>;
  protected abstract askCandles(m: Market, tf: string, count: number): Promise<Candle[]>;

  async start(): Promise<void> {
    const [list] = await Promise.all([this.perps(), this.setClock().catch(() => {})]);
    if (!list.length) throw new Error(`${this.name} listed no markets`);
    this.list(list, this.bySymbol);
    this.feeds[0]!.start();
    // After the perpetuals, which wait for nothing of spot's.
    void this.startSpot();
  }

  /** The spot markets, read once; tried again every 30 s until they come. */
  private async startSpot(): Promise<void> {
    if (this.closed) return;
    try {
      this.list(await this.spots(), this.spotBySymbol);
    } catch {
      return void setTimeout(() => void this.startSpot(), 30_000);
    }
    this.follows.refresh();
    for (const c of this.conns.values()) c.spotRead();
  }

  private list(markets: Market[], by: Map<string, Market>) {
    for (const m of markets) {
      this.byCoin.set(m.coin, m);
      this.markets.set(m.coin, m);
      by.set(m.symbol, m);
    }
    this.sayMarkets();
  }

  /** Each coin's highest leverage, where the exchange tells it to an account alone. */
  levered(most: Map<string, number>): void {
    let any = false;
    for (const [symbol, leverage] of most) {
      const m = this.bySymbol.get(symbol);
      if (m && leverage > 0 && m.maxLeverage !== leverage) (m.maxLeverage = leverage), (any = true);
    }
    if (any) this.sayMarkets();
  }

  private sayMarkets() {
    this.env.say({ t: 'markets', venue: this.venue, network: this.network, markets: [...this.byCoin.values()].map(({ coin, szDecimals, pxDecimals, maxLeverage, minUsd }) => ({ coin, szDecimals, pxDecimals, maxLeverage, minUsd })) });
  }

  /** Public REST, parsed; the exchange's refusal thrown in its words. */
  protected async read(url: string): Promise<any> {
    const res = await this.reach.get(url);
    const body = await res.json().catch(() => null);
    if (res.status === 451 || res.status === 403) throw new Error(`${this.name} does not serve this network (${res.status})`);
    if (body === null || !res.ok) throw new Error(body?.msg ?? body?.error ?? `${this.name} answered ${res.status}`);
    return body;
  }

  add(conn: Conn) {
    const c = conn as unknown as CexConn;
    this.conns.set(c.ref.id, c);
    c.subscribe();
  }

  remove(id: string) {
    this.conns.get(id)?.unsubscribe();
    this.conns.delete(id);
  }

  close() {
    this.closed = true;
    for (const f of this.feeds) f.stop();
    for (const c of this.conns.values()) c.unsubscribe();
  }

  protected setLink = (l: Link) => {
    if (this.link === l) return;
    this.link = l;
    this.env.say({ t: 'link', venue: this.venue, network: this.network, link: l });
  };
  protected sayRtt = (ms: number) => this.env.say({ t: 'rtt', venue: this.venue, network: this.network, ms });

  /** A socket gone: its prices are old, and an old price is none. An order asks the exchange for the price now instead. */
  protected forget(spot: boolean) {
    for (const c of Object.keys(this.books)) if (isSpot(c) === spot) delete this.books[c];
    for (const c of this.sides.keys()) if (isSpot(c) === spot) this.sides.delete(c);
  }

  /** A market's best prices; a side not told of keeps its own. */
  protected quote(m: Market, bid: number, ask: number) {
    if (!this.followed.has(m.coin)) return;
    const was = this.books[m.coin];
    this.books[m.coin] = { bid: bid || (was?.bid ?? 0), ask: ask || (was?.ask ?? 0) };
    this.priced();
  }

  protected mark(m: Market, price: number) {
    if (!(price > 0)) return;
    this.marks[m.coin] = price;
    this.priced();
  }

  private priced() {
    for (const c of this.conns.values()) c.priced();
    this.sayBooks();
  }

  /** A market's book: whole, or its changes, where a size of 0 takes a level away. */
  protected book(m: Market, bids: unknown[][], asks: unknown[][], whole: boolean) {
    if (!this.ladders.has(m.coin)) return;
    let s = this.sides.get(m.coin);
    if (!s || whole) this.sides.set(m.coin, (s = { bids: new Map(), asks: new Map() }));
    for (const [list, side] of [[bids, s.bids], [asks, s.asks]] as const)
      for (const [p, q] of list) {
        if (num(q) > 0) side.set(num(p), num(q) * m.lot);
        else side.delete(num(p));
      }
    let say = this.depthOut.get(m.coin);
    if (!say) {
      say = throttle(100, () => {
        const cur = this.sides.get(m.coin);
        if (cur) this.env.say({ t: 'depth', venue: this.venue, network: this.network, coin: m.coin, ...this.top(cur, 30) });
      });
      this.depthOut.set(m.coin, say);
    }
    say();
  }

  private top(s: { bids: Map<number, number>; asks: Map<number, number> }, n: number): { bids: Levels; asks: Levels } {
    return { bids: [...s.bids].sort((x, y) => y[0] - x[0]).slice(0, n), asks: [...s.asks].sort((x, y) => x[0] - y[0]).slice(0, n) };
  }

  /** The best of a book kept here, for a market whose only stream is its book. */
  protected quoteBook(m: Market) {
    const s = this.sides.get(m.coin);
    if (s) this.quote(m, Math.max(0, ...s.bids.keys()), s.asks.size ? Math.min(...s.asks.keys()) : 0);
  }

  private follows = new Follows((c, t, l) => this.apply(c, t, l));
  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[] = []) {
    this.follows.panels(coins, tickets, ladders);
  }
  want(owner: string, coins: string[]) {
    this.follows.want(owner, coins);
  }

  private apply(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) {
    this.ladders = new Set(ladders.filter((c) => this.byCoin.has(c)));
    for (const c of this.sides.keys()) if (!this.ladders.has(c)) this.sides.delete(c);
    const next = new Set([...coins, ...tickets.map((t) => t.coin), ...this.ladders].filter((c) => this.byCoin.has(c)));
    for (const c of this.followed) if (!next.has(c)) delete this.books[c], delete this.marks[c];
    this.followed = next;
    const by = this.feeds.map(() => new Set<string>());
    for (const c of next) for (const [i, topic] of this.topics(this.byCoin.get(c)!, this.ladders.has(c))) by[i]!.add(topic);
    this.feeds.forEach((f, i) => f.follow(by[i]!));
  }

  async candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    const m = this.byCoin.get(coin);
    return m ? (await this.askCandles(m, tf, count)).sort((a, b) => a.t - b.t) : [];
  }

  /** The best bid and ask now: the stream's, or asked for when there are none. */
  async best(coin: string): Promise<{ bid: number; ask: number }> {
    const b = this.books[coin];
    if (b && b.bid > 0 && b.ask > 0) return b;
    const m = this.byCoin.get(coin);
    if (!m) throw new Error(`${coin} is not traded on ${this.name}`);
    const fresh = await this.askBest(m);
    if (!(fresh.bid > 0 && fresh.ask > 0)) throw new Error(`No price for ${coin}`);
    return fresh;
  }
}

/** One order as every exchange is asked for it, before its own words. */
export interface Ask {
  m: Market;
  buy: boolean;
  /** In coins, on the market's grid. */
  size: number;
  price: number;
  tif: Tif;
  reduceOnly: boolean;
  id: string;
  /** At the market: a limit that fills at once or not at all. */
  market: boolean;
  tp?: number;
  sl?: number;
}

/** A stop to open, add or reduce: at the market once its trigger is reached, or (`limit`) at `price`. */
export interface StopAsk {
  m: Market;
  buy: boolean;
  size: number;
  trigger: number;
  /** Waits for the price to rise to its trigger; else to fall. */
  rise: boolean;
  /** On the side a take profit is. */
  tp: boolean;
  limit: boolean;
  price: number;
  reduceOnly: boolean;
  id: string;
}

/** An order there already: by the exchange's id, or by tradoor's own. */
export interface Ref {
  m: Market;
  id: string | null;
  cid: string | null;
  order: OpenOrder | null;
}

/** An order as an exchange tells of it, by the exchange's id. */
export interface Told {
  id: string;
  open: boolean;
  order: Omit<PastOrder, 'oid'>;
  /** Why the exchange ended it, where nobody asked it to. */
  why?: string;
}

/** A fill as an exchange tells of it, by its ids: its own, and its order's. */
export type ToldFill = Omit<Fill, 'oid' | 'tid'> & { xid: string; orderId: string };

/** A position, and which side of the coin it is where both are held. */
export interface Held extends Position {
  side: 'long' | 'short';
}

/** One leg of a position's TP / SL, as it stands. */
export type Leg = { id: string; order: OpenOrder };

const WATCHING = 'Watching only: this account has no API key';
/** An exchange's word for an order that is not there: done already, as far as a cancel goes. */
const GONE = /no such order/i;
/** Requests at once where an exchange takes them one by one. */
const AT_ONCE = 10;

/** `run` on every item, at most `n` at once, their results in order. */
export async function pooled<T, R>(items: T[], n: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await run(items[i]!);
      }
    }),
  );
  return out;
}

export const chunks = <T>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

/** A client order id of tradoor's own: letters and digits, 32 at most, `prefix` before it where an exchange counts a partner by it. */
export const clientId = (prefix = ''): string => `${prefix}td${Date.now().toString(36)}${crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36)}`;

/** A key as it is kept: the API key, its secret, and OKX's passphrase, one JSON. */
export interface Creds {
  k: string;
  s: string;
  p?: string;
}

export abstract class CexConn<H extends CexHub = CexHub> implements Conn {
  state = emptyState();
  protected stopped = true;
  /** The exchange's ids are past what a number holds: each gets a small one of tradoor's. */
  private ids = new Map<string, number>();
  private orderIds = new Map<number, string>();
  /** Each order's client id, for a fill that does not say it. */
  protected cids = new Map<string, string>();
  protected positions = new Map<string, Held>();
  /** Every open order, TP / SL and stop, by its id. */
  protected open = new Map<string, OpenOrder>();
  /** Orders seen leaving the open list this session, newest first (at most 100). */
  private closed: PastOrder[] = [];
  /** A coin's long and short are held apart. */
  protected hedge = false;
  /** Each market's leverage and margin as set on the exchange, by symbol: a coin with no position keeps what was set. */
  protected setUp = new Map<string, { leverage: number; cross: boolean }>();
  private setUpAsked = new Set<string>();
  /** USDT free to open positions with. */
  protected available = 0;
  /** The equity less the positions' PnL when last read: as each position is priced again, equity moves with it. */
  private equityBase: number | null = null;
  /** What the account owns on spot, by coin. */
  protected owned = new Map<string, Holding>();
  /** Its open spot orders were read, or the key may not trade spot. */
  protected spotKnown = false;
  /** tradoor's orders at the market: limits on the exchange. */
  protected atMarket = new Set<string>();
  /** The client ids of algos' orders. */
  private kids = new Set<string>();
  /** What the exchange pushed of each order, numbered: a list asked for before a push is older than it. */
  protected pushes = 0;
  private pushed = new Map<string, { n: number; at: number }>();
  /** How long the exchange's lists may be behind its own stream, in ms: a push that fresh outweighs a list asked for after it. */
  protected lag = 0;
  /** The positions and the open orders were read once: nothing is said of the account before, so none is taken for none. */
  protected loaded = false;
  /** Read over REST for as long as the account's stream is down; and every so often beside it. */
  private poller = 0;
  /** How many fives of seconds between two whole reads while the stream is down: more where they cost much, or the key is refused. */
  protected downEvery = 1;
  private said = new Map<string, number>();
  protected changed = throttle(50, () => {
    if (!this.loaded) return;
    this.state.at = Date.now();
    this.hub.env.say({ t: 'state', account: this.ref.id, state: this.state });
  });
  /** The figures and positions read again soon: what an order or a fill moved. */
  protected refresh = throttle(500, () => void this.readAccount(true).catch(() => {}));

  constructor(
    public ref: AccountRef,
    protected hub: H,
  ) {}

  // ---- each exchange's own words ----

  /** Its sockets opened. */
  protected abstract begin(): void;
  protected abstract end(): void;
  /** Whether the account's stream is up. */
  protected abstract streaming(): boolean;
  /** Everything read over REST: figures, positions, open orders, TP / SL, the latest fills. True once positions and orders are known. */
  protected abstract readAll(): Promise<boolean>;
  /** The figures and the positions alone. */
  protected abstract readAccount(quiet?: boolean): Promise<void>;
  /** A coin's leverage and margin mode, where the exchange lists them one coin at a time. */
  protected readSetUp(_m: Market): void {}
  /** Orders placed: each one's refusal, or null. */
  protected abstract send(asks: Ask[]): Promise<(string | null)[]>;
  protected abstract sendStop(ask: StopAsk): Promise<string | null>;
  /** An order's price changed; `size` its whole size in coins, what has filled with it. */
  protected abstract amend(ref: Ref, price: number, size: number, buy: boolean): Promise<string | null>;
  /** Orders, TP / SL and stops cancelled, all of one kind of market: each one's refusal, or null. */
  protected abstract drop(refs: Ref[]): Promise<(string | null)[]>;
  /** A stop's trigger moved; a stop-limit's limit with it, the gap kept. */
  protected abstract moveTrigger(ref: Ref & { id: string; order: OpenOrder }, trigger: number): Promise<string | null>;
  /** The whole position's TP or SL (or both), taking the place of `there`. */
  protected abstract setExits(m: Market, p: Held, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null>;
  /** A part of the position's, beside the others. */
  protected abstract addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null>;
  protected abstract setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null>;
  protected abstract addMargin(m: Market, p: Held, usd: number): Promise<string | null>;
  protected abstract past(): Promise<PastOrder[]>;
  abstract fundingHistory(since: number): Promise<FundingPay[]>;
  /** Its refusal of an order in the wrong position mode, where the two do not agree on it. */
  protected wrongMode(_no: string): boolean {
    return false;
  }
  /** What TP / SL an entry of its kind can carry, in words where it cannot. */
  protected entryExits(_req: OrderRequest): string | null {
    return null;
  }

  // ---- the account's line ----

  subscribe() {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.ref.mode !== 'trade') return;
    this.begin();
    let n = 0;
    // The stream carries changes; what it does not say (a liquidation price, margin) is read every 15 s. While it is
    // down, everything is.
    this.poller = setInterval(() => {
      n++;
      if (this.streaming()) n % 3 === 0 && this.refresh();
      else if (n % this.downEvery === 0) void this.snapshot();
    }, 5_000) as unknown as number;
  }

  unsubscribe() {
    this.stopped = true;
    clearInterval(this.poller);
    this.end();
  }

  private reading = false;
  private readAgain = false;
  /** The account read whole, one read at a time: asked for during one, it is read once more after. */
  protected async snapshot(): Promise<void> {
    if (this.ref.mode !== 'trade') return;
    if (this.reading) return void (this.readAgain = true);
    this.reading = true;
    do {
      this.readAgain = false;
      if (await this.readAll().catch(() => false)) this.loaded = true;
      this.changed();
    } while (this.readAgain && !this.stopped);
    this.reading = false;
  }

  /** Something the person should know, said once; again only after `every` ms, for what may come back. */
  protected complain(why: string, every = Infinity) {
    if (/locked/.test(why) || Date.now() - (this.said.get(why) ?? -Infinity) < every) return;
    this.said.set(why, Date.now());
    this.hub.env.say({ t: 'error', message: `${this.ref.label}: ${why}` });
  }

  /** The spot markets came after the account: what it owns and its spot orders, read against them. */
  spotRead() {
    this.listHoldings();
    if (!this.stopped) void this.snapshot();
  }

  /** The key for one use: read, parsed, and its bytes wiped. */
  protected async creds(quiet = false): Promise<Creds> {
    let raw: Uint8Array | null;
    try {
      raw = await this.hub.env.secret(this.ref.id, quiet);
    } catch {
      throw new Error('The keys are locked: unlock them to trade');
    }
    if (!raw) throw new Error('This account has no API key');
    try {
      return JSON.parse(new TextDecoder().decode(raw)) as Creds;
    } finally {
      raw.fill(0);
    }
  }

  /** Something done to the account, noted in the activity: sent, then how it went. `null`: an algo's own, not noted. */
  protected async noted(what: string | null, run: () => Promise<string | null>): Promise<string | null> {
    if (this.ref.mode !== 'trade') return WATCHING;
    const note = what === null ? () => {} : this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    // The key is read for each, though a socket logged in needs it no more: locked keys trade nothing, and one used stays open.
    const no = await this.creds()
      .then(run)
      .catch((e) => words(e));
    note(no ? 'refused' : 'ok', no ?? 'accepted');
    return no;
  }

  // ---- what the exchange tells, kept ----

  protected idOf(id: string): number {
    let n = this.ids.get(id);
    if (n === undefined) {
      n = this.ids.size + 1;
      this.ids.set(id, n);
      this.orderIds.set(n, id);
    }
    return n;
  }

  /**
   * Orders told of. Pushed, or (`whole`) every open one of a kind as listed: any other of that kind is then gone,
   * but for one pushed since the list was asked for, whose push is the newer word.
   */
  protected tell(list: Told[], whole?: { of: (o: OpenOrder) => boolean; asked: number }) {
    const newer = (id: string) => {
      const p = this.pushed.get(id);
      return !!whole && !!p && (p.n > whole.asked || Date.now() - p.at < this.lag);
    };
    if (whole) for (const [id, o] of this.open) if (whole.of(o) && !newer(id)) this.open.delete(id);
    for (const { id, open, order: told, why } of list) {
      if (newer(id)) continue;
      const order: PastOrder = { ...told, oid: this.idOf(id) };
      if (!whole) {
        this.pushed.delete(id);
        this.pushed.set(id, { n: ++this.pushes, at: Date.now() });
        if (this.pushed.size > 1000) this.pushed.delete(this.pushed.keys().next().value!);
      }
      if (order.cloid) this.cids.set(id, order.cloid);
      if (open) {
        const { status: _s, statusTime: _t, ...o } = order;
        this.open.set(id, o);
        continue;
      }
      this.open.delete(id);
      this.closed = [order, ...this.closed.filter((c) => c.oid !== order.oid)].slice(0, 100);
      // An order the exchange undid after taking it is said aloud, but not an algo's (a chase places its own again).
      if (!whole && why && (order.size > 0 || order.positionTpsl) && !this.kids.has(order.cloid ?? ''))
        this.hub.env.activity(this.ref.id, order.trigger !== null ? `${order.coin} ${order.kind} at ${order.trigger}` : `${order.buy ? 'Buy' : 'Sell'} ${order.origSize} ${order.coin}${order.price && order.kind !== 'Market' ? ` @ ${order.price}` : ''}`)('refused', `${this.hub.name} cancelled ${order.size < order.origSize ? `the ${num(order.size.toFixed(10))} left` : 'it'}: ${why}`, true);
    }
    this.listOrders();
  }

  /** The open orders, a whole position's TP / SL as large as the position is. */
  protected listOrders() {
    this.state.orders = [...this.open.values()].map((o) => {
      const p = o.positionTpsl ? [...this.positions.values()].find((x) => x.coin === o.coin && x.size < 0 === o.buy) : undefined;
      return p ? { ...o, size: Math.abs(p.size), origSize: Math.abs(p.size) } : o;
    });
    this.changed();
  }

  /** Positions told of: every one there is, or those that changed (gone at a size of 0). */
  protected hold(list: [key: string, p: Held][], whole: boolean) {
    if (whole) this.positions.clear();
    if (this.fundingApart) for (const [, p] of list) p.funding = this.fundingOf(p);
    for (const [key, p] of list) {
      if (!p.size) {
        this.positions.delete(key);
        continue;
      }
      this.positions.set(key, p);
      const prev = this.state.assetData[p.coin];
      this.state.assetData[p.coin] = { leverage: p.leverage || (prev?.leverage ?? 0), cross: p.cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
    }
    this.listPositions();
    this.sizes();
    this.listOrders();
  }

  /** An exchange that does not say a position's funding with it: added up here from the payments since it opened. */
  protected readonly fundingApart: boolean = false;
  private paid: FundingPay[] = [];
  private paidHour = 0;
  /** The payments of the last week, read again once an hour while a position is held: funding is settled on the hour. */
  protected readPaid() {
    const hour = Math.floor((Date.now() - 60_000) / 3_600_000);
    if (!this.fundingApart || !this.positions.size || hour === this.paidHour) return;
    this.paidHour = hour;
    void this.fundingHistory(Date.now() - 7 * 86_400_000).then(
      (paid) => {
        this.paid = paid;
        this.hold([...this.positions], false);
      },
      () => (this.paidHour = 0),
    );
  }
  private fundingOf(p: Position): number {
    if (!this.paid.length) return p.funding;
    const since = positionFills(this.state.fills, p.coin, p.size);
    const opened = this.state.fills.reduce((t, f) => (since.has(f.tid) ? Math.min(t, f.time) : t), Infinity);
    return this.paid.reduce((s, f) => (f.coin === p.coin && f.time >= (Number.isFinite(opened) ? opened : 0) ? s + f.amount : s), 0);
  }

  private listPositions() {
    this.state.positions = [...this.positions.values()].map(({ side: _, ...p }) => p);
    this.state.notional = this.state.positions.reduce((s, p) => s + p.value, 0);
  }

  protected setHedge(on: boolean) {
    this.state.twoSided = this.hedge = on;
  }

  /** The account's figures: its equity with the positions' PnL in it, the margin in use, what is free. */
  protected balance(value: number, marginUsed: number, available: number) {
    this.state.value = value;
    this.state.marginUsed = marginUsed;
    this.state.withdrawable = this.available = Math.max(0, available);
    this.equityBase = value - this.state.positions.reduce((s, p) => s + p.pnl, 0);
    this.sizes(true);
    this.changed();
  }

  /** What is owned on spot: all of it, or the coins that changed. */
  protected own(list: { asset: string; amount: number; available: number; value: number }[], whole: boolean) {
    if (whole) this.owned.clear(), (this.state.holdings ??= []);
    for (const h of list) {
      if (h.amount > 0) this.owned.set(h.asset, { ...h, available: Math.min(h.amount, Math.max(0, h.available)), coin: null });
      else this.owned.delete(h.asset);
    }
    this.listHoldings();
    this.sizes(true);
    this.changed();
  }

  /** What is owned, the most worth first, each with its market where tradoor trades one. */
  protected listHoldings() {
    if (!this.owned.size && !this.state.holdings) return;
    this.state.holdings = [...this.owned.values()].map((h) => ({ ...h, coin: this.hub.byCoin.has(spotPair(h.asset)) ? spotPair(h.asset) : null })).sort((x, y) => y.value - x.value);
  }

  /** Fills told of, the oldest first, once each however often they are. */
  protected filled(list: ToldFill[]) {
    const known = new Set(this.state.fills.map((f) => f.tid));
    const fresh: Fill[] = [];
    for (const { orderId, ...f } of list) {
      const tid = this.idOf(`x${f.xid}`);
      if (known.has(tid)) continue;
      known.add(tid);
      const cloid = f.cloid || this.cids.get(orderId);
      fresh.push({ ...f, oid: this.idOf(orderId), tid, ...(cloid ? { cloid } : {}) });
    }
    if (!fresh.length) return;
    this.state.fills = [...fresh.reverse(), ...this.state.fills].sort((a, b) => b.time - a.time).slice(0, 2000);
    this.changed();
  }

  /** What one of a coin is worth in USD, for a fee paid in it: the coin traded at its fill's price, another at its holding's, or its market's. */
  protected usdOf(asset: string, coin: string, at: number): number {
    if (!asset || /^(USDT|USDC|FDUSD|USD1)$/.test(asset)) return 1;
    if (asset === baseOf(coin)) return at;
    const h = this.owned.get(asset);
    return h && h.value > 0 ? h.value / h.amount : midOf(this.hub.books[spotPair(asset)]) || midOf(this.hub.books[asset]);
  }

  /** What a fill did, in words. */
  protected dirOf = (coin: string, buy: boolean, closing: boolean): string => (isSpot(coin) ? (buy ? 'Buy' : 'Sell') : `${closing ? 'Close' : 'Open'} ${closing === buy ? 'Short' : 'Long'}`);

  /** A new price: each position at it, and the most a buy or a sell can be. */
  priced() {
    const sized = this.sizes();
    if (this.repriced() || sized) this.changed();
  }

  /** Each position at the mark now: the exchange sends one when it changes, not as the price moves. */
  private repriced(): boolean {
    let any = false;
    for (const [key, p] of this.positions) {
      const next = reprice(p, this.hub.marks[p.coin] || midOf(this.hub.books[p.coin]));
      if (next) this.positions.set(key, next), (any = true);
    }
    if (!any) return false;
    this.listPositions();
    if (this.equityBase !== null) this.state.value = this.equityBase + this.state.positions.reduce((s, p) => s + p.pnl, 0);
    return true;
  }

  /** The most a buy or a sell can be, in coins, for each priced market: what is free times the leverage; on spot, what USDT buys and what is owned. */
  protected sizes(force = false): boolean {
    let any = false;
    for (const [coin, b] of Object.entries(this.hub.books)) {
      const mid = midOf(b);
      const m = this.hub.byCoin.get(coin);
      if (!(mid > 0) || !m) continue;
      const prev = this.state.assetData[coin];
      const set = this.setUp.get(m.symbol);
      if (!isSpot(coin) && !set && !this.setUpAsked.has(coin) && !this.stopped && this.ref.mode === 'trade') {
        this.setUpAsked.add(coin);
        this.readSetUp(m);
      }
      const lev = isSpot(coin) ? 1 : prev?.leverage || set?.leverage || Math.min(10, m.maxLeverage);
      const maxBuy = ((isSpot(coin) ? (this.owned.get(SPOT_QUOTE)?.available ?? 0) : this.available) * lev) / mid;
      const maxSell = isSpot(coin) ? (this.owned.get(baseOf(coin))?.available ?? 0) : maxBuy;
      if (!force && prev && Math.abs(prev.maxBuy - maxBuy) <= maxBuy * 1e-4 && (!isSpot(coin) || prev.maxSell === maxSell)) continue;
      this.state.assetData[coin] = { leverage: lev, cross: isSpot(coin) ? false : (prev?.cross ?? set?.cross ?? true), maxBuy, maxSell };
      any = true;
    }
    return any;
  }

  /** A coin's leverage and margin mode, as the exchange has them: shown and used with no position open. */
  protected setTo(m: Market, leverage: number, cross: boolean) {
    this.setUp.set(m.symbol, { leverage, cross });
    // A position's own, where one is open, is the one it is at.
    if ([...this.positions.values()].some((p) => p.coin === m.coin)) return;
    const prev = this.state.assetData[m.coin];
    this.state.assetData[m.coin] = { leverage, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
  }

  // ---- orders ----

  /** A market order's price: the slippage guard past the best, inside what the exchange lets a limit be from the mark. */
  private within(m: Market, buy: boolean, bound: number): number {
    const mark = this.hub.marks[m.coin] || midOf(this.hub.books[m.coin]);
    // A little inside the band: the mark moves while the order is on its way.
    const edge = m.band > 0 && mark > 0 ? mark * (1 + (buy ? 1 : -1) * m.band * 0.9) : bound;
    return pxWithin(m, buy ? Math.min(bound, edge) : Math.max(bound, edge), buy);
  }

  /** Orders sent, the first refusal said. Any refused for the position mode was not taken, and goes once more in the other. */
  private async sendAll(asks: Ask[]): Promise<string | null> {
    const no = await this.send(asks);
    const again = asks.filter((_, i) => no[i] && this.wrongMode(no[i]!));
    if (!again.length) return no.find((x) => x !== null) ?? null;
    this.setHedge(!this.hedge);
    const then = await this.send(again);
    return no.find((x) => x !== null && !this.wrongMode(x)) ?? then.find((x) => x !== null) ?? null;
  }

  async place(req: OrderRequest): Promise<string | null> {
    const { name } = this.hub;
    const m = this.hub.byCoin.get(req.coin);
    if (!m) return `${req.coin} is not traded on ${name}`;
    if (this.ref.mode !== 'trade') return WATCHING;
    const cannot = isSpot(req.coin) ? spotRefusal(req) : req.tp || req.sl ? this.entryExits(req) : null;
    if (cannot) return cannot;
    const g = req.guards;
    const book = await this.hub.best(req.coin).catch(() => this.hub.books[req.coin]);
    const reduceOnly = !!req.reduceOnly;
    // No more than there is to reduce: an exchange may refuse the whole order for it.
    const held = reduceOnly ? [...this.positions.values()].filter((p) => p.coin === req.coin && p.size < 0 === req.buy).reduce((s, p) => s + Math.abs(p.size), 0) : 0;
    const size = onStep(m, held > 0 ? Math.min(req.size, held) : req.size);
    if (!(size > 0) || size < m.minQty) return `Below ${m.coin}'s smallest size on ${name}, ${Math.max(m.minQty, m.step)}`;
    const side = req.buy ? 'Buy' : 'Sell';
    const id = this.childId(req.coin);
    if (req.kind === 'stop' || req.kind === 'stopLimit') {
      const trigger = req.trigger ?? 0;
      if (!(trigger > 0)) return 'A stop needs its trigger price';
      const limit = req.kind === 'stopLimit';
      // Held to the most an order may be worth; not to the price guard, as it waits away from the price by design.
      const no = guard(m, undefined, req.buy, size, limit ? (req.price ?? 0) : trigger, g, reduceOnly);
      if (no) return no;
      // A buy stop waits for the price to rise to it, a sell stop for it to fall; on the other side it is a take profit.
      const tp = tpslOf(req.buy, trigger, book) === 'tp';
      return this.noted(`${side} ${size} ${m.coin} stop @ ${trigger}${limit ? `, limit ${req.price}` : ''}`, () => this.sendStop({ m, buy: req.buy, size, trigger, rise: tp !== req.buy, tp, limit, price: req.price ?? 0, reduceOnly, id }));
    }
    const market = req.kind === 'market';
    const best = req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0);
    const no = guard(m, book, req.buy, size, market ? best : (req.price ?? 0), g, reduceOnly);
    if (no) return no;
    if (market) this.atMarket.add(id);
    const ask: Ask = { m, buy: req.buy, size, price: market ? this.within(m, req.buy, marketBound(req, best)) : (req.price ?? 0), tif: market ? 'Ioc' : (req.tif ?? 'Gtc'), reduceOnly, id, market, ...(req.tp ? { tp: req.tp } : {}), ...(req.sl ? { sl: req.sl } : {}) };
    return this.noted(`${side} ${size} ${m.coin} ${market ? 'at market' : `@ ${req.price}`}${req.tp ? `, TP ${req.tp}` : ''}${req.sl ? `, SL ${req.sl}` : ''}`, () => this.sendAll([ask]));
  }

  private refOf(oid: number, coin: string): Ref | null {
    const id = this.orderIds.get(oid);
    const m = this.hub.byCoin.get(coin);
    return id && m ? { m, id, cid: null, order: this.open.get(id) ?? null } : null;
  }

  /** Orders cancelled, each kind of market and a trigger apart: one refused stops none of the others. */
  private async dropAll(refs: Ref[]): Promise<(string | null)[]> {
    const kind = (r: Ref) => (isSpot(r.m.coin) ? 2 : r.order && r.order.trigger !== null ? 1 : 0);
    const out: (string | null)[] = [];
    for (const k of [0, 1, 2]) {
      const some = refs.filter((r) => kind(r) === k);
      if (some.length) out.push(...(await this.drop(some)));
    }
    return out;
  }

  async cancel(orders: { coin: string; oid: number }[]): Promise<string | null> {
    const refs = orders.flatMap((o) => this.refOf(o.oid, o.coin) ?? []);
    if (!refs.length) return null;
    const one = refs[0]!;
    const what = refs.length > 1 ? `Cancel ${refs.length} orders` : `Cancel ${one.m.coin} ${one.order && one.order.trigger !== null ? one.order.kind : 'order'}`;
    return this.noted(what, async () => (await this.dropAll(refs)).find((x) => x !== null) ?? null);
  }

  async move(o: OpenOrder, price: number): Promise<string | null> {
    const ref = this.refOf(o.oid, o.coin);
    if (!ref?.order) return `No such ${o.coin} order`;
    const order = ref.order;
    if (isSpot(o.coin) && order.trigger !== null) return `tradoor does not move a spot stop: move it on ${this.hub.name}`;
    if (order.trigger !== null) return this.noted(`Move ${o.coin} ${order.kind} to ${price}`, () => this.moveTrigger({ ...ref, id: ref.id!, order }, price));
    return this.noted(`Move ${o.coin} ${o.buy ? 'buy' : 'sell'} to ${price}`, () => this.amend(ref, price, order.origSize, order.buy));
  }

  async leverage(coin: string, lev: number, cross: boolean): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    if (!m) return `${coin} is not traded on ${this.hub.name}`;
    const l = Math.min(Math.max(1, Math.round(lev)), m.maxLeverage);
    const no = await this.noted(`${coin} ${cross ? 'cross' : 'isolated'} ${l}×`, () => this.setLeverage(m, l, cross));
    if (no) return no;
    this.setUp.set(m.symbol, { leverage: l, cross });
    const prev = this.state.assetData[coin];
    this.state.assetData[coin] = { leverage: l, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
    this.sizes(true);
    this.changed();
    this.refresh();
    return null;
  }

  async margin(coin: string, usd: number): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    const p = [...this.positions.values()].find((x) => x.coin === coin && !x.cross);
    if (!m || !p) return `No isolated ${coin} position`;
    if (!(usd > 0)) return 'Margin can only be added here';
    const no = await this.noted(`Margin +$${usd.toFixed(2)} ${coin}`, () => this.addMargin(m, p, usd));
    this.refresh();
    return no;
  }

  /** The TP / SL that covers all of a position: set as the whole one's, or a part that has come to be all of it. */
  protected wholeLegs(p: Held): { tp?: Leg; sl?: Leg } {
    const there: { tp?: Leg; sl?: Leg } = {};
    for (const [id, order] of this.open) {
      if (order.coin !== p.coin || order.trigger === null || !order.reduceOnly || order.buy !== p.size < 0 || isPartial(order, p.size)) continue;
      there[/take profit/i.test(order.kind) ? 'tp' : 'sl'] ??= { id, order };
    }
    return there;
  }

  /**
   * The position's TP or SL (or both): for all of it, taking the place of the one there; or, with a `share`, a
   * part of it beside the others.
   */
  async exits(coin: string, tp: number | null, sl: number | null, share = 1): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    const held = [...this.positions.values()].filter((x) => x.coin === coin && x.size !== 0);
    // Held both ways (hedge mode): the side the price is a take profit or a stop for, by the price now.
    const now = held[0] ? held[0].value / Math.abs(held[0].size) : 0;
    const long = tp !== null ? tp > now : (sl ?? 0) < now;
    const p = held.length > 1 ? held.find((x) => x.size > 0 === long) : held[0];
    if (!m || !p) return `No ${coin} position`;
    if (held.length > 1 && (!(now > 0) || (tp !== null && sl !== null && sl < now !== long))) return `${coin} is held long and short: set the take profit and the stop on either side of the price`;
    let no: string | null;
    if (share < 1) {
      const at = tp ?? sl;
      if (at === null) return null;
      const isTp = tp !== null;
      const taken = [...this.open.values()].filter((o) => o.coin === coin && o.trigger !== null && o.reduceOnly && o.buy === p.size < 0 && isPartial(o, p.size) && isTp === /take profit/i.test(o.kind)).reduce((n, o) => n + o.size, 0);
      const size = partialSize(p.size, share, taken, (x) => onStep(m, x));
      if (!(size > 0)) return isTp ? 'Partial take profits already cover the whole position' : 'Partial stops already cover the whole position';
      no = await this.noted(`${coin} ${isTp ? 'TP' : 'SL'} ${Math.round(share * 100)}% at ${at}`, () => this.addExit(m, p, isTp, at, size));
    } else {
      const what = `${coin} ${[...(tp !== null ? [`TP ${tp}`] : []), ...(sl !== null ? [`SL ${sl}`] : [])].join(', ')}`;
      no = await this.noted(what, () => this.setExits(m, p, tp, sl, this.wholeLegs(p)));
    }
    void this.snapshot();
    return no;
  }

  /**
   * One order put in another's place, for an exchange that keeps one of its kind: the old off, the new on. Refused,
   * the old goes back, and it is said; not answered, it may stand, and nothing is put beside it.
   */
  protected async swap(off: () => Promise<string | null>, on: () => Promise<string | null>, back: () => Promise<string | null>): Promise<string | null> {
    const no = await off();
    if (no) return no;
    const not = await on();
    if (!not || unanswered(not)) return not;
    const lost = await back();
    return lost ? `${not}. The one there before went with it and could not be placed again: set it again. ${lost}` : `${not}. The one there before stays`;
  }

  async flatten(coin: string | null, g: Guards, long?: boolean): Promise<string | null> {
    const errors: string[] = [];
    const off = async (of: (o: OpenOrder) => boolean, what: string) => {
      const refs = [...this.open.entries()].flatMap(([id, order]): Ref[] => (of(order) && this.hub.byCoin.has(order.coin) ? [{ m: this.hub.byCoin.get(order.coin)!, id, cid: null, order }] : []));
      if (!refs.length) return;
      await this.noted(what, async () => {
        const no = (await this.dropAll(refs)).filter((x): x is string => x !== null && !GONE.test(x));
        errors.push(...new Set(no));
        return no[0] ?? null;
      });
    };
    if (coin === null && this.hub.spotBySymbol.size && !this.spotKnown) errors.push(SPOT_UNREAD);
    // The kill switch takes the entries off first, spot's with them: one resting while the positions closed could fill
    // and open one again. One coin closed keeps its entries.
    if (coin === null) await off((o) => !o.reduceOnly, 'Cancel every order');
    await pooled([...this.positions.values()].filter((x) => x.size !== 0 && (coin === null || x.coin === coin) && (long === undefined || x.size > 0 === long)), AT_ONCE, async (p) => {
      const no = await this.place({ coin: p.coin, buy: p.size < 0, size: Math.abs(p.size), kind: 'market', reduceOnly: true, guards: { ...g, maxUsd: 0, slippage: Math.max(g.slippage, 0.02) } });
      if (no) errors.push(`${p.coin}: ${no}`);
    });
    // Then the exits, once the closes are through: a long's sells, a short's buys.
    await off((o) => o.reduceOnly && (coin === null || (o.coin === coin && (long === undefined || o.buy !== long))), coin === null ? 'Cancel every TP / SL' : `Cancel ${coin}'s TP / SL`);
    return errors.length ? errors.join('; ') : null;
  }

  async history(): Promise<PastOrder[]> {
    const all = new Map<number, PastOrder>(this.closed.map((o) => [o.oid, o]));
    if (this.ref.mode === 'trade') for (const o of await this.past().catch(() => [])) all.set(o.oid, o);
    return [...all.values()].sort((a, b) => b.statusTime - a.statusTime);
  }

  // ---- an algo's own orders, by tradoor's id ----

  tick(coin: string): number {
    return this.hub.byCoin.get(coin)?.tick ?? 0;
  }

  childId(_coin: string): string {
    return clientId();
  }

  async childPlace(children: Child[], what: string | null): Promise<string | null> {
    const markets = children.map((c) => this.hub.byCoin.get(c.coin));
    if (markets.some((m) => !m)) return `Not traded on ${this.hub.name}`;
    if (children.some((c) => isSpot(c.coin) && c.reduceOnly)) return SPOT_REDUCE;
    if (new Set(children.map((c) => isSpot(c.coin))).size > 1) return 'Spot and perpetual orders go apart';
    const asks = children.map((c, i): Ask => {
      const m = markets[i]!;
      this.kids.add(c.id);
      const market = c.tif === 'Ioc';
      if (market) this.atMarket.add(c.id);
      return { m, buy: c.buy, size: onStep(m, c.size), price: market ? this.within(m, c.buy, c.price) : c.price, tif: c.tif, reduceOnly: c.reduceOnly, id: c.id, market };
    });
    return this.noted(what, () => this.sendAll(asks));
  }

  /** An algo's order there already: by the exchange's id once it has been shown, by tradoor's until then. */
  private kid(c: Child): Ref | null {
    const m = this.hub.byCoin.get(c.coin);
    if (!m) return null;
    const [id, order] = [...this.open].find(([, o]) => o.cloid === c.id) ?? [null, null];
    return { m, id, cid: c.id, order };
  }

  async childMove(c: Child, what: string | null): Promise<string | null> {
    const ref = this.kid(c);
    if (!ref) return `Not traded on ${this.hub.name}`;
    // `c.size` is what is left to fill; an exchange takes the order's whole size, or the price alone.
    return this.noted(what, () => this.amend(ref, c.price, ref.order?.origSize ?? c.size, c.buy));
  }

  async childCancel(children: Child[], what: string | null): Promise<string | null> {
    const refs = children.flatMap((c) => this.kid(c) ?? []);
    if (!refs.length) return null;
    return this.noted(what, async () => (await this.dropAll(refs)).find((x) => x !== null && !GONE.test(x)) ?? null);
  }

  childState(c: Child): { open: boolean; remaining: number; filled: number; avg: number; known: boolean } {
    return childOf(c.id, this.state.orders, this.state.fills, this.closed);
  }
}

/** Keeps an account's key, just checked: `keep` is the worker's, and its bytes are wiped here after. */
export async function keepKey(keep: (ref: Omit<AccountRef, 'id' | 'created'>, secret?: Uint8Array) => Promise<string | null>, venue: Venue, network: Network, label: string, c: Creds, validUntil = 0): Promise<string | null> {
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  try {
    return await keep({ venue, network, owner: c.k, label, mode: 'trade', agent: c.k, validUntil }, bytes);
  } finally {
    bytes.fill(0);
  }
}
