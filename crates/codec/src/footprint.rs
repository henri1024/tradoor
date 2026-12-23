//! A day of a footprint's bars as the server sends them (bins/server/src/footprint.rs
//! adds the minutes up) and the browser's footprint worker reads them
//! (crates/footprint-wasm): coins bought and sold at each price level.
//!
//! Whole numbers throughout: a level is its price in ticks, a volume thousandths of
//! a coin, as the minutes are stored, so adding up here and there gives the same bars.
//! A bar also carries how far its delta went from its open, at its minutes' closes,
//! which the bar alone no longer tells.
//!
//! ```text
//! TFB1
//! tick                     f64, little-endian: what a level is worth
//! length                   varint: a bar's length in minutes
//! a bar each:
//!   gap                    varint: bars since the one before (the first: its index, time / length)
//!   count                  varint: its levels
//!   up, down               varints: the most its delta rose over and fell under its open,
//!                          in thousandths of a coin
//!   up, down               varints: the same in dollars, in thousandths of a tick
//!   base                   signed varint: its lowest level, as the change from the bar before's
//!   gaps, bought, sold     `count` varints each: a level's distance from the one below it
//!                          (the lowest: 0), then the volumes
//! ```
//!
//! A bar's gaps, bought and sold stand each together, not a level at a time: a tenth
//! smaller once deflated.
use crate::varint::{put_i, put_u, Reader};

const MAGIC: &[u8; 4] = b"TFB1";
const MINUTE: i64 = 60_000;
/// What a volume is counted in: thousandths of a coin.
pub const SCALE: f64 = 1_000.0;

/// How far a bar's delta went from its open.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Swing {
    pub up: u64,
    pub down: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Bar {
    /// When it opens, in ms: a whole number of its length.
    pub at: i64,
    pub coins: Swing,
    pub dollars: Swing,
    /// Level, bought, sold; lowest first.
    pub levels: Vec<(i64, u64, u64)>,
}

/// Bars of `length` ms, oldest first.
pub fn pack(tick: f64, length: i64, bars: &[Bar]) -> Vec<u8> {
    let mut out = MAGIC.to_vec();
    out.extend_from_slice(&tick.to_le_bytes());
    put_u(&mut out, (length / MINUTE) as u64);
    let (mut index, mut base) = (0, 0);
    for bar in bars {
        let at = bar.at / length;
        put_u(&mut out, (at - index) as u64);
        put_u(&mut out, bar.levels.len() as u64);
        for v in [bar.coins.up, bar.coins.down, bar.dollars.up, bar.dollars.down] {
            put_u(&mut out, v);
        }
        index = at;
        let lowest = bar.levels.first().map_or(base, |l| l.0);
        put_i(&mut out, lowest - base);
        base = lowest;
        let mut last = lowest;
        for (level, _, _) in &bar.levels {
            put_u(&mut out, (level - last) as u64);
            last = *level;
        }
        for (_, bought, _) in &bar.levels {
            put_u(&mut out, *bought);
        }
        for (_, _, sold) in &bar.levels {
            put_u(&mut out, *sold);
        }
    }
    out
}

/// The tick and the bars, or `None` where the bytes are not whole.
pub fn unpack(bytes: &[u8]) -> Option<(f64, Vec<Bar>)> {
    let mut r = Reader::new(bytes.strip_prefix(MAGIC)?);
    let tick = f64::from_le_bytes(r.take(8)?.try_into().ok()?);
    let length = (r.u()? as i64).checked_mul(MINUTE).filter(|l| *l > 0)?;
    let (mut index, mut base) = (0i64, 0i64);
    let mut bars = Vec::new();
    while !r.is_empty() {
        index = index.checked_add(i64::try_from(r.u()?).ok()?)?;
        let count = r.u()? as usize;
        // A level takes three bytes at least: a count past what is left is no count.
        if count > bytes.len() {
            return None;
        }
        let coins = Swing { up: r.u()?, down: r.u()? };
        let dollars = Swing { up: r.u()?, down: r.u()? };
        base = base.checked_add(r.i()?)?;
        let mut level = base;
        let mut levels = Vec::with_capacity(count);
        for _ in 0..count {
            level = level.checked_add(i64::try_from(r.u()?).ok()?)?;
            levels.push((level, 0, 0));
        }
        for l in &mut levels {
            l.1 = r.u()?;
        }
        for l in &mut levels {
            l.2 = r.u()?;
        }
        bars.push(Bar { at: index.checked_mul(length)?, coins, dollars, levels });
    }
    Some((tick, bars))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bars() -> Vec<Bar> {
        vec![
            Bar { at: 1_800_000_900_000, coins: Swing { up: 5, down: 0 }, dollars: Swing { up: 90_000, down: 7 }, levels: vec![(47_100, 1_500, 0), (47_101, 0, 20), (47_140, 7, 1 << 40)] },
            Bar { at: 1_800_001_800_000, ..Bar::default() },
            Bar { at: 1_800_009_000_000, levels: vec![(46_900, 1, 1)], ..Bar::default() },
        ]
    }

    #[test]
    fn bars_come_back_as_they_were() {
        let packed = pack(0.1, 900_000, &bars());
        assert_eq!(unpack(&packed), Some((0.1, bars())));
        assert_eq!(unpack(b"{\"tick\":1}"), None);
        assert_eq!(unpack(&pack(1.0, 60_000, &[])), Some((1.0, vec![])), "a day with nothing traded");
    }

    #[test]
    fn half_an_answer_is_none() {
        let packed = pack(1.0, 900_000, &bars());
        // Cut between two bars it reads as fewer bars, anywhere else as none at all.
        let whole: Vec<usize> = (0..=3).map(|n| pack(1.0, 900_000, &bars()[..n]).len()).collect();
        for cut in 0..packed.len() {
            assert_eq!(unpack(&packed[..cut]).is_some(), whole.contains(&cut), "cut at {cut}");
        }
        let mut wild = pack(1.0, 60_000, &[]);
        put_u(&mut wild, 1);
        put_u(&mut wild, u64::MAX);
        assert_eq!(unpack(&wild), None, "more levels than there are bytes");
    }
}
