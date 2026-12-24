/**
 * Bitunix's requests (`bitunix.ts`): its addresses, each request and how
 * often it goes, how one is signed, and its refusals in words.
 *
 * An answer of "Success" says that a request was taken, not what became of
 * the order: that comes on the account's stream.
 */
import { ownFault, type Env } from './common';
import type { Creds } from './cex';
import { Pace } from './pace';
import type { Reach } from './reach';
import { sha256hex } from './rest';

export const HOSTS = { rest: 'https://fapi.bitunix.com', streams: 'wss://fapi.bitunix.com/public/', account: 'wss://fapi.bitunix.com/private/' };
const F = '/api/v1/futures';

/** Every request, and how many of its kind go in a second: a little under what Bitunix takes. */
const OPS = {
  account: ['GET', `${F}/account`, 8],
  setUp: ['GET', `${F}/account/trading_settings`, 16],
  leverage: ['POST', `${F}/account/change_leverage`, 8],
  marginMode: ['POST', `${F}/account/change_margin_mode`, 8],
  addMargin: ['POST', `${F}/account/adjust_position_margin`, 4],
  positions: ['GET', `${F}/position/get_pending_positions`, 8],
  pastPositions: ['GET', `${F}/position/get_history_positions`, 8],
  order: ['POST', `${F}/trade/place_order`, 18],
  move: ['POST', `${F}/trade/modify_order`, 18],
  cancel: ['POST', `${F}/trade/cancel_orders`, 8],
  open: ['GET', `${F}/trade/get_pending_orders`, 8],
  detail: ['GET', `${F}/trade/get_order_detail`, 8],
  past: ['GET', `${F}/trade/get_history_orders`, 8],
  fills: ['GET', `${F}/trade/get_history_trades`, 8],
  exits: ['GET', `${F}/tpsl/get_pending_orders`, 8],
  exit: ['POST', `${F}/tpsl/place_order`, 18],
  moveExit: ['POST', `${F}/tpsl/modify_order`, 18],
  whole: ['POST', `${F}/tpsl/position/place_order`, 18],
  moveWhole: ['POST', `${F}/tpsl/position/modify_order`, 18],
  dropExit: ['POST', `${F}/tpsl/cancel_order`, 8],
} as const;
export type Op = keyof typeof OPS;

const FAULT = ownFault('Bitunix');
const POOR = 'Not enough free in your Bitunix futures account';
const LARGE = 'Larger than Bitunix allows at this leverage: lower the leverage or the size';
const SMALL = 'Too small for Bitunix: make the order larger';
const PAST = 'The price is already past this trigger: it would fire at once';
const BAND = 'Further from the price than Bitunix allows';
const CLOSED = 'Bitunix does not let this account trade this market';
const LIQUID = 'At this price and leverage the position would be liquidated at once: lower the leverage';
const BUSY = 'Bitunix is still at work on another of your orders: try again in a moment';
export const GONE = 'Bitunix has no such order open: it filled, or was cancelled';

/** Bitunix's refusals in words, by its code. */
export const WORDS: Record<string, string> = {
  '1': FAULT,
  '2': 'Bitunix could not read the request',
  '403': 'This API key may not do this: on Bitunix, turn on futures trading for it',
  '10001': FAULT,
  '10003': 'Bitunix does not know this API key',
  '10004': 'Bitunix refused this API key: it is bound to other IP addresses',
  '10005': 'Bitunix asks for fewer requests: wait a moment and try again',
  '10006': 'Bitunix asks for fewer requests: wait a moment and try again',
  '10007': 'Wrong secret for this API key',
  '10009': BUSY,
  '10011': "This device's clock is off: set it to update by itself, then try again",
  '10013': GONE,
  '20001': 'Bitunix has no such market',
  '20002': LARGE,
  '20003': POOR,
  '20005': 'Bitunix does not take this leverage for this market',
  '20006': 'Bitunix changes this only with no order open in the market: cancel them first',
  '20007': GONE,
  '20008': POOR,
  '20009': 'Bitunix changes this only with no position open: close it first',
  '20011': 'Bitunix does not let this account trade',
  '20012': CLOSED,
  '20015': CLOSED,
  '30001': LIQUID,
  '30002': LIQUID,
  '30003': LIQUID,
  '30004': 'There is no position left for this order to reduce',
  '30005': PAST,
  '30011': GONE,
  '30013': LARGE,
  '30014': BAND,
  '30015': BAND,
  '30016': SMALL,
  '30017': SMALL,
  '30018': 'Reduce only, and there is no position for it to reduce',
  '30019': 'Reduce only, and it is on the same side as the position',
  '30024': 'This stop is past the liquidation price: the position would be liquidated first',
  '30025': 'This stop is past the liquidation price: the position would be liquidated first',
  '30038': 'More than the position is: make it smaller',
  '30039': LARGE,
  '30040': 'Bitunix does not let this account trade futures: ask its support',
  '30042': 'Bitunix has an order under this id already',
  ...Object.fromEntries([...Array(4).keys()].map((i) => [String(30020 + i), PAST])),
  ...Object.fromEntries([...Array(8).keys()].map((i) => [String(30026 + i), PAST])),
  '30034': PAST,
};
/** The key itself refused: asking again changes nothing. */
export const KEY_REFUSED = /refused this API key|does not know this API key|Wrong secret|may not do this/;
/** Not taken, for the moment alone: asked again it goes through, once this long has passed. */
const AGAIN: Record<string, { ms: number; most: number }> = { '10009': { ms: 150, most: 5 }, '10005': { ms: 1_100, most: 1 }, '10006': { ms: 1_100, most: 1 } };

export function refusal(e: any): string {
  const code = String(e?.code ?? e?.errorCode ?? '');
  const msg = String(e?.msg ?? e?.errorMsg ?? '');
  if (/post.?only/i.test(msg)) return 'Post only, and it would have crossed the book';
  return WORDS[code] ?? (msg ? `${msg}${code ? ` (${code})` : ''}` : `Bitunix refused it (${code || 'no reason given'})`);
}

/** Its stream's word on a login: it has no code there. */
export function loginRefusal(m: any): string {
  const msg = String(m?.data?.msg ?? m?.msg ?? '');
  const code = m?.data?.code ?? m?.code;
  return /token invalid/i.test(msg) ? WORDS['10003']! : /\bip\b/i.test(msg) ? WORDS['10004']! : /sign/i.test(msg) ? WORDS['10007']! : /time/i.test(msg) ? WORDS['10011']! : refusal({ code, msg });
}

export type Params = Record<string, string | number | boolean | object[] | undefined>;

/** Any text, new each time: Bitunix takes it once. */
const once = (): string => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The headers of one request. Signed over the query's names and values run together, sorted, and the body as it is sent. */
export async function signedHeaders(c: Creds, query: string, body: string, at: number, nonce = once()): Promise<Record<string, string>> {
  const timestamp = String(at);
  return { 'api-key': c.k, nonce, timestamp, sign: await sha256hex((await sha256hex(`${nonce}${timestamp}${c.k}${query}${body}`)) + c.s) };
}

/** The login of an account's stream, whose clock is in seconds. */
export async function login(c: Creds, at: number, nonce = once()): Promise<unknown> {
  const timestamp = Math.floor(at / 1000);
  return { op: 'login', args: [{ apiKey: c.k, timestamp, nonce, sign: await sha256hex((await sha256hex(`${nonce}${timestamp}${c.k}`)) + c.s) }] };
}

export interface Answer {
  error: string | null;
  result: any;
}

/** An account's requests to Bitunix, through tradoor's server, each kind at its own pace. */
export class Api {
  readonly pace = new Pace('Bitunix');

  constructor(
    private reach: Reach,
    private env: Env,
    private creds: (quiet: boolean) => Promise<Creds>,
  ) {}

  async ask(op: Op, params: Params = {}, quiet = OPS[op][0] === 'GET'): Promise<Answer> {
    const [method, path, most] = OPS[op];
    const given = Object.entries(params).filter(([, v]) => v !== undefined && v !== '').sort(([a], [b]) => (a < b ? -1 : 1));
    const [query, signed, body] = method === 'GET' ? [given.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&'), given.map(([k, v]) => `${k}${v}`).join(''), ''] : ['', '', JSON.stringify(Object.fromEntries(given))];
    for (let tried = 0; ; tried++) {
      const held = await this.pace.turn(op, most);
      if (held) return { error: held, result: null };
      const c = await this.creds(quiet);
      const r = await this.reach.signed(this.env, HOSTS.rest, { method, path, query, body, headers: await signedHeaders(c, signed, body, this.reach.now()) });
      if (r.refused) return { error: r.refused, result: null };
      const code = String(r.json.code ?? 0);
      const again = AGAIN[code];
      if (again && tried < again.most) {
        await new Promise((done) => setTimeout(done, again.ms * (tried + 1)));
        continue;
      }
      return { error: code === '0' ? null : refusal(r.json), result: r.json.data ?? null };
    }
  }
}
