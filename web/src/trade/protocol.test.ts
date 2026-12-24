// Which exchanges an account may be added on, by who asks, and which of them trade spot beside the perpetuals.
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { ADDABLE, addable, OPEN_VENUES, spotOn, TRIED_VENUES, VENUE_INFO } from './protocol.ts';

Deno.test('an exchange being tried out is offered to tradoor’s own admin alone', () => {
  const [member, selfRun, admin] = [addable(false, false), addable(true, false), addable(true, true)];
  assertEquals(member, ['bitget']);
  assertEquals(selfRun, ['hyperliquid', 'lighter', 'bitget', 'gate']);
  assertEquals(admin, ADDABLE);
  assert(TRIED_VENUES.every((v) => admin.includes(v) && !member.includes(v) && !selfRun.includes(v) && !OPEN_VENUES.includes(v)));
});

Deno.test('spot is there where the account trades it: not on an exchange of perpetuals alone, nor on a demo without it', () => {
  const on = (network: 'mainnet' | 'testnet') => ADDABLE.filter((venue) => spotOn({ venue, network }));
  assertEquals(on('mainnet'), ['bitget', 'gate', 'binance', 'bybit', 'okx', 'bingx']);
  assert(!on('testnet').includes('bingx'));
});

Deno.test('an account made with an API key is a live one: no exchange offers its demo', () => {
  assert(ADDABLE.filter((v) => VENUE_INFO[v].connect === 'apiKey').every((v) => VENUE_INFO[v].networks.join() === 'mainnet'));
});
