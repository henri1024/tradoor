// With a code of tradoor's set for an exchange, every order that goes out there carries it: futures and spot each their own.
import { assert, assertEquals } from 'jsr:@std/assert';
import { PARTNER } from '../partner.ts';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { rig, type Rig } from './cex.harness.ts';

const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const spot = { coin: 'BTC/USDT' };
const resting = (r: Rig, o: { spot?: boolean }) => r.order({ id: '1', cid: 'tdmine0001', buy: true, price: 44_000, size: 0.01, state: 'open', tif: 'Gtc', ...o });
const moved = async (r: Rig, o: { spot?: boolean }) => {
  r.own(1, 5000);
  resting(r, o);
  await new Promise((done) => setTimeout(done, 5));
  return r.c.move(r.state().orders[0]!, 44_100);
};
/** Each way an order is made, on futures and on spot. */
const PERP: ((r: Rig) => Promise<unknown>)[] = [
  (r) => r.c.place(req({})),
  (r) => r.c.place(req({ kind: 'market', price: undefined })),
  (r) => r.c.place(req({ kind: 'stop', trigger: 46_000, price: undefined })),
  (r) => (r.position(0.02), r.c.exits('BTC', 46_500, null)),
  (r) => (r.position(0.02), r.c.exits('BTC', 46_500, null, 0.5)),
  (r) => (r.position(0.02), r.c.flatten('BTC', DEFAULT_GUARDS)),
  (r) => r.c.childPlace([0, 1].map(() => ({ id: r.c.childId('BTC'), coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc', reduceOnly: false })), null),
];
const SPOT: ((r: Rig) => Promise<unknown>)[] = [
  (r) => (r.own(1, 5000), r.c.place(req(spot))),
  (r) => (r.own(1, 5000), r.c.childPlace([{ id: r.c.childId('BTC/USDT'), coin: 'BTC/USDT', buy: true, size: 0.01, price: 44_000, tif: 'Gtc', reduceOnly: false }], null)),
];

const test = (name: string, codes: Record<string, string>, run: () => Promise<void>) =>
  Deno.test({
    name,
    fn: async () => {
      const was = { ...PARTNER };
      Object.assign(PARTNER, codes);
      try {
        await run();
      } finally {
        Object.assign(PARTNER, was);
      }
    },
    sanitizeOps: false,
    sanitizeResources: false,
  });

test('Binance: in the order’s own id, 36 characters at most', { binance: 'FUTCODE12', binanceSpot: 'SPTCODE12' }, async () => {
  for (const [ways, code] of [[PERP, 'x-FUTCODE12'], [[...SPOT, (r: Rig) => moved(r, { spot: true })], 'x-SPTCODE12']] as const)
    for (const [i, way] of ways.entries()) {
      const r = rig('binance');
      await way(r);
      const ids = r.asked().flatMap((s) => s.rows.map((o) => o.newClientOrderId ?? o.clientAlgoId ?? ''));
      assert(ids.length > 0 && ids.every((id) => id.startsWith(code) && id.length <= 36), `${code} ${i}: ${ids}`);
    }
});

test('OKX: the order’s tag', { okx: 'CODE12' }, async () => {
  for (const [i, way] of [...PERP, ...SPOT].entries()) {
    const r = rig('okx');
    await way(r);
    const tags = r.asked().flatMap((s) => s.rows.map((o) => o.tag));
    assert(tags.length > 0 && tags.every((t) => t === 'CODE12'), `${i}: ${tags}`);
  }
});

test('Bybit: a header on what goes over REST', { bybit: 'CODE12' }, async () => {
  const r = rig('bybit');
  const heads: unknown[] = [];
  const { signed } = r.hub.reach;
  r.hub.reach.signed = (env: unknown, host: string, q: any) => (q.method === 'POST' && heads.push(q.headers['X-Referer']), signed(env, host, q));
  r.position(0.02);
  await r.c.exits('BTC', 46_500, null);
  assertEquals(heads, ['CODE12']);
});
