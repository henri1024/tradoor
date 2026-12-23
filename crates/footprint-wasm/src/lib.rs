//! A footprint chart's days of minutes, folded into its bars in the browser's
//! footprint worker (web/src/lib/fp-fold-worker.ts), the way
//! web/src/lib/fp-fold.ts folds them: the same bars, rows and delta swings.
//!
//! The page hands over the server's answers as they came: a day of bars each, packed
//! (crates/codec/src/footprint.rs), whose minutes the server has added up already, some
//! tens of thousands of price levels. No object is made in the browser for a level until
//! the bars are folded: reading a day of minutes as JSON there cost the most of all.
//!
//! Like the Frost Script module, it imports nothing: bytes in, numbers out.
//!
//! ```text
//! fp_clear()                         start again
//! fp_alloc(len) -> ptr               room for an answer's bytes, then
//! fp_add(ptr, len, from, to) -> tick read, the bars that start between the two: its tick, -1 when
//!                                    it is not one
//! fp_add_minutes(ptr, count, tick)   or minutes as numbers, `count` of them (a browser's own
//!                                    recordings): time, levels, then price, bought, sold a level
//! fp_free(ptr, len)
//! fp_fold(bar_ms, usd, ticks, by) -> n   fold what was read, `by` ticks a row or 0 to work it
//!                                    out; -1 when it cannot
//! fp_out() -> ptr                    n numbers: grid, fitted, by, bars, then a bar each as
//!                                    time, rows, most delta, least delta, then price, bought, sold a row
//! ```
use std::cell::RefCell;

use tradoor_codec::footprint as packed;

/// Rows a typical bar is sent at most when the chart fits them to its zoom (fp-fold.ts).
const MAX_FINE_ROWS: f64 = 200.0;
/// The widest bar, in ticks, that is added up here: past it, one bad print would ask
/// for a great deal of memory, and the page's own fold does it instead.
const MAX_SPAN: i64 = 1 << 22;

/// The minutes read so far, or bars of a few minutes each: when each starts, and where
/// its levels lie in `levels`.
#[derive(Default)]
pub struct Minutes {
    minutes: Vec<(f64, usize, usize)>,
    /// Price, bought, sold, a level after another.
    levels: Vec<f64>,
    /// How far the delta of each went over and under its open, in coins then in dollars: for bars
    /// alone, by their place in `minutes`. A minute's is its own delta, counted at its close.
    swings: Vec<(usize, [f64; 4])>,
    tick: f64,
}

impl Minutes {
    /// Of a day of bars as the server packs them, those that start from `from` to `to`: the others are not
    /// shown, and the rows are fitted to what is. Its tick; `None`, adding nothing, when it is not whole.
    pub fn add(&mut self, bytes: &[u8], from: f64, to: f64) -> Option<f64> {
        let (tick, bars) = packed::unpack(bytes)?;
        // Thousandths to coins, and to what a level's price makes of them, as the page has them.
        let (coins, dollars) = (|v: u64| v as f64 / packed::SCALE, |v: u64| v as f64 * tick / packed::SCALE);
        for bar in bars.iter().filter(|b| (from..=to).contains(&(b.at as f64))) {
            self.swings.push((self.minutes.len(), [coins(bar.coins.up), coins(bar.coins.down), dollars(bar.dollars.up), dollars(bar.dollars.down)]));
            self.minutes.push((bar.at as f64, self.levels.len() / 3, bar.levels.len()));
            for &(level, bought, sold) in &bar.levels {
                self.levels.extend_from_slice(&[level as f64 * tick, coins(bought), coins(sold)]);
            }
        }
        if tick > 0.0 && self.tick <= 0.0 {
            self.tick = tick;
        }
        Some(tick.max(0.0))
    }

    /// Minutes as numbers: a minute's time, its count of levels, then price, bought and sold a level.
    /// False, adding nothing, where they do not add up.
    pub fn add_numbers(&mut self, f: &[f64], tick: f64) -> bool {
        let mark = (self.minutes.len(), self.levels.len());
        let mut i = 0;
        while i + 2 <= f.len() {
            let n = f[i + 1];
            if !(n >= 0.0) || i + 2 + n as usize * 3 > f.len() {
                self.minutes.truncate(mark.0);
                self.levels.truncate(mark.1);
                return false;
            }
            let n = n as usize;
            self.minutes.push((f[i], self.levels.len() / 3, n));
            self.levels.extend_from_slice(&f[i + 2..i + 2 + n * 3]);
            i += 2 + n * 3;
        }
        if tick > 0.0 && self.tick <= 0.0 {
            self.tick = tick;
        }
        i == f.len()
    }

    /// Folded into bars of `bar_ms`, as fp-fold.ts `foldMinutes` does, `by` ticks a row where given:
    /// grid, fitted, by, bars, then each bar. `None` where a bar spans too many ticks.
    pub fn fold(&self, bar_ms: f64, usd: bool, ticks: f64, by: Option<i64>) -> Option<Vec<f64>> {
        let tick = if self.tick > 0.0 { self.tick } else { 1.0 };
        let bar_ms = bar_ms as i64;
        if bar_ms <= 0 {
            return None;
        }
        // The minutes in time order, as the page sorts them; the server's are in order already.
        let mut order: Vec<usize> = (0..self.minutes.len()).collect();
        if self.minutes.windows(2).any(|w| w[1].0 < w[0].0) {
            tradoor_core::sort::heap_sort_by(&mut order, |a, b| (self.minutes[*a].0, *a) < (self.minutes[*b].0, *b));
        }
        let step_of = |price: f64| (price / tick + 0.5).floor() as i64;

        // Each bar: its minutes, the span of its levels, its levels added up a step at a time.
        struct Bar {
            time: i64,
            steps: Vec<(i64, f64, f64)>,
            max: f64,
            min: f64,
        }
        let mut bars: Vec<Bar> = Vec::new();
        let (mut sums, mut seen): (Vec<(f64, f64)>, Vec<u32>) = (Vec::new(), Vec::new());
        let mut stamp = 0u32;
        let mut i = 0;
        while i < order.len() {
            let time = (self.minutes[order[i]].0 as i64).div_euclid(bar_ms) * bar_ms;
            let mut j = i;
            let (mut low, mut high) = (i64::MAX, i64::MIN);
            while j < order.len() && (self.minutes[order[j]].0 as i64).div_euclid(bar_ms) * bar_ms == time {
                let (_, start, n) = self.minutes[order[j]];
                for k in 0..n {
                    let s = step_of(self.levels[(start + k) * 3]);
                    low = low.min(s);
                    high = high.max(s);
                }
                j += 1;
            }
            let span = if high >= low { high - low + 1 } else { 0 };
            if span > MAX_SPAN {
                return None;
            }
            let span = span as usize;
            if sums.len() < span {
                sums.resize(span, (0.0, 0.0));
                seen.resize(span, 0);
            }
            stamp += 1;
            let (mut delta, mut max, mut min) = (0.0f64, 0.0f64, 0.0f64);
            for &m in &order[i..j] {
                let (_, start, n) = self.minutes[m];
                let mut net = 0.0;
                for k in 0..n {
                    let at = (start + k) * 3;
                    let (price, buy, sell) = (self.levels[at], self.levels[at + 1], self.levels[at + 2]);
                    let slot = (step_of(price) - low) as usize;
                    if seen[slot] == stamp {
                        sums[slot].0 += buy;
                        sums[slot].1 += sell;
                    } else {
                        seen[slot] = stamp;
                        sums[slot] = (buy, sell);
                    }
                    net += (buy - sell) * if usd { price } else { 1.0 };
                }
                if let Ok(i) = self.swings.binary_search_by(|s| s.0.cmp(&m)) {
                    let [up, down, up_usd, down_usd] = self.swings[i].1;
                    max = max.max(delta + if usd { up_usd } else { up });
                    min = min.min(delta - if usd { down_usd } else { down });
                }
                delta += net;
                max = max.max(delta);
                min = min.min(delta);
            }
            let steps = (0..span).filter(|s| seen[*s] == stamp).map(|s| (low + s as i64, sums[s].0, sums[s].1)).collect();
            bars.push(Bar { time, steps, max, min });
            i = j;
        }

        // One grouping for the lot, from a bar in the middle of the pack rather than the wildest.
        let fitted = !(ticks > 0.0);
        let given = by.filter(|b| *b > 0);
        let mut by = given.unwrap_or(if fitted { 1 } else { (ticks + 0.5).floor().max(1.0) as i64 });
        if fitted && given.is_none() {
            let mut spans: Vec<i64> = bars.iter().map(|b| b.steps.last().map_or(0, |l| l.0 - b.steps[0].0 + 1)).collect();
            tradoor_core::sort::heap_sort_by(&mut spans, |a, b| a < b);
            let typical = spans.get(spans.len() * 4 / 5).copied().unwrap_or(0) as f64;
            while typical / by as f64 > MAX_FINE_ROWS {
                by = coarser(by);
            }
        }
        let mut out = vec![by as f64 * tick, f64::from(u8::from(fitted)), by as f64, bars.len() as f64];
        for bar in &bars {
            let head = out.len();
            out.extend_from_slice(&[bar.time as f64, 0.0, bar.max, bar.min]);
            let mut rows = 0;
            let mut held: Option<(i64, f64, f64)> = None;
            let mut put = |out: &mut Vec<f64>, (key, buy, sell): (i64, f64, f64)| {
                let price = key as f64 * tick;
                // In dollars, a coin at this level is worth what it traded at here.
                let worth = if usd { price } else { 1.0 };
                out.extend_from_slice(&[price, buy * worth, sell * worth]);
                rows += 1;
            };
            for &(step, buy, sell) in &bar.steps {
                let key = step.div_euclid(by) * by;
                match held.as_mut() {
                    Some(h) if h.0 == key => {
                        h.1 += buy;
                        h.2 += sell;
                    }
                    _ => {
                        if let Some(h) = held.replace((key, buy, sell)) {
                            put(&mut out, h);
                        }
                    }
                }
            }
            if let Some(h) = held {
                put(&mut out, h);
            }
            out[head + 1] = f64::from(rows);
        }
        Some(out)
    }
}

/// The next grouping up: 1, 2, 5, 10, 20, 50, and so on.
fn coarser(by: i64) -> i64 {
    let mut power = 1;
    while power * 10 <= by {
        power *= 10;
    }
    let head = by as f64 / power as f64;
    (if head < 2.0 { 2 } else if head < 5.0 { 5 } else { 10 }) * power
}

thread_local! {
    static HELD: RefCell<Minutes> = RefCell::new(Minutes::default());
    static OUT: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn fp_clear() {
    HELD.with_borrow_mut(|m| *m = Minutes::default());
    OUT.with_borrow_mut(Vec::clear);
}

/// Room for `len` bytes, on an eight-byte boundary; freed with `fp_free`.
#[unsafe(no_mangle)]
pub extern "C" fn fp_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<f64>::with_capacity(len.div_ceil(8).max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p.cast()
}

/// # Safety
/// `ptr` and `len` are what `fp_alloc` gave and was asked for.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fp_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(unsafe { Vec::<f64>::from_raw_parts(ptr.cast(), 0, len.div_ceil(8).max(1)) });
    }
}

/// # Safety
/// `ptr` holds `len` bytes the page wrote.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fp_add(ptr: *const u8, len: usize, from: f64, to: f64) -> f64 {
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    HELD.with_borrow_mut(|m| m.add(bytes, from, to)).unwrap_or(-1.0)
}

/// # Safety
/// `ptr` holds `count` numbers the page wrote.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fp_add_minutes(ptr: *const f64, count: usize, tick: f64) -> i32 {
    let f = unsafe { std::slice::from_raw_parts(ptr, count) };
    i32::from(HELD.with_borrow_mut(|m| m.add_numbers(f, tick)))
}

#[unsafe(no_mangle)]
pub extern "C" fn fp_fold(bar_ms: f64, usd: u32, ticks: f64, by: f64) -> i32 {
    match HELD.with_borrow(|m| m.fold(bar_ms, usd != 0, ticks, (by >= 1.0).then_some(by as i64))) {
        Some(out) => {
            let n = out.len() as i32;
            OUT.with_borrow_mut(|o| *o = out);
            n
        }
        None => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fp_out() -> *const f64 {
    OUT.with_borrow(|o| o.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bars(out: &[f64]) -> Vec<(f64, Vec<[f64; 3]>, f64, f64)> {
        let mut i = 4;
        let mut list = Vec::new();
        while i < out.len() {
            let n = out[i + 1] as usize;
            let rows = (0..n).map(|r| [out[i + 4 + r * 3], out[i + 5 + r * 3], out[i + 6 + r * 3]]).collect();
            list.push((out[i], rows, out[i + 2], out[i + 3]));
            i += 4 + n * 3;
        }
        list
    }

    /// Minutes as the page hands its own over: a time, then price, bought and sold a level.
    fn minutes(tick: f64, list: &[(f64, &[[f64; 3]])]) -> Minutes {
        let mut m = Minutes::default();
        let flat: Vec<f64> = list.iter().flat_map(|(at, l)| [*at, l.len() as f64].into_iter().chain(l.iter().flatten().copied())).collect();
        assert!(m.add_numbers(&flat, tick));
        m
    }

    #[test]
    fn minutes_fold_into_bars_with_their_rows_and_swings() {
        let m = minutes(1.0, &[(60_000.0, &[[100.0, 1.5, 0.5], [101.0, 0.25, 0.1]]), (0.0, &[[100.0, 1.0, 0.0], [102.0, 0.0, 2.5]])]);
        let out = m.fold(300_000.0, false, 0.0, None).unwrap();
        assert_eq!(&out[..4], &[1.0, 1.0, 1.0, 1.0], "grid, fitted, by, one bar");
        let b = bars(&out);
        // Minute 0 first (sorted): net 1 - 2.5 = -1.5; then +1.0 + 0.15 = -0.35.
        assert_eq!(b[0].0, 0.0);
        assert_eq!(b[0].1, vec![[100.0, 2.5, 0.5], [101.0, 0.25, 0.1], [102.0, 0.0, 2.5]]);
        assert!((b[0].2 - 0.0).abs() < 1e-12 && (b[0].3 + 1.5).abs() < 1e-12, "{:?}", (b[0].2, b[0].3));
    }

    #[test]
    fn rows_are_grouped_by_the_ticks_asked_for_and_dollars_weigh_the_row_price() {
        let m = minutes(0.5, &[(0.0, &[[10.0, 1.0, 0.0], [10.5, 1.0, 0.0], [11.0, 0.0, 1.0], [12.0, 2.0, 0.0]])]);
        let out = m.fold(60_000.0, true, 4.0, None).unwrap();
        assert_eq!(&out[..4], &[2.0, 0.0, 4.0, 1.0]);
        // Steps 20, 21, 22, 24 by 4: rows 20 (10.0) and 24 (12.0).
        assert_eq!(bars(&out)[0].1, vec![[10.0, 20.0, 10.0], [12.0, 24.0, 0.0]]);
    }

    #[test]
    fn a_grouping_given_is_kept_and_numbers_that_do_not_add_up_add_nothing() {
        let mut b = Minutes::default();
        assert!(b.add_numbers(&[0.0, 2.0, 100.0, 1.0, 0.0, 103.0, 0.0, 2.0, 60_000.0, 1.0, 101.0, 0.5, 0.25], 1.0));
        let out = b.fold(300_000.0, false, 0.0, Some(2)).unwrap();
        assert_eq!(&out[..3], &[2.0, 1.0, 2.0], "a grouping given is kept, the grid still fitted");
        assert_eq!(bars(&out)[0].1, vec![[100.0, 1.5, 0.25], [102.0, 0.0, 2.0]]);
        assert!(!b.add_numbers(&[0.0, 5.0, 1.0], 1.0), "five levels promised, none given");
        assert_eq!(b.minutes.len(), 2);
    }

    /// Six minutes and the same six as two bars of three, folded alike: into those bars, into the
    /// one bar over both, in coins and in dollars, each with the delta it reached inside.
    #[test]
    fn bars_the_server_added_up_fold_as_their_minutes_do() {
        // A minute each: level (in ticks of a half), bought, sold, in thousandths.
        let minutes_: [&[(i64, u64, u64)]; 6] = [&[(20, 1_500, 0)], &[(20, 0, 4_000), (23, 250, 0)], &[(19, 5_000, 0)], &[(30, 0, 9_000)], &[(21, 1, 2), (30, 500, 0)], &[(22, 12_000, 125)]];
        let rows: Vec<Vec<[f64; 3]>> = minutes_.iter().map(|m| m.iter().map(|l| [l.0 as f64 * 0.5, l.1 as f64 / 1e3, l.2 as f64 / 1e3]).collect()).collect();
        let a = minutes(0.5, &rows.iter().enumerate().map(|(i, l)| (i as f64 * 60_000.0, &l[..])).collect::<Vec<_>>());
        // The deltas, by hand. Bar one: +1.5, -2.25, +2.75. Bar two: -9, -8.501, +3.374; in dollars
        // at 10, 11.5, 9.5 and 15, 10.5, 11.
        let bar = |at, coins: (u64, u64), dollars: (u64, u64), levels: &[(i64, u64, u64)]| packed::Bar {
            at,
            coins: packed::Swing { up: coins.0, down: coins.1 },
            dollars: packed::Swing { up: dollars.0, down: dollars.1 },
            levels: levels.to_vec(),
        };
        let bars_ = [
            bar(0, (2_750, 2_250), (50_750, 44_250), &[(19, 5_000, 0), (20, 1_500, 4_000), (23, 250, 0)]),
            bar(180_000, (3_374, 9_000), (6_229, 270_000), &[(21, 1, 2), (22, 12_000, 125), (30, 500, 9_000)]),
        ];
        let mut b = Minutes::default();
        assert_eq!(b.add(&packed::pack(0.5, 180_000, &bars_), 0.0, 1e13), Some(0.5));
        for (bar_ms, usd) in [(180_000.0, false), (360_000.0, false), (180_000.0, true), (360_000.0, true)] {
            let (x, y) = (a.fold(bar_ms, usd, 0.0, None).unwrap(), b.fold(bar_ms, usd, 0.0, None).unwrap());
            assert_eq!(x.len(), y.len());
            assert!(x.iter().zip(&y).all(|(p, q)| (p - q).abs() < 1e-9), "{bar_ms} {usd}\n{x:?}\n{y:?}");
        }
        assert_eq!(b.add(&packed::pack(0.5, 180_000, &bars_)[..40], 0.0, 1e13), None);
        assert_eq!(b.minutes.len(), 2, "half a day added nothing");
    }

    #[test]
    fn bars_outside_the_span_asked_for_neither_show_nor_fit_the_rows() {
        // A day of quiet bars with one before and one after them, each a thousand ticks tall.
        let bar = |at: i64, top: i64| packed::Bar { at: at * 60_000, levels: vec![(100, 1_000, 0), (100 + top, 0, 1_000)], ..Default::default() };
        let day = packed::pack(1.0, 60_000, &[bar(0, 1_000), bar(1, 9), bar(2, 9), bar(3, 1_000)]);
        let mut m = Minutes::default();
        assert_eq!(m.add(&day, 60_000.0, 120_000.0), Some(1.0));
        let out = m.fold(60_000.0, false, 0.0, None).unwrap();
        assert_eq!((out[0], bars(&out).iter().map(|b| b.0).collect::<Vec<_>>()), (1.0, vec![60_000.0, 120_000.0]));
        let mut whole = Minutes::default();
        whole.add(&day, 0.0, 1e13).unwrap();
        assert_eq!(whole.fold(60_000.0, false, 0.0, None).unwrap()[0], 10.0, "with them the rows would be ten ticks");
    }

    #[test]
    fn a_fitted_grid_joins_rows_past_two_hundred_and_bad_answers_add_nothing() {
        let levels: Vec<[f64; 3]> = (0..450).map(|i| [f64::from(1000 + i), 1.0, 0.0]).collect();
        let mut m = minutes(1.0, &[(0.0, &levels)]);
        let out = m.fold(60_000.0, false, 0.0, None).unwrap();
        assert_eq!(out[2], 5.0, "450 rows: by 2 is 225, by 5 is 90");
        assert_eq!(m.add(br#"{"tick":1,"bars":[]}"#, 0.0, 1e13), None);
        assert_eq!(m.minutes.len(), 1, "no day of bars added nothing");
        assert_eq!(coarser(1), 2);
        assert_eq!(coarser(20), 50);
        assert_eq!(coarser(50), 100);
    }
}
