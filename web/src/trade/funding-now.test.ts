/** Each exchange's funding, read from the answers it gives: the rate as it writes it, and its own next settlement. */
import { assertEquals } from 'jsr:@std/assert';
import { countdown, fundingNow, nextFunding } from './funding-now.ts';
import type { Venue } from './protocol.ts';

const AT = 1_798_041_600_000;
const ANSWERS: [Venue, RegExp, unknown][] = [
  ['binance', /premiumIndex\?symbol=BTCUSDT$/, { lastFundingRate: '0.00010000', nextFundingTime: AT }],
  ['bybit', /tickers\?category=linear&symbol=BTCUSDT$/, { result: { list: [{ fundingRate: '0.0001', nextFundingTime: String(AT) }] } }],
  ['okx', /funding-rate\?instId=BTC-USDT-SWAP$/, { data: [{ fundingRate: '0.0001', fundingTime: String(AT), nextFundingTime: String(AT + 28_800_000) }] }],
  ['gate', /contracts\/BTC_USDT$/, { funding_rate: '0.0001', funding_next_apply: AT / 1000 }],
];

Deno.test('the rate is the whole of what the next settlement pays, and the time is the exchange’s own', async () => {
  const real = globalThis.fetch;
  try {
    for (const [venue, url, answer] of ANSWERS) {
      globalThis.fetch = (async (u: string) => new Response(JSON.stringify(url.test(u) ? answer : {}))) as typeof fetch;
      assertEquals(await fundingNow(venue, 'mainnet', 'BTC'), { rate: 0.0001, next: AT }, venue);
      // A coin it gives no rate for.
      assertEquals(await fundingNow(venue, 'mainnet', 'NOPE'), null, venue);
    }
  } finally {
    globalThis.fetch = real;
  }
});

Deno.test('a coin funded every so many hours settles on those of the UTC day', () => {
  const at = Date.UTC(2026, 11, 23, 15, 10, 8);
  assertEquals(new Date(nextFunding(at)).toISOString(), '2026-12-23T16:00:00.000Z');
  assertEquals(new Date(nextFunding(at, 8)).toISOString(), '2026-12-23T16:00:00.000Z');
  assertEquals(new Date(nextFunding(at + 3_600_000, 8)).toISOString(), '2026-12-24T00:00:00.000Z');
  assertEquals(new Date(nextFunding(at + 3_600_000, 4)).toISOString(), '2026-12-23T20:00:00.000Z');
  assertEquals(countdown(nextFunding(at, 8) - at), '00:49:52');
});
