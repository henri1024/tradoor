//! Pictures of a chart shared by link: the page sends one it drew, and
//! `/share/{id}` is a small page of it, with the tags X, Telegram and Discord
//! make a preview from; `/share/{id}.png` is the picture alone.
//! Not under `/api/`, which robots.txt keeps from the preview makers.
//!
//! Anyone with a link sees its picture, so only an account may make one: a
//! picture is always somebody's, who can take it down (Settings, Account), as
//! the owner of the site can. Each is a PNG or a JPEG under a megabyte, told by
//! its first bytes and served as that and nothing else. The files are kept in
//! the data folder for `KEPT_MS`, the newest `PER_ACCOUNT` of an account and
//! `MOST_BYTES` of all; the oldest go first.
use std::path::{Path as FilePath, PathBuf};

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use tradoor_store::now_ms;

use crate::api::{owner, ApiError, ApiResult, AppState};
use crate::limits::{self, Rate};

/// A picture's most bytes; nginx takes a body of a megabyte at most.
pub const MAX_IMAGE: usize = 1 << 20;
/// Links one account, and one address, may make: thirty an hour, after ten at once.
const LINKS: Rate = Rate { name: "snapshots", per_min: 0.5, burst: 10.0 };
/// How long a picture is kept: six months.
const KEPT_MS: i64 = 183 * 86_400_000;
/// Pictures kept of one account.
const PER_ACCOUNT: i64 = 200;
/// Pictures kept of everyone, in bytes: some ten thousand.
const MOST_BYTES: i64 = 3 << 30;
const MAX_NAME: usize = 80;
/// Pictures the site's owner is shown at once.
const LISTED: i64 = 100;

fn account(state: &AppState, headers: &HeaderMap) -> ApiResult<String> {
    let owner = owner(headers)?;
    if state.sessions.is_account(&owner) { Ok(owner) } else { Err(ApiError::forbidden("sign in to share a picture by link")) }
}

/// Ten letters and digits, some fifty-one bits: a link is not come upon by trying.
fn new_id() -> String {
    const LETTERS: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";
    let mut bytes = [0u8; 10];
    getrandom::fill(&mut bytes).expect("the system's randomness");
    bytes.iter().map(|b| char::from(LETTERS[usize::from(*b) % LETTERS.len()])).collect()
}

fn valid_id(id: &str) -> bool {
    id.len() == 10 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// What the bytes are: a PNG or a JPEG, as the page makes them, or nothing kept here.
fn picture_type(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else {
        None
    }
}

fn ending(mime: &str) -> &'static str {
    if mime == "image/png" { "png" } else { "jpg" }
}

fn folder(state: &AppState) -> PathBuf {
    state.data.root().join("snapshots")
}

/// The pictures' files off the disk; one already gone is no matter.
async fn remove(folder: &FilePath, ids: impl IntoIterator<Item = String>) {
    for id in ids {
        if let Err(e) = tokio::fs::remove_file(folder.join(&id)).await
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!(error = %e, "a snapshot's file not removed");
        }
    }
}

#[derive(Deserialize)]
pub struct Shown {
    /// What the picture is of, in a line: `BTCUSDT 15m · Binance Perp`.
    name: String,
    /// The chart it was taken of, for the link that opens it; a panel has none.
    market: Option<String>,
    tf: Option<String>,
}

/// One line of ordinary text, or why it is not.
fn checked(name: &str) -> Result<String, &'static str> {
    let name = name.split(|c: char| c.is_whitespace() || c.is_control()).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > MAX_NAME { Err("a picture's name is 1 to 80 characters") } else { Ok(name) }
}

/// A market and a timeframe as a link carries them; anything else is left out.
fn chart(q: &Shown) -> Option<(&str, &str)> {
    let market = q.market.as_deref().filter(|m| tradoor_venues::MarketRef::parse(m).is_some())?;
    let tf = q.tf.as_deref().filter(|t| (1..=8).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_alphanumeric()))?;
    Some((market, tf))
}

/// `POST /api/snapshots?name=…&market=…&tf=…`, the picture its body: kept, and its link's id.
pub async fn create(State(state): State<AppState>, headers: HeaderMap, Query(q): Query<Shown>, body: Bytes) -> ApiResult<Response> {
    let owner = account(&state, &headers)?;
    let name = checked(&q.name).map_err(ApiError::bad_request)?;
    let mime = picture_type(&body).ok_or_else(|| ApiError::bad_request("a picture is a PNG or a JPEG"))?;
    if body.len() > MAX_IMAGE {
        return Err(ApiError(StatusCode::PAYLOAD_TOO_LARGE, "a picture is a megabyte at most".into()));
    }
    let ip = limits::client(&headers).map(|ip| format!("ip {ip}"));
    if !state.limits.take(LINKS, &owner) || ip.is_some_and(|ip| !state.limits.take(LINKS, &ip)) {
        return Ok(limits::too_many("links made"));
    }
    let (market, tf) = chart(&q).unzip();
    let (id, folder, bytes) = (new_id(), folder(&state), body.len() as i32);
    let kept = async {
        tokio::fs::create_dir_all(&folder).await?;
        tokio::fs::write(folder.join(&id), &body).await
    };
    if let Err(e) = kept.await {
        tracing::error!(error = %e, "keeping a snapshot");
        remove(&folder, [id]).await;
        return Err(ApiError(StatusCode::INTERNAL_SERVER_ERROR, "the picture could not be kept".into()));
    }
    let written = async {
        let client = state.pool.get().await?;
        client
            .execute("INSERT INTO snapshot (id, owner, name, market, timeframe, mime, bytes, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", &[&id, &owner, &name, &market, &tf, &mime, &bytes, &now_ms()])
            .await?;
        // Past what is kept: this account's oldest, then everyone's.
        let old = client
            .query(
                "DELETE FROM snapshot WHERE id IN (SELECT id FROM snapshot WHERE owner = $1 ORDER BY created_at DESC, id OFFSET $2)
                 OR id IN (SELECT id FROM (SELECT id, sum(bytes) OVER (ORDER BY created_at DESC, id) AS held FROM snapshot) s WHERE held > $3) RETURNING id",
                &[&owner, &PER_ACCOUNT, &MOST_BYTES],
            )
            .await?;
        Ok::<_, ApiError>(old.iter().map(|r| r.get::<_, String>(0)).collect::<Vec<_>>())
    };
    match written.await {
        Ok(old) => remove(&folder, old).await,
        Err(e) => {
            remove(&folder, [id]).await;
            return Err(e);
        }
    }
    Ok(Json(json!({ "id": id, "path": format!("/share/{id}") })).into_response())
}

/// Those past their time go, looked for once an hour.
pub fn start(pool: deadpool_postgres::Pool, data_dir: &FilePath) {
    let folder = data_dir.join("snapshots");
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(3_600));
        loop {
            every.tick().await;
            match expire(&pool, &folder, now_ms()).await {
                Ok(0) => {}
                Ok(gone) => tracing::info!(gone, "snapshots past their time removed"),
                Err(e) => tracing::error!(error = %e, "removing old snapshots"),
            }
        }
    });
}

async fn expire(pool: &deadpool_postgres::Pool, folder: &FilePath, now: i64) -> anyhow::Result<usize> {
    let old = pool.get().await?.query("DELETE FROM snapshot WHERE created_at < $1 RETURNING id", &[&(now - KEPT_MS)]).await?;
    let ids: Vec<String> = old.iter().map(|r| r.get(0)).collect();
    let gone = ids.len();
    remove(folder, ids).await;
    Ok(gone)
}

fn listed(r: &tokio_postgres::Row) -> Value {
    let (id, mime): (String, String) = (r.get(0), r.get(2));
    json!({ "id": id, "name": r.get::<_, String>(1), "path": format!("/share/{id}"), "image": format!("/share/{id}.{}", ending(&mime)), "at": r.get::<_, i64>(3) })
}

/// `GET /api/snapshots`: this account's, the newest first.
pub async fn list(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
    let owner = account(&state, &headers)?;
    let rows = state.pool.get().await?.query("SELECT id, name, mime, created_at FROM snapshot WHERE owner = $1 ORDER BY created_at DESC, id", &[&owner]).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(json!({ "snapshots": rows.iter().map(listed).collect::<Vec<_>>() }))).into_response())
}

/// `DELETE /api/snapshots/{id}`: one of this account's taken down; its link opens nothing any more.
pub async fn delete(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let owner = account(&state, &headers)?;
    if state.pool.get().await?.execute("DELETE FROM snapshot WHERE id = $1 AND owner = $2", &[&id, &owner]).await? == 0 {
        return Err(ApiError::not_found("no such picture"));
    }
    remove(&folder(&state), [id]).await;
    Ok(Json(json!({ "deleted": true })))
}

/// `GET /api/admin/snapshots`: the newest of everyone's, for the site's owner.
pub async fn admin_list(State(state): State<AppState>, headers: HeaderMap) -> Response {
    if let Some(answer) = crate::presence::refused(&state, &headers).await {
        return answer;
    }
    let read = async {
        let client = state.pool.get().await?;
        let rows = client
            .query("SELECT s.id, s.name, s.mime, s.created_at, u.name FROM snapshot s LEFT JOIN account_username u ON u.owner = s.owner ORDER BY s.created_at DESC, s.id LIMIT $1", &[&LISTED])
            .await?;
        let all = client.query_one("SELECT count(*), coalesce(sum(bytes), 0)::bigint FROM snapshot", &[]).await?;
        let rows: Vec<Value> = rows
            .iter()
            .map(|r| {
                let mut one = listed(r);
                one["by"] = json!(r.get::<_, Option<String>>(4));
                one
            })
            .collect();
        Ok::<_, ApiError>(json!({ "snapshots": rows, "count": all.get::<_, i64>(0), "bytes": all.get::<_, i64>(1) }))
    };
    match read.await {
        Ok(body) => ([(header::CACHE_CONTROL, "no-store")], Json(body)).into_response(),
        Err(e) => e.into_response(),
    }
}

/// `DELETE /api/admin/snapshots/{id}`: anyone's, taken down by the site's owner.
pub async fn admin_delete(State(state): State<AppState>, headers: HeaderMap, Path(id): Path<String>) -> Response {
    if let Some(answer) = crate::presence::refused(&state, &headers).await {
        return answer;
    }
    let gone = async { Ok::<_, ApiError>(state.pool.get().await?.execute("DELETE FROM snapshot WHERE id = $1", &[&id]).await?) };
    match gone.await {
        Ok(0) => ApiError::not_found("no such picture").into_response(),
        Ok(_) => {
            remove(&folder(&state), [id]).await;
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => e.into_response(),
    }
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// The site as the reader reached it, for a preview's tags, which take whole addresses only.
fn site(headers: &HeaderMap) -> Option<String> {
    let host = headers.get(header::HOST)?.to_str().ok()?;
    let plain = host.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':'));
    let here = host.starts_with("127.0.0.1") || host.starts_with("localhost");
    (plain && !host.is_empty()).then(|| format!("{}://{host}", if here { "http" } else { "https" }))
}

/// What a link asks for: a picture's id, and whether the picture alone.
fn asked(file: &str) -> Option<(&str, bool)> {
    let (id, alone) = match file.split_once('.') {
        Some((id, "png" | "jpg")) => (id, true),
        Some(_) => return None,
        None => (file, false),
    };
    valid_id(id).then_some((id, alone))
}

/// `GET /api/s/{id}`: where a link led on its first day, sent on.
pub async fn moved(Path(file): Path<String>) -> Response {
    match asked(&file) {
        Some(_) => (StatusCode::MOVED_PERMANENTLY, [(header::LOCATION, format!("/share/{file}"))]).into_response(),
        None => missing(),
    }
}

/// `GET /share/{id}`: the picture on a page of its own; with `.png` or `.jpg`, the picture.
pub async fn show(State(state): State<AppState>, headers: HeaderMap, Path(file): Path<String>) -> Response {
    let Some((id, alone)) = asked(&file) else { return missing() };
    let found = async { Ok::<_, ApiError>(state.pool.get().await?.query_opt("SELECT name, mime, market, timeframe FROM snapshot WHERE id = $1", &[&id]).await?) };
    let row = match found.await {
        Ok(Some(row)) => row,
        Ok(None) => return missing(),
        Err(e) => return e.into_response(),
    };
    let (name, mime): (String, String) = (row.get(0), row.get(1));
    if alone {
        // A day in caches, not for good: one taken down is gone from them by then.
        return match tokio::fs::read(folder(&state).join(id)).await {
            Ok(bytes) => ([(header::CONTENT_TYPE, mime.as_str()), (header::CACHE_CONTROL, "public, max-age=86400")], bytes).into_response(),
            Err(_) => missing(),
        };
    }
    let site = site(&headers).unwrap_or_default();
    let chart = row.get::<_, Option<String>>(2).zip(row.get::<_, Option<String>>(3));
    ([(header::CACHE_CONTROL, "no-cache")], Html(page(&site, id, &name, ending(&mime), chart.as_ref().map(|(m, t)| (m.as_str(), t.as_str()))))).into_response()
}

const STYLE: &str = "*{box-sizing:border-box}body{margin:0;height:100vh;height:100dvh;display:flex;flex-direction:column;background:#050605;color:#dfe6e0;font:13px/1.4 ui-monospace,'Cascadia Mono',Menlo,Consolas,monospace}\
header{flex:none;display:flex;align-items:center;gap:8px;padding:8px 16px;background:#0d100e;border-bottom:1px solid #232823}a{color:inherit;text-decoration:none}\
.home{display:flex;align-items:center;gap:8px;margin-right:auto}.home img{display:block;height:26px}.home span{display:grid;gap:4px}.home b,.home i{display:block;text-box:trim-both cap alphabetic;line-height:1}.home b{font-size:13px;letter-spacing:.12em}.home i{font-style:normal;font-size:8px;letter-spacing:.33em;opacity:.75}\
.copy,.open{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:34px;padding:0 14px;border:0;font:inherit;font-weight:600;white-space:nowrap;cursor:pointer}.copy span,.open span,h1{text-box:trim-both cap alphabetic;line-height:1}.copy svg,.open svg{flex:none;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}\
.copy{min-width:122px;background:none;color:#dfe6e0}.copy:hover{background:#1a1f1b}.copy.done{color:#aafd35}.open{background:#aafd35;color:#0d100e}.open:hover{background:#bfff63}:focus-visible{outline:2px solid #aafd35;outline-offset:2px}\
main{flex:1;min-height:0;display:flex;overflow:auto}.pic{display:block;margin:auto;padding:0;border:0;background:none;cursor:zoom-in}.pic img{display:block;max-width:100vw;max-height:calc(100vh - 87px);max-height:calc(100dvh - 87px)}.full .pic{cursor:zoom-out}.full .pic img{max-width:none;max-height:none}\
footer{flex:none;display:flex;align-items:center;justify-content:center;height:36px;padding:0 16px;border-top:1px solid #232823}h1{margin:0;font-size:12px;font-weight:400;color:#9aa39c;overflow:hidden;overflow-clip-margin:4px;overflow:clip;text-overflow:ellipsis;white-space:nowrap}.gone{margin:auto}\
@media(max-width:480px){header{padding:8px 10px;gap:4px}.copy{min-width:40px;padding:0 10px}.copy span{display:none}.open{padding:0 12px}}";

const HOME: &str = r#"<a class="home" href="/" aria-label="Tradoor Terminal"><img src="/mark.svg" alt=""><span><b>TRADOOR</b><i>TERMINAL</i></span></a>"#;

fn head(title: &str, tags: &str) -> String {
    format!(r#"<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>{title}</title>{tags}<link rel="icon" href="/favicon.svg"><style>{STYLE}</style>"#)
}

fn page(site: &str, id: &str, name: &str, ending: &str, chart: Option<(&str, &str)>) -> String {
    let name = escape(name);
    let image = format!("/share/{id}.{ending}");
    let tags = format!(
        r#"<meta property="og:type" content="article"><meta property="og:site_name" content="Tradoor Terminal"><meta property="og:title" content="{name}"><meta property="og:description" content="A chart from Tradoor Terminal"><meta property="og:url" content="{site}/share/{id}"><meta property="og:image" content="{site}{image}"><meta property="og:image:alt" content="{name}"><meta name="twitter:card" content="summary_large_image">"#,
        site = escape(site)
    );
    // The market as a link carries it: its only sign outside a query's own is the colon, which may stand there.
    let to = chart.map_or("/".into(), |(market, tf)| format!("/?market={}&amp;tf={tf}", escape(market)));
    format!(
        r#"{head}<header>{HOME}<button class="copy" type="button" aria-label="Copy link"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3.2-3.2a4.5 4.5 0 0 0-6.4-6.4l-1.1 1.1M14 10a4.5 4.5 0 0 0-6.4 0l-3.2 3.2a4.5 4.5 0 0 0 6.4 6.4l1.1-1.1"/></svg><span>Copy link</span></button><a class="open" href="{to}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4v3m0 8v5M17 4v5m0 7v4M4.5 7h5v8h-5zM14.5 9h5v7h-5z"/></svg><span>Launch terminal</span></a></header><main><button class="pic" type="button" aria-label="Show the picture full size"><img src="{image}" alt="{name}"></button></main><footer><h1>{name}</h1></footer><script src="/shared.js" defer></script></html>"#,
        head = head(&format!("{name} · Tradoor Terminal"), &tags)
    )
}

fn missing() -> Response {
    let body = format!(r#"{}<header>{HOME}<a class="open" href="/"><span>Launch terminal</span></a></header><main><h1 class="gone">This picture is no longer here</h1></main></html>"#, head("No such picture · Tradoor Terminal", ""));
    (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")], Html(body)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_the_page_draws_is_kept() {
        assert_eq!(picture_type(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(picture_type(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        for no in [&b"<svg xmlns"[..], b"<!doctype html>", b"GIF89a", b"RIFF....WEBP", b""] {
            assert_eq!(picture_type(no), None);
        }
        assert_eq!((ending("image/png"), ending("image/jpeg")), ("png", "jpg"));
    }

    #[test]
    fn an_id_is_its_own_shape_and_never_a_path() {
        let id = new_id();
        assert!(valid_id(&id), "{id}");
        assert_ne!(id, new_id());
        for no in ["", "abc", "../../etc12", "ABCDEFGHJK", "abcdefghi/", "abcdefghijk"] {
            assert!(!valid_id(no), "{no}");
        }
        assert_eq!(asked("abcdefghij"), Some(("abcdefghij", false)));
        assert_eq!(asked("abcdefghij.jpg"), Some(("abcdefghij", true)));
        assert!(asked("abcdefghij.svg").is_none() && asked("abcdefghij.jpg.jpg").is_none());
    }

    #[test]
    fn a_name_is_a_line_and_stays_text_on_the_page() {
        assert_eq!(checked("  BTCUSDT 15m\n · Binance  Perp ").unwrap(), "BTCUSDT 15m · Binance Perp");
        assert!(checked(" \n ").is_err() && checked(&"x".repeat(81)).is_err());
        let html = page("https://x.example", "abcdefghij", "\"><script>alert(1)</script>", "png", None);
        assert!(!html.contains("<script>") && html.matches("<script").count() == 1, "{html}");
        assert!(html.contains("&quot;&gt;&lt;script&gt;"));
    }

    #[test]
    fn a_page_carries_what_a_preview_reads_and_the_chart_it_is_of() {
        let html = page("https://x.example", "abcdefghij", "BTCUSDT 15m", "jpg", Some(("binance-perp:BTCUSDT", "15m")));
        assert!(html.contains(r#"<meta property="og:image" content="https://x.example/share/abcdefghij.jpg">"#));
        assert!(html.contains(r#"<meta name="twitter:card" content="summary_large_image">"#));
        assert!(html.contains(r#"href="/?market=binance-perp:BTCUSDT&amp;tf=15m""#));
        // Nothing on the page leads to the bare picture, which has no way on to the terminal.
        assert!(!html.contains(r#"href="/share/"#), "{html}");
    }

    #[test]
    fn a_chart_is_a_market_and_a_timeframe_or_none() {
        let of = |market: &str, tf: &str| chart(&Shown { name: String::new(), market: Some(market.into()), tf: Some(tf.into()) }).is_some();
        assert!(of("binance-perp:BTCUSDT", "15m") && of("binance-perp:BTCUSDT", "100T"));
        assert!(!of("binance-perp:BTCUSDT", "15m&x=1") && !of("nowhere", "15m") && !of("binance-perp:BTCUSDT", ""));
    }

    #[test]
    fn the_site_is_the_host_asked_for() {
        let of = |host: &str| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, host.parse().unwrap());
            site(&h)
        };
        assert_eq!(of("tradoorterminal.com").as_deref(), Some("https://tradoorterminal.com"));
        assert_eq!(of("127.0.0.1:8080").as_deref(), Some("http://127.0.0.1:8080"));
        assert_eq!(of("a\"><script>"), None);
    }
}
