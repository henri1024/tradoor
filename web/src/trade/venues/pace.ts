/**
 * An exchange that counts each kind of request by itself: so many of a kind a
 * second, first come first served, and none while the exchange has that kind
 * shut. A cancel then never waits behind a list, nor finds its door shut by
 * tradoor's own doing. BingX's and Bitunix's.
 */
export class Pace {
  private turns = new Map<string, number[]>();
  private shut = new Map<string, number>();

  constructor(private name: string) {}

  /** Null once it is its turn, or why it cannot go now. */
  async turn(kind: string, most: number): Promise<string | null> {
    if (this.shutUntil(kind)) return this.wait(this.shutUntil(kind));
    const now = Date.now();
    const list = (this.turns.get(kind) ?? []).filter((t) => t > now - 1_100);
    const at = Math.max(now, (list[list.length - most] ?? 0) + 1_100);
    list.push(at);
    this.turns.set(kind, list);
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    return this.shutUntil(kind) ? this.wait(this.shutUntil(kind)) : null;
  }

  /** When a kind shut now opens again; 0 for one that is open. */
  shutUntil(kind: string): number {
    const until = this.shut.get(kind) ?? 0;
    return until > Date.now() ? until : 0;
  }

  close(kind: string, until: number) {
    this.shut.set(kind, until);
  }

  wait = (until: number): string => askedLess(this.name, until);
}

export const askedLess = (name: string, until: number): string => `${name} asks for fewer requests of this kind: it takes them again in ${Math.max(1, Math.ceil((until - Date.now()) / 1000))} s`;
