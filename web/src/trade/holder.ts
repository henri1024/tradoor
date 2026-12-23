/**
 * Asking tradoor's server whose trading keys this browser may open: the
 * account's name for them (`holder`) and its key, the layer they are sealed
 * with. A server that does not answer is not an answer: it is asked again
 * until it does, so the accounts come back by themselves after an outage.
 */
export interface Holder {
  holder: string;
  key: Uint8Array;
}

/** How long one ask waits: a server out of reach may take a minute to say so. */
const PATIENCE = 8_000;

/** The holder; null for no one (signed out, refused); undefined when the server did not answer. */
export async function askHolder(url: URL | string, auth: Record<string, string>, get: typeof fetch = fetch): Promise<Holder | null | undefined> {
  if (!auth['x-tradoor-session']) return null;
  try {
    const res = await get(url, { headers: auth, credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(PATIENCE) });
    // Too many asks is a "later", as a server in trouble is.
    if (!res.ok) return res.status >= 500 || res.status === 429 || res.status === 408 ? undefined : null;
    const { holder, key } = (await res.json()) as { holder?: unknown; key?: unknown };
    if (typeof holder !== 'string' || !/^[0-9a-f]{32}$/.test(holder) || typeof key !== 'string') return undefined;
    return { holder, key: Uint8Array.from(atob(key), (c) => c.charCodeAt(0)) };
  } catch {
    return undefined;
  }
}

/** The wait before each new ask: 1, 2, 4, 8 s, then every 15, a fifth either way so browsers do not all ask at once. */
export const waitOf = (tries: number, random = Math.random()): number => Math.min(15_000, 1000 * 2 ** Math.min(tries, 4)) * (0.8 + 0.4 * random);

/**
 * Whether this browser may have accounts to open: signed in, or with some counted on an earlier visit.
 * A guest's are none (`askHolder`), so the page need start nothing to find that out.
 */
export const mayHold = (signedIn: boolean, counted: unknown): boolean => signedIn || Number(counted) > 0;

/** Asked until answered. `unanswered` is told once, at the first silence; null when `stale` says another ask took over. */
export async function untilAnswered(ask: () => Promise<Holder | null | undefined>, stale: () => boolean, unanswered: () => void | Promise<void>, pause: (ms: number) => Promise<void>): Promise<{ who: Holder | null } | null> {
  for (let tries = 0; ; tries++) {
    const who = await ask();
    if (stale()) {
      who?.key.fill(0);
      return null;
    }
    if (who !== undefined) return { who };
    if (!tries) await unanswered();
    await pause(waitOf(tries));
    if (stale()) return null;
  }
}
