/**
 * What Binance's two halves share (`binance.ts`, `binance-spot.ts`): its
 * addresses, how a request is signed, its refusals in words, and the names it
 * gives an order's state.
 */
import type { Network, Tif } from '../protocol';
import { ownFault } from './common';
import type { Creds } from './cex';
import { ed25519b64, hmac256hex } from './rest';

export const HOSTS: Record<Network, { rest: string; orders: string; streams: string; spot: string; spotOrders: string; spotStreams: string }> = {
  mainnet: { rest: 'https://fapi.binance.com', orders: 'wss://ws-fapi.binance.com/ws-fapi/v1', streams: 'wss://fstream.binance.com', spot: 'https://api.binance.com', spotOrders: 'wss://ws-api.binance.com/ws-api/v3', spotStreams: 'wss://stream.binance.com:9443/ws' },
  testnet: { rest: 'https://demo-fapi.binance.com', orders: 'wss://testnet.binancefuture.com/ws-fapi/v1', streams: 'wss://demo-fstream.binance.com', spot: 'https://demo-api.binance.com', spotOrders: 'wss://demo-ws-api.binance.com/ws-api/v3', spotStreams: 'wss://demo-stream.binance.com/ws' },
};

export type Params = Record<string, string | number | undefined>;

/** Binance's refusals in words; `s` ahead of a code is spot's own meaning of it. */
export const WORDS: Record<string, string> = {
  '-1000': ownFault('Binance'),
  '-1003': 'Binance asks for fewer requests: wait a minute',
  '-1006': ownFault('Binance'),
  '-1007': ownFault('Binance'),
  '-1008': 'Binance is overloaded now: try again in a moment',
  '-1015': 'Too many orders at once for Binance: wait a few seconds',
  '-1021': "This device's clock is off: set it to update by itself, then try again",
  '-1022': 'Wrong secret for this API key',
  '-2011': 'Binance has no such order open: it filled, or was cancelled',
  '-2013': 'Binance has no such order',
  '-2014': 'Binance does not know this API key',
  '-2015': 'Binance refused this API key: it is not right, may not trade here, or is bound to another IP address',
  '-2018': 'Not enough free in your Binance futures account',
  '-2019': 'Not enough free in your Binance futures account',
  '-2021': 'The price is already past this trigger: it would fire at once',
  '-2022': 'Reduce only, and there is nothing for it to reduce',
  '-2025': 'Too many open orders on this account',
  '-2027': 'Larger than Binance allows at this leverage: lower the leverage or the size',
  '-2028': 'Not enough margin for this leverage',
  '-4028': 'Binance does not allow this leverage here',
  '-4045': 'Too many stops and TP / SL open on this account',
  '-4047': "The margin mode cannot change while the coin has open orders: cancel them first",
  '-4048': 'The margin mode cannot change while the coin has a position',
  '-4061': 'The account is in the other position mode, one-way or hedge',
  '-4130': 'Binance keeps one TP and one SL for a whole position: cancel the one there first',
  '-4168': 'Isolated margin is not for an account in multi-assets mode: change that on Binance first',
  '-4509': 'There is no position on that side for it to guard',
  '-5021': 'The book had too little to fill it at this price',
  '-5022': 'Post only, and it would have crossed the book',
  's-2010': 'Binance refused the order',
  's-2015': 'Binance refused this API key for spot: turn Spot trading on for it, and check the IP addresses it is bound to',
};

export const refusal = (e: any, spot = false): string => {
  const code = String(e?.code ?? '');
  const own = (spot && WORDS[`s${code}`]) || WORDS[code];
  // -2010 covers everything the matching engine refuses: Binance's own words say which.
  if (code === '-2010') return /insufficient balance/i.test(e.msg) ? 'Not enough free in your Binance spot wallet: it is apart from the futures one' : /immediately match/i.test(e.msg) ? WORDS['-5022']! : (e.msg ?? own);
  // A key that is not even in the shape of one.
  if (code === '-1100' && /apiKey/.test(e.msg)) return WORDS['-2014']!;
  return own ?? (e?.msg ? `${e.msg} (${code})` : `Binance refused it (${code || 'no reason given'})`);
};
/** The key itself refused: asking again changes nothing. */
export const KEY_REFUSED = /refused this API key|does not know this API key|Wrong secret/;

const given = (p: Params) => Object.entries(p).filter((e): e is [string, string | number] => e[1] !== undefined && e[1] !== '');
/** HMAC with the key's secret, or Ed25519 where the key is a pair its owner made. */
const sign = (c: Creds, text: string): Promise<string> => (c.s.includes('PRIVATE KEY') ? ed25519b64 : hmac256hex)(c.s, text);

/** A socket request's parameters, signed: sorted, as Binance puts them together itself. */
export async function signedParams(c: Creds, params: Params, at: number): Promise<Record<string, string | number>> {
  const all = given({ ...params, apiKey: c.k, timestamp: at }).sort(([a], [b]) => (a < b ? -1 : 1));
  return { ...Object.fromEntries(all), signature: await sign(c, all.map(([k, v]) => `${k}=${v}`).join('&')) };
}

/** A REST request's query, signed as it is sent. */
export async function signedQuery(c: Creds, params: Params, at: number): Promise<string> {
  const q = given({ ...params, timestamp: at }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  return `${q}&signature=${encodeURIComponent(await sign(c, q))}`;
}

/** The WebSocket APIs' own ping, answered with nothing. */
export const PING = { every: 15_000, text: '{"id":"ping","method":"ping"}', pong: (_: string, m: any) => m?.id === 'ping' };

export const TIF_IN: Record<Tif, string> = { Gtc: 'GTC', Alo: 'GTX', Ioc: 'IOC' };
export const TIF_OUT: Record<string, string> = { GTC: 'Gtc', GTX: 'Alo', IOC: 'Ioc', FOK: 'Ioc', GTD: 'Gtd' };
const STATUS: Record<string, string> = { FILLED: 'filled', CANCELED: 'canceled', EXPIRED: 'expired', EXPIRED_IN_MATCH: 'expired', REJECTED: 'rejected' };
export const statusOf = (s: string): string => STATUS[s] ?? s.toLowerCase();
export const isOpen = (s: string): boolean => s === 'NEW' || s === 'PARTIALLY_FILLED';
