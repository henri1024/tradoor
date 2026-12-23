import { assert, assertEquals } from 'jsr:@std/assert';
import { askHolder, mayHold, untilAnswered, waitOf, type Holder } from './holder.ts';

const AUTH = { 'x-tradoor-session': 'cookie' };
const good = () => new Response(JSON.stringify({ holder: 'a'.repeat(32), key: btoa('\x07'.repeat(32)) }));
const from = (r: () => Response | Promise<Response>) => (async () => r()) as unknown as typeof fetch;
const who = (): Holder => ({ holder: 'a'.repeat(32), key: new Uint8Array(32).fill(7) });

Deno.test('the server names the holder and hands its key; signed out, no one is asked', async () => {
  const h = await askHolder('http://x/', AUTH, from(good));
  assertEquals([h?.holder, h?.key.length, h?.key[0]], ['a'.repeat(32), 32, 7]);
  assertEquals(await askHolder('http://x/', { 'x-tradoor-owner': 'b' }, from(() => { throw new Error('asked'); })), null);
});

Deno.test('a refusal is an answer; an outage, a limit or a page in its place is not', async () => {
  for (const s of [401, 403]) assertEquals(await askHolder('http://x/', AUTH, from(() => new Response('', { status: s }))), null);
  for (const s of [429, 500, 502, 522]) assertEquals(await askHolder('http://x/', AUTH, from(() => new Response('', { status: s }))), undefined);
  assertEquals(await askHolder('http://x/', AUTH, from(() => Promise.reject(new TypeError('offline')))), undefined);
  assertEquals(await askHolder('http://x/', AUTH, from(() => new Response('<html>'))), undefined);
});

Deno.test('a long outage: asked until answered, the page told once', async () => {
  let asked = 0, told = 0;
  const waits: number[] = [];
  const got = await untilAnswered(async () => (++asked < 41 ? undefined : who()), () => false, () => void told++, async (ms) => void waits.push(ms));
  assertEquals([got?.who?.holder, asked, told], ['a'.repeat(32), 41, 1]);
  assert(waits.every((w) => w <= 18_000));
});

Deno.test('another ask taking over ends this one, its key wiped', async () => {
  const late = who();
  assertEquals(await untilAnswered(async () => late, () => true, () => {}, async () => {}), null);
  assert(late.key.every((b) => b === 0));
});

Deno.test('the waits grow to fifteen seconds', () => {
  assertEquals([0, 1, 2, 3, 4, 30].map((n) => waitOf(n, 0.5)), [1000, 2000, 4000, 8000, 15000, 15000]);
});

Deno.test('only a guest who never had an account goes without the order worker', () => {
  assertEquals(mayHold(false, null), false, 'a first visit');
  assertEquals(mayHold(false, 0), false, 'the last account taken off, then signed out');
  assertEquals(mayHold(false, 'x'), false);
  assertEquals(mayHold(true, null), true, 'signed in: accounts may be here, counted or not');
  assertEquals(mayHold(true, 0), true);
  assertEquals(mayHold(false, 2), true, 'signed out since: looked for once more, which sets the count right');
});
