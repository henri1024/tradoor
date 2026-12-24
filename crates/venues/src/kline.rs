//! A kline as an exchange sent it, before parsing into ticks.

use tradoor_codec::{CodecError, RawCandle, TickCandles};
use tradoor_core::Interval;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnedKline {
    pub open_time: i64,
    pub open: String,
    pub high: String,
    pub low: String,
    pub close: String,
    pub volume: String,
    pub quote_volume: Option<String>,
    pub taker_buy_volume: Option<String>,
    pub trades: Option<u64>,
}

impl OwnedKline {
    pub fn as_raw(&self) -> RawCandle<'_> {
        RawCandle {
            open_time: self.open_time,
            open: &self.open,
            high: &self.high,
            low: &self.low,
            close: &self.close,
            volume: &self.volume,
            quote_volume: self.quote_volume.as_deref(),
            taker_buy_volume: self.taker_buy_volume.as_deref(),
            trades: self.trades,
        }
    }
}

/// A number an exchange sent as a JSON number, as the decimal text a kline
/// keeps: never in exponent form (`1e-5`), which the codec does not read.
pub fn decimal(v: &serde_json::Value) -> Option<String> {
    if let Some(s) = v.as_str() {
        return Some(written_out(s));
    }
    let f = v.as_f64()?;
    let text = f.to_string();
    if !text.contains(['e', 'E']) {
        return Some(text);
    }
    let fixed = format!("{f:.12}");
    Some(fixed.trim_end_matches('0').trim_end_matches('.').to_string())
}

/// Decimal text in exponent form (`9.3213E-7`, how Gate's monthly files have
/// PEPE's prices under a millionth) as the same digits written out. Moved, not
/// computed: a price is kept to its last digit. Any other text as it is.
fn written_out(text: &str) -> String {
    let plain = || {
        let (digits, exponent) = text.split_once(['e', 'E'])?;
        let (int, frac) = digits.split_once('.').unwrap_or((digits, ""));
        let point = int.len() as i32 + exponent.parse::<i32>().ok().filter(|e| (-30..=30).contains(e))?;
        if int.is_empty() || !int.bytes().chain(frac.bytes()).all(|c| c.is_ascii_digit()) {
            return None;
        }
        let all = format!("{int}{frac}");
        Some(if point <= 0 {
            format!("0.{}{all}", "0".repeat(-point as usize))
        } else if point as usize >= all.len() {
            format!("{all}{}", "0".repeat(point as usize - all.len()))
        } else {
            format!("{}.{}", &all[..point as usize], &all[point as usize..])
        })
    };
    plain().unwrap_or_else(|| text.to_string())
}

/// Decimal text an exchange computed in floats (`3.372300000000001`), to eight
/// decimals: its noise would otherwise set the file's scale fifteen places deep.
pub fn rounded(text: &str) -> Option<String> {
    let f: f64 = text.trim().parse().ok()?;
    let fixed = format!("{f:.8}");
    Some(fixed.trim_end_matches('0').trim_end_matches('.').to_string())
}

/// Decimal text as the exchange sent it, but to eight decimals where it has
/// more: OKX writes a few of its old minutes with a float's noise
/// (`422.2000000000002`). Text of eight or fewer is left alone.
pub fn settled(text: String) -> String {
    match text.split_once('.') {
        Some((_, decimals)) if decimals.len() > 8 => rounded(&text).unwrap_or(text),
        _ => text,
    }
}

/// A number an exchange sent as text or as a JSON number.
pub fn float(v: &serde_json::Value) -> Option<f64> {
    v.as_f64().or_else(|| v.as_str()?.trim().parse().ok())
}

/// A time an exchange sent as text or as a JSON number.
pub fn int(v: &serde_json::Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str()?.trim().parse().ok()).or_else(|| v.as_f64().map(|f| f as i64))
}

/// A volume in coins, to eight decimals (see [`rounded`]).
pub fn coins(v: &serde_json::Value) -> Option<String> {
    rounded(&decimal(v)?)
}

/// The coins traded, as the quote turnover over the close: near enough where
/// an exchange counts its volume in contracts, and how the page reads it too.
pub fn coins_of(turnover: &serde_json::Value, close: &serde_json::Value) -> Option<String> {
    let (t, c) = (float(turnover)?, float(close)?);
    if c > 0.0 { rounded(&(t / c).to_string()) } else { None }
}

/// One bar from an exchange's values, its volume already in coins.
pub fn bar(time: i64, open: &serde_json::Value, high: &serde_json::Value, low: &serde_json::Value, close: &serde_json::Value, volume: Option<String>) -> Option<OwnedKline> {
    Some(OwnedKline { open_time: time, open: decimal(open)?, high: decimal(high)?, low: decimal(low)?, close: decimal(close)?, volume: volume?, quote_volume: None, taker_buy_volume: None, trades: None })
}

/// Bars read from an exchange's rows, oldest first. A row that does not read
/// is the exchange's answer changing shape: an error, never a bar skipped.
pub fn read_rows(rows: Option<&Vec<serde_json::Value>>, what: &str, read: impl Fn(&serde_json::Value) -> Option<OwnedKline>) -> Result<Vec<OwnedKline>, crate::VenueError> {
    let rows = rows.ok_or_else(|| crate::shape(what))?;
    let mut out = rows.iter().map(|r| read(r).ok_or_else(|| crate::shape(format!("{what} row")))).collect::<Result<Vec<_>, _>>()?;
    out.sort_by_key(|k| k.open_time);
    Ok(out)
}

/// An exchange's own refusal, as an error.
pub fn refused(message: impl Into<String>) -> crate::VenueError {
    crate::VenueError::Api { code: -1, message: message.into() }
}

pub fn to_ticks(interval: Interval, klines: &[OwnedKline]) -> Result<TickCandles, CodecError> {
    let raw: Vec<RawCandle<'_>> = klines.iter().map(OwnedKline::as_raw).collect();
    TickCandles::from_raw(interval, &raw)
}
