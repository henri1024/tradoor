/**
 * What BingX's two halves share (`bingx.ts`, `bingx-spot.ts`): its addresses,
 * every request it is asked and how often, how one is signed, its refusals in
 * words, and what became of an order moved.
 *
 * BingX counts an account's requests by the second, each kind by itself, and
 * shuts a kind asked too often for five minutes. `Pace` keeps under that, so
 * a cancel never finds its door shut by tradoor's own doing.
 */
import type { Network, Tif } from '../protocol';
import { ownFault, unanswered, type Env } from './common';
import { restOf, type Creds, type Ref } from './cex';
import { askedLess, Pace } from './pace';
import type { Reach } from './reach';
import { hmac256hex } from './rest';

export const HOSTS: Record<Network, { rest: string; streams: string; spotStreams: string; asset: string }> = {
  mainnet: { rest: 'https://open-api.bingx.com', streams: 'wss://open-api-swap.bingx.com/swap-market', spotStreams: 'wss://open-api-ws.bingx.com/market', asset: 'USDT' },
  // Its demo trades made-up dollars, VST, on perpetuals alone, with the same keys as the real one.
  testnet: { rest: 'https://open-api-vst.bingx.com', streams: 'wss://vst-open-api-ws.bingx.com/swap-market', spotStreams: '', asset: 'VST' },
};

/** Its perpetuals ping in a word, its spot in JSON; either answers ours the same way, which times the line. */
export const PING = { ping: { every: 15_000, text: 'Ping', pong: (raw: string) => raw === 'Pong' }, pong: (raw: string) => (raw === 'Ping' ? 'Pong' : undefined) };
export const SPOT_PING = { ping: { every: 15_000, text: '{"ping":"td","time":"td"}', pong: (_: string, m: any) => m?.pong === 'td' }, pong: (_: string, m: any) => (m?.ping ? { pong: m.ping, time: m.time } : undefined) };

/** Every request, and how many of its kind go in a second: a little under what BingX takes. */
const OPS = {
  order: ['POST', '/openApi/swap/v2/trade/order', 8],
  orders: ['POST', '/openApi/swap/v2/trade/batchOrders', 4],
  cancel: ['DELETE', '/openApi/swap/v2/trade/order', 8],
  cancels: ['DELETE', '/openApi/swap/v2/trade/batchOrders', 4],
  move: ['POST', '/openApi/swap/v1/trade/cancelReplace', 4],
  test: ['POST', '/openApi/swap/v2/trade/order/test', 4],
  open: ['GET', '/openApi/swap/v2/trade/openOrders', 4],
  one: ['GET', '/openApi/swap/v2/trade/order', 8],
  past: ['GET', '/openApi/swap/v2/trade/allOrders', 4],
  fills: ['GET', '/openApi/swap/v2/trade/fillHistory', 4],
  balance: ['GET', '/openApi/swap/v3/user/balance', 4],
  positions: ['GET', '/openApi/swap/v2/user/positions', 8],
  income: ['GET', '/openApi/swap/v2/user/income', 4],
  mode: ['GET', '/openApi/swap/v1/positionSide/dual', 1],
  leverage: ['GET', '/openApi/swap/v2/trade/leverage', 4],
  setLeverage: ['POST', '/openApi/swap/v2/trade/leverage', 4],
  marginType: ['GET', '/openApi/swap/v2/trade/marginType', 1],
  setMarginType: ['POST', '/openApi/swap/v2/trade/marginType', 1],
  addMargin: ['POST', '/openApi/swap/v2/trade/positionMargin', 1],
  listen: ['POST', '/openApi/user/auth/userDataStream', 1],
  keep: ['PUT', '/openApi/user/auth/userDataStream', 1],
  allowed: ['GET', '/openApi/v1/account/apiPermissions', 1],
  spotOrder: ['POST', '/openApi/spot/v1/trade/order', 8],
  spotCancel: ['POST', '/openApi/spot/v1/trade/cancel', 4],
  spotMove: ['POST', '/openApi/spot/v1/trade/order/cancelReplace', 1],
  spotOpen: ['GET', '/openApi/spot/v1/trade/openOrders', 8],
  spotOne: ['GET', '/openApi/spot/v1/trade/query', 8],
  spotPast: ['GET', '/openApi/spot/v1/trade/historyOrders', 8],
  spotFills: ['GET', '/openApi/spot/v1/trade/myTrades', 4],
  spotBalance: ['GET', '/openApi/spot/v1/account/balance', 4],
} as const;
export type Op = keyof typeof OPS;

const FAULT = ownFault('BingX');
const POOR = 'Not enough free in your BingX futures account';
const SMALL = 'Too small for BingX: make the order larger';
const LARGE = 'Larger than BingX allows at this leverage: lower the leverage or the size';
const NONE = 'There is no position left for this order to reduce';
const PAUSED = 'BingX has trading in this market stopped now';
const PAST = 'The price is already past this trigger: it would fire at once';
export const GONE = 'BingX has no such order open: it filled, or was cancelled';
/** A TP or SL for the whole position is there, and BingX keeps the one. */
export const TAKEN = 'BingX keeps one TP and one SL for a whole position: cancel the one there first';
export const MODE = 'The account is in the other position mode, one-way or hedge';
const CROSSED = 'Post only, and it would have crossed the book';

/** BingX's refusals in words, by its code. */
export const WORDS: Record<string, string> = {
  '100001': 'Wrong secret for this API key',
  '100004': 'This API key may not do this: on BingX, turn on Perpetual Futures Trading for it (Spot Trading too, for spot)',
  '100412': 'Wrong secret for this API key',
  '100413': 'BingX does not know this API key',
  '100419': 'BingX refused this API key: it is bound to other IP addresses',
  '100421': "This device's clock is off: set it to update by itself, then try again",
  '100202': 'Not enough free in your BingX spot wallet: it is apart from the futures one',
  '100404': GONE,
  '100440': 'Further from the price than BingX allows',
  '100441': 'BingX wants this account verified first (KYC)',
  '100490': PAUSED,
  '101202': SMALL,
  '101204': POOR,
  '101205': NONE,
  '101206': POOR,
  '101209': LARGE,
  '101210': 'BingX does not serve this account for this market',
  '101211': 'Further from the price than BingX allows',
  '101212': POOR,
  '101215': CROSSED,
  '101222': LARGE,
  '101243': 'Too many orders open on this account',
  '101253': POOR,
  '101280': PAUSED,
  '101290': 'Reduce only, and there is nothing for it to reduce',
  '101413': PAUSED,
  '101414': 'BingX does not take this leverage here; and its stocks, metals and currencies trade over the API in hedge mode alone',
  '101415': PAUSED,
  '101419': 'Too many orders and stops open on this account',
  '101425': GONE,
  '101429': LARGE,
  '101481': 'BingX has an order under this id already',
  '101483': 'BingX wants this account verified first (KYC)',
  '101484': 'BingX does not serve this account for this market',
  '101485': SMALL,
  '101487': 'BingX has an agreement for you to accept first: open the market on BingX',
  '102202': 'BingX stopped it for its slippage',
  '104103': 'BingX changes this only with no position and no order open: close and cancel them first',
  '109201': 'BingX has an order under this id already',
  '109403': 'BingX has restricted this account for now: see your messages on BingX',
  '109415': PAUSED,
  '109420': NONE,
  '109421': GONE,
  '109425': 'BingX has no such market',
  '110206': 'Too many orders and stops open on this account',
  '110280': PAUSED,
  '110287': LARGE,
  '110406': TAKEN,
  '110407': TAKEN,
  '110411': PAST,
  '110412': PAST,
  '110413': PAST,
  '110414': PAST,
  '110422': SMALL,
  '110424': POOR,
  '112605': 'BingX does not serve this account for this market',
  // Its own faults: the order may stand all the same.
  '100500': FAULT,
  '101500': FAULT,
  '101505': FAULT,
  '104500': FAULT,
  '106500': FAULT,
  '109500': FAULT,
  '109501': FAULT,
  '109702': FAULT,
  '110200': FAULT,
  '110500': FAULT,
  '118500': FAULT,
};
/** The key itself refused: asking again changes nothing. */
export const KEY_REFUSED = /refused this API key|does not know this API key|Wrong secret|may not do this/;
const BUSY = new Set(['100410', '109429']);

/** What a refusal says in words alone, where BingX gives no code of its own for it. */
function said(msg: string): string | null {
  if (/position ?side/i.test(msg) && /mode/i.test(msg)) return MODE;
  if (/post ?only/i.test(msg)) return CROSSED;
  if (/(order).*(not exist|not found)|no such order/i.test(msg)) return GONE;
  return null;
}

/** Its code goes by one name or another, by the request. */
export function refusal(e: any): string {
  const code = String(e?.code ?? e?.errorCode ?? '');
  const msg = String(e?.msg ?? e?.errorMsg ?? e?.errorMessage ?? '');
  if (BUSY.has(code)) return askedLess('BingX', freeAt(code, msg));
  return WORDS[code] ?? said(msg) ?? (msg ? `${msg}${code ? ` (${code})` : ''}` : `BingX refused it (${code || 'no reason given'})`);
}

/** When BingX takes a kind of request again: it says so to the millisecond, or it is five minutes for one asked too often. */
const freeAt = (code: string, msg: string): number => {
  const at = Number(/\d{13}/.exec(msg)?.[0]);
  return at > Date.now() ? at : Date.now() + (code === '100410' ? 300_000 : 60_000);
};

export type Params = Record<string, string | number | undefined>;

/** A request's parameters, sorted and signed as they read; each value is encoded only after, on its way. */
export async function signedQuery(c: Creds, params: Params, at: number): Promise<string> {
  const given: Params = { ...params, timestamp: at };
  const all = Object.entries(given).flatMap(([k, v]): [string, string | number][] => (v === undefined || v === '' ? [] : [[k, v]])).sort(([a], [b]) => (a < b ? -1 : 1));
  const sign = await hmac256hex(c.s, all.map(([k, v]) => `${k}=${v}`).join('&'));
  return `${all.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}&signature=${sign}`;
}

/** An order as JSON, for a request that carries several or a TP / SL with one: its numbers bare, digit for digit as written. */
export const json = (o: Params | Params[]): string => JSON.stringify(o).replace(/"(quantity|price|stopPrice)":"([\d.]+)"/g, '"$1":$2');

export interface Answer {
  error: string | null;
  result: any;
}

/** An account's requests to BingX, through tradoor's server, each kind at its own pace. */
export class Api {
  readonly pace = new Pace('BingX');

  constructor(
    private reach: Reach,
    private env: Env,
    private creds: (quiet: boolean) => Promise<Creds>,
  ) {}

  async ask(op: Op, params: Params = {}, quiet = OPS[op][0] === 'GET'): Promise<Answer> {
    const [method, path, most] = OPS[op];
    const held = await this.pace.turn(op, most);
    if (held) return { error: held, result: null };
    const c = await this.creds(quiet);
    const r = await this.reach.signed(this.env, HOSTS[this.reach.demo ? 'testnet' : 'mainnet'].rest, { method, path, query: await signedQuery(c, params, this.reach.now()), headers: { 'X-BX-APIKEY': c.k } });
    // A listen key kept is answered with nothing at all.
    if (r.refused) return op === 'keep' && (r.status === 200 || r.status === 204) ? { error: null, result: {} } : { error: r.refused, result: null };
    const code = String(r.json.code ?? 0);
    if (BUSY.has(code)) this.pace.close(op, freeAt(code, String(r.json.msg ?? '')));
    // Refused as a whole, a move still says in `data` how far it came.
    return { error: code === '0' ? null : refusal(r.json), result: r.json.data ?? r.json };
  }
}

export const TIF_IN: Record<Tif, string> = { Gtc: 'GTC', Alo: 'PostOnly', Ioc: 'IOC' };
const OVER: Record<string, string> = { FILLED: 'filled', CANCELED: 'canceled', CANCELLED: 'canceled', EXPIRED: 'expired', FAILED: 'rejected', REJECTED: 'rejected' };
export const statusOf = (s: string): string => OVER[s] ?? s.toLowerCase();
export const isOpen = (s: string): boolean => /^(NEW|PENDING|PARTIALLY_?FILLED)$/.test(s);
/** A flag, which BingX sends as itself or as a word. */
export const yes = (v: unknown): boolean => v === true || v === 'true';
/** An order's id, under either name. */
export const idIn = (o: any): string => {
  const id = String(o?.orderID || o?.orderId || '');
  return id === '0' ? '' : id;
};
export const cidIn = (o: any): string => String(o?.clientOrderId || o?.clientOrderID || o?.clientOid || '');

/** What became of an order put in another's place: the old one off, the new one on, and why where one was not. */
export interface Moved {
  off: boolean;
  on: boolean;
  why: string | null;
  /** The new order's id. */
  id: string;
  /** What the old one had filled. */
  had: number;
}

/** A move's answer, in either of the two shapes BingX's own pages show it in. */
export function movedOf(r: Answer): Moved {
  const d = r.result ?? {};
  const good = (v: any) => /^(true|success)$/i.test(String(v?.result ?? v ?? ''));
  const next = d.newOrderResponse ?? d.orderOpenResponse;
  const old = d.cancelResponse ?? d.orderCancelResponse;
  const [offs, ons] = [d.cancelResult, d.replaceResult ?? d.newOrderResult ?? d.openResult];
  const id = idIn(next) || String(d.newOrderId || '');
  const off = good(offs);
  const on = off && (good(ons) || (ons === undefined && !!id));
  const words = (v: any, msg: unknown): string | null => {
    const text = String(msg || v?.msg || '');
    return text || v?.code ? refusal({ code: v?.code, msg: text }) : null;
  };
  // Neither half said: an answer that says nothing of the order leaves it open where it is.
  const why = on ? null : off ? (words(ons, d.replaceMsg || next?.msg) ?? r.error) : offs === undefined ? (r.error ?? FAULT) : (words(offs, d.cancelMsg || old?.msg) ?? r.error);
  return { off, on, why: on ? null : (why ?? 'BingX did not say why'), id, had: 0 };
}

/** An order moved in two steps: off, and on again for what its cancel says was left. */
export async function offOn(r: Ref, price: number, off: () => Promise<Answer>, on: (rest: number) => Promise<Answer>): Promise<Moved> {
  const c = await off();
  const had = Number((c.result?.order ?? c.result)?.executedQty) || 0;
  if (c.error) return { off: false, on: false, why: c.error, id: '', had };
  const rest = restOf(r.m, r.order!, had, price);
  if (!rest) return { off: true, on: false, why: 'What is left of it is too small for BingX to place again', id: '', had };
  const n = await on(rest);
  return { off: true, on: !n.error, why: n.error, id: n.error ? '' : idIn(n.result?.order ?? n.result), had };
}

/** What to tell of a move that did not go through. */
export const unmoved = (m: Moved): string => (m.off && !unanswered(m.why!) ? `${m.why}. The order was cancelled to move it, and is not at its old price any more` : m.why!);

/**
 * BingX opens an account's stream to a key that is no longer good, and says
 * nothing on it. An order it took and has not told of in three seconds shows
 * that: the stream is then opened again, and the account read whole.
 */
export class Word {
  private heard = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** How long it may take, in ms. */
  within = 3_000;

  constructor(
    private live: () => boolean,
    private none: () => void,
  ) {}

  /** The stream said something of an order. */
  came = () => void (this.heard = Date.now());

  /** One of these, asked at `since`, was taken: the stream is to say so. */
  due(since: number, answers: (string | null)[]): void {
    if (this.timer !== undefined || !answers.includes(null)) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.live() && this.heard < since) this.none();
    }, this.within);
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
