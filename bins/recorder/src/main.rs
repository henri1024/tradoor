//! Keeps every tracked market's history current: once a day is closed its
//! minutes are stored, months and years roll up as they close, and the manifest
//! is rebuilt. A pass with nothing to do only stats files, so running it often
//! is cheap.
//!
//! `tradoor-recorder --check` lists the markets that are not kept current.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::Context;
use clap::Parser;
use tradoor_core::Interval;
use tradoor_ingest::{stale_markets, Config, Ingest, Stale};
use tradoor_store::{now_ms, DataDir, Db};
use tradoor_venues::binance;

#[derive(Parser)]
#[command(about = "Keep tracked markets' candle history up to date")]
struct Args {
    #[arg(long, env = "TRADOOR_DATA_DIR", default_value = "./data")]
    data_dir: PathBuf,
    #[arg(long, env = "DATABASE_URL")]
    database_url: String,
    /// Seconds between passes.
    #[arg(long, env = "TRADOOR_RECORDER_INTERVAL", default_value_t = 600)]
    interval: u64,
    #[arg(long, env = "BINANCE_SPOT_REST", default_value = binance::SPOT_REST)]
    binance_spot_rest: String,
    /// tradoor's market list, where exchanges' own names for markets are read
    /// (Deribit's BTC-PERPETUAL): the server's /api/catalog.
    #[arg(long, env = "TRADOOR_CATALOG_URL")]
    catalog: Option<String>,
    /// Run one pass and exit.
    #[arg(long)]
    once: bool,
    /// List every market that is not kept current and why, one a line, and
    /// exit: 1 if there are any. So too one whose backfill stored nothing.
    /// Reads only; no exchange is asked.
    #[arg(long)]
    check: bool,
}

/// The stored markets that are not current, by what the recorder is told to keep.
async fn stale(db: &Db, data: &DataDir) -> anyhow::Result<Vec<Stale>> {
    let tracked: Vec<_> = db.tracked_markets().await?.into_iter().map(|t| t.market).collect();
    Ok(stale_markets(data, &tracked, &db.failed_backfills().await?, now_ms())?)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_target(false).init();
    // This process's share of every exchange's allowance: see tradoor_limits.
    tradoor_limits::init(tradoor_limits::Role::Recorder);
    let args = Args::parse();
    let mut db = Db::connect(&args.database_url).await.context("connecting to Postgres")?;
    if args.check {
        let found = stale(&db, &DataDir::new(&args.data_dir)).await?;
        for s in &found {
            println!("{s}");
        }
        println!("{} markets not kept current", found.len());
        std::process::exit(i32::from(!found.is_empty()));
    }
    db.migrate().await?;
    let ingest = Ingest::new(DataDir::new(&args.data_dir), Config { binance_spot_rest: args.binance_spot_rest.clone(), catalog: args.catalog.clone(), ..Config::default() })?;

    // Docker stops the container with SIGTERM and kills it ten seconds later, so
    // stop at once, mid-pass too: files are written under a temporary name and
    // renamed, and the next start picks the pass up again.
    let passes = async {
        let mut told = 0;
        loop {
            for tracked in db.tracked_markets().await? {
                let id = db.start_run("recorder", Some(&tracked.market)).await?;
                let result = ingest.sync_market(&tracked.market, tracked.history_from, now_ms(), Some(&mut db)).await;
                let stats = result.as_ref().map(|s| serde_json::to_value(s).unwrap_or_default()).unwrap_or_default();
                // One market failing — an exchange down, a delisting — must not stop the rest.
                if let Err(e) = &result {
                    tracing::error!(market = %tracked.market, error = %e, "sync failed");
                }
                db.finish_run(id, result.is_ok(), stats, result.err().map(|e| e.to_string())).await?;
            }
            // Once a day: a market nobody handed over fails nothing here, it only
            // falls behind, and its chart with it (seven did, 2026-12-10).
            let today = Interval::D1.align(now_ms());
            if told != today {
                told = today;
                match stale(&db, ingest.data()).await {
                    Ok(found) => found.iter().for_each(|s| tracing::warn!("not current: {s}")),
                    Err(e) => tracing::warn!(error = %e, "could not check which markets are current"),
                }
            }
            if args.once {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_secs(args.interval)).await;
        }
    };
    tokio::select! {
        r = passes => r,
        _ = shutdown() => {
            tracing::info!("shutting down");
            Ok(())
        }
    }
}

/// SIGTERM (docker stop) or Ctrl+C.
async fn shutdown() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
