/**
 * An account's orders as Bitget's and Gate's connections keep them (`bitget.ts`, `gate.ts`, `gate-spot.ts`): what is
 * pushed, listed and asked for one by one, put together so the newest word of each order stands. The exchanges of
 * `cex.ts` have their own way of it.
 */
import type { Fill, OpenOrder, PastOrder } from '../protocol';
import { childOf, notNow, NO_SUCH, unanswered, type ChildNow } from './common';

/** When a list or an order was asked for: what was pushed since is newer than its answer. */
export interface Asked {
  n: number;
  pushes: number;
}

/** Room for so many, the oldest let go. */
const KEPT = 500;
const trim = (m: Map<string, unknown> | Set<string>) => m.size > KEPT && m.delete(m.keys().next().value!);

/** Answers to one question asked over and over: one asked for before another that is in already is old. */
export class Turns {
  private asked = 0;
  private landed = 0;
  ask = (): number => ++this.asked;
  takes(n: number): boolean {
    if (n < this.landed) return false;
    this.landed = n;
    return true;
  }
  /** It was told unasked: every answer on its way is older. */
  told = (): boolean => this.takes(this.ask());
}

export class OrderLists {
  readonly open = new Map<string, OpenOrder>();
  /** Orders seen over this session, newest first (at most 100). */
  closed: PastOrder[] = [];
  /** By the exchange's id: over once is over for good, whatever a list made before that says. */
  private over = new Set<string>();
  private pushes = 0;
  private pushed = new Map<string, number>();
  private asks = 0;
  private landed = 0;

  /** Taken as a request goes out, and handed back with its answer. */
  asking = (): Asked => ({ n: ++this.asks, pushes: this.pushes });
  private newer = (id: string, asked: Asked) => (this.pushed.get(id) ?? 0) > asked.pushes;

  /** Every open order there is of a kind, listed: any other of it is gone. False when a list asked for later came first. */
  listed(ids: string[], asked: Asked, kind: (o: OpenOrder) => boolean = () => true): boolean {
    if (asked.n < this.landed) return false;
    this.landed = asked.n;
    const there = new Set(ids);
    for (const [id, o] of this.open) if (kind(o) && !there.has(id) && !this.newer(id, asked)) this.open.delete(id);
    return true;
  }

  /** One order, pushed or (`asked`) answered with; false when more is known of it already. */
  take(id: string, r: PastOrder, open: boolean, asked?: Asked): boolean {
    if (!asked) {
      this.pushed.delete(id);
      this.pushed.set(id, ++this.pushes);
      trim(this.pushed);
    } else if (this.newer(id, asked)) return false;
    if (open) {
      const was = this.open.get(id);
      // More left than there was: from before its latest fill.
      if (this.over.has(id) || (asked && was && was.origSize === r.origSize && r.size > was.size)) return false;
      const { status: _s, statusTime: _t, ...rest } = r;
      this.open.set(id, rest);
      return true;
    }
    this.open.delete(id);
    this.over.add(id);
    trim(this.over);
    this.closed = [r, ...this.closed.filter((c) => c.oid !== r.oid)].slice(0, 100);
    return true;
  }

  /** The exchange has no order by that name of tradoor's: one shown open since before it was asked is not. */
  none(cid: string, asked: Asked) {
    for (const [id, o] of this.open) if (o.cloid === cid && !this.newer(id, asked)) this.open.delete(id);
  }
}

/** Algos' orders, by the name tradoor gave each: what is known of them past the open list and the fills. */
export class Kids {
  /** The exchange's id of each; '' until it says. */
  private all = new Map<string, string>();
  /** Refused, or never sent: nothing will come of them. */
  private untaken = new Set<string>();
  /** How those that are over ended. */
  private ends = new Map<string, { filled: number; avg: number }>();
  private missed = new Map<string, number>();

  add(cid: string) {
    this.all.set(cid, '');
    if (this.all.size > 4 * KEPT) this.all.delete(this.all.keys().next().value!);
  }
  has = (cid: string | null): boolean => !!cid && this.all.has(cid);
  idOf = (cid: string): string => this.all.get(cid) ?? '';

  /** An order by the exchange's id, as it was just told of; `over`: what it had filled, at what price. */
  told(cid: string | null, id: string, over?: { filled: number; avg: number }) {
    if (!cid || !this.all.has(cid)) return;
    this.all.set(cid, id);
    this.missed.delete(cid);
    if (over) this.ends.set(cid, over), trim(this.ends);
  }

  /** What came of asking for it to be placed: a refusal leaves nothing to wait for, no answer leaves it open. */
  answered(cid: string, no: string | null | undefined) {
    if (no && !unanswered(no) && this.all.has(cid)) this.untaken.add(cid), trim(this.untaken);
  }

  /** Not found: true once it was not found before either, `ms` ago or more. */
  notThere(cid: string, ms: number): boolean {
    const first = this.missed.get(cid);
    if (first === undefined) this.missed.set(cid, Date.now()), trim(this.missed);
    return Date.now() - (first ?? Date.now()) >= ms;
  }

  now(cid: string, orders: OpenOrder[], fills: Fill[], closed: PastOrder[]): ChildNow {
    if (this.untaken.has(cid)) return { open: false, remaining: 0, filled: 0, avg: 0, known: true, sure: true };
    const st = childOf(cid, orders, fills, closed);
    const end = this.ends.get(cid);
    // Its fills may be on their way yet, or were told while the line was down.
    return st.open || !end ? st : { ...st, filled: Math.max(st.filled, end.filled), avg: st.filled >= end.filled ? st.avg || end.avg : end.avg || st.avg, known: true, sure: true };
  }
}

/** How an exchange's answer about one order is to be taken when it is a refusal. */
export const noneOr = (no: string): 'none' | 'refused' | 'unanswered' => (NO_SUCH.test(no) ? 'none' : notNow(no) ? 'unanswered' : 'refused');
