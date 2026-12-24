//! Which stored markets have stopped. A chart joins the stored bars to the
//! exchange's newest, so a market whose files end weeks ago has a hole in it;
//! this finds them from the files and the recorder's list, asking no exchange.

use std::fmt;

use tradoor_codec::manifest::Manifest;
use tradoor_codec::{Period, Tier};
use tradoor_core::time::{iso_date, DAY};
use tradoor_core::Interval;
use tradoor_store::{DataDir, BASES};
use tradoor_venues::source::kline_source;
use tradoor_venues::MarketRef;

use crate::{next_month, IngestError};

/// A stored market that is not current, and what is known of why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stale {
    pub market: MarketRef,
    /// Its newest stored minute.
    pub last: Option<i64>,
    /// Whether the recorder has it to keep. One it has fails there, and its
    /// log says how, or the exchange no longer sends bars.
    pub tracked: bool,
    /// Whether it has a manifest: without one no chart sees its files.
    pub listed: bool,
    /// Months between its first minute and its last with no minute at all.
    pub missing: Vec<Period>,
    /// What its last backfill failed with, where the recorder does not have it.
    pub failed: Option<String>,
}

impl fmt::Display for Stale {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: ", self.market)?;
        match self.last {
            Some(t) => write!(f, "minutes to {}", iso_date(t))?,
            None => write!(f, "no minutes")?,
        }
        write!(f, ", {}", if self.tracked { "tracked" } else { "not tracked" })?;
        if !self.listed {
            write!(f, ", no manifest")?;
        }
        if !self.missing.is_empty() {
            write!(f, ", months missing: {}", self.missing.iter().map(|m| m.name()).collect::<Vec<_>>().join(" "))?;
        }
        if let Some(e) = &self.failed {
            // Its start: a month's refusal repeats for every month there is.
            write!(f, ", backfill failed: {}", e.chars().take(160).collect::<String>())?;
        }
        Ok(())
    }
}

/// Every market with files, on the recorder's list or with a `failed` backfill
/// that is not kept current: its newest minute is from before the last two
/// closed days, or it is not on the list and so soon will be. A day is stored
/// once it has closed, so yesterday's may still be on its way. A backfill that
/// failed before it stored anything leaves no other trace than its run.
pub fn stale_markets(data: &DataDir, tracked: &[MarketRef], failed: &[(MarketRef, String)], now: i64) -> Result<Vec<Stale>, IngestError> {
    let due = Interval::D1.align(now) - 2 * DAY;
    // Only what the recorder can keep: IHSG's days are the server's own.
    let mut markets: Vec<MarketRef> = data.markets()?.into_iter().filter(|m| kline_source(m.venue).is_some()).collect();
    markets.extend(tracked.iter().chain(failed.iter().map(|(m, _)| m)).cloned());
    markets.sort();
    markets.dedup();
    let mut out = Vec::new();
    for market in markets {
        let manifest = std::fs::read(data.manifest_path(&market)).ok().and_then(|b| serde_json::from_slice::<Manifest>(&b).ok());
        let is_tracked = tracked.contains(&market);
        let failure = failed.iter().find(|(m, _)| !is_tracked && *m == market).map(|(_, e)| e.clone());
        let mut stored = Vec::new();
        for base in BASES {
            stored.push(data.periods(&market, base)?);
        }
        // An empty directory is nobody's market.
        if manifest.is_none() && !is_tracked && failure.is_none() && stored.iter().all(Vec::is_empty) {
            continue;
        }
        let periods = &stored[0];
        // By the manifest, as a chart sees it; by the files where there is none.
        let last = match &manifest {
            Some(m) => m.bases.get(Interval::M1.as_str()).and_then(|list| list.iter().map(|p| p.last_open).max()),
            None => periods.last().and_then(|p| data.read(&market, Interval::M1, *p).ok()?).and_then(|t| t.open_time.last().copied()),
        };
        if is_tracked && manifest.is_some() && last.is_some_and(|t| t >= due) {
            continue;
        }
        let mut missing = Vec::new();
        if let (Some(first), Some(end)) = (periods.first(), periods.last()) {
            let mut month = Period::containing(first.start(), Tier::Month);
            while month.start() < end.start() {
                if !periods.iter().any(|p| p.month() == month) {
                    missing.push(month);
                }
                month = next_month(month);
            }
        }
        out.push(Stale { market, last, tracked: is_tracked, listed: manifest.is_some(), missing, failed: failure });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use tradoor_codec::TickCandles;

    use super::*;

    #[test]
    fn lists_what_no_pass_keeps_current() {
        let dir = std::env::temp_dir().join(format!("tradoor-stale-{}", std::process::id()));
        let data = DataDir::new(&dir);
        let market = |id: &str| MarketRef::parse(id).unwrap();
        // A minute at each period's start.
        let store = |id: &str, periods: &[Period], manifest: bool| {
            for p in periods {
                let mut t = TickCandles::empty(Interval::M1);
                t.open_time.push(p.start());
                for col in [&mut t.open, &mut t.high, &mut t.low, &mut t.close] {
                    col.push(1);
                }
                t.volume.push(1);
                data.write(&market(id), Interval::M1, *p, &t).unwrap();
            }
            if manifest {
                data.write_manifest(&market(id)).unwrap();
            }
        };
        let day = |d: u32| Period::parse(&format!("2026-12-{d:02}")).unwrap();
        let month = |m: &str| Period::parse(m).unwrap();
        let now = day(24).start() + 6 * 3_600_000;
        store("okx-perp:BTCUSDT", &[month("2025-12"), month("2026-02"), month("2026-10"), month("2026-11"), day(9)], true);
        store("okx-perp:ETHUSDT", &[day(9)], false);
        store("okx-perp:SOLUSDT", &[day(23)], true);
        store("bitget-perp:BTCUSDT", &[day(22)], true);
        store("bitget-perp:ETHUSDT", &[day(23)], true);
        store("hashkey-spot:SOLUSDT", &[day(20)], true);
        store("htx-spot:BTCUSDT", &[], true);

        let tracked: Vec<MarketRef> = ["bitget-perp:BTCUSDT", "bitget-perp:ETHUSDT", "hashkey-spot:SOLUSDT", "bybit-perp:BTCUSDT"].into_iter().map(market).collect();
        let failed = [("bybit-perp:ETHUSDT", "not a decimal number"), ("htx-spot:BTCUSDT", "no candle source"), ("bitget-perp:BTCUSDT", "2025-06: 429")].map(|(m, e)| (market(m), e.to_string()));
        let found: Vec<String> = stale_markets(&data, &tracked, &failed, now).unwrap().iter().map(ToString::to_string).collect();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            found,
            [
                "bybit-perp:BTCUSDT: no minutes, tracked, no manifest",
                "bybit-perp:ETHUSDT: no minutes, not tracked, no manifest, backfill failed: not a decimal number",
                "okx-perp:BTCUSDT: minutes to 2026-12-09, not tracked, months missing: 2026-01 2026-03 2026-04 2026-05 2026-06 2026-07 2026-08 2026-09",
                "okx-perp:ETHUSDT: minutes to 2026-12-09, not tracked, no manifest",
                "okx-perp:SOLUSDT: minutes to 2026-12-23, not tracked",
                "htx-spot:BTCUSDT: no minutes, not tracked, backfill failed: no candle source",
                "hashkey-spot:SOLUSDT: minutes to 2026-12-20, tracked",
            ]
        );
    }
}
