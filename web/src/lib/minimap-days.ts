/** How far back the minimap takes a chart, as the reader may set it. Apart from its arithmetic (lib/minimap), which only a page showing it loads. */

/** How many days back a chart can be taken: on 1m, and on the longer minutes. An hour's chart goes back to its market's first. */
export type MiniDays = readonly [oneMinute: number, minutes: number];
export const MINI_DAYS: MiniDays = [138, 347];
/**
 * The fewest and the most of each a reader may set. The engine works over every bar
 * it holds as one closes: a year of 1m stops the charts for a third of a second each
 * minute, two years for one. Two years of the longer minutes are ten megabytes to fetch.
 */
export const MINI_LEAST = 2;
export const MINI_MOST: MiniDays = [365, 730];
/** What was kept, or typed, made days that may be set; the usual ones where it is no number. */
export const miniDays = (kept: unknown): MiniDays => {
  const of = (i: 0 | 1) => {
    const n = Math.round(Number((Array.isArray(kept) ? kept[i] : null) ?? Number.NaN));
    return Number.isFinite(n) ? Math.min(MINI_MOST[i], Math.max(MINI_LEAST, n)) : MINI_DAYS[i];
  };
  return [of(0), of(1)];
};
