# Candle to Candle indicator execution ledger

Plan: `2026-12-25-candle-to-candle-structure-indicator.md`

## Decisions

- Ruling: use bounded left/right pivot windows as the source's swing detector — the channel materials do not specify an exact machine pivot algorithm — cost if wrong: some chart swings may appear later or differently than a human reading the examples.
- Ruling: call the most recent confirmed pivot an internal proxy and require an opposing-swing close before an external level becomes valid — this keeps the label gate separate from the pivot detector — cost if wrong: the simplified hierarchy can still differ from the channel's visual judgment.
- Ruling: calculate context/setup from the prior completed higher-timeframe candle at UTC boundaries — the runtime provides higher-timeframe OHLCV rather than higher-timeframe pivots — cost if wrong: a missing chart bar inside a source candle can make its aggregate incomplete. The table and README disclose that gap coverage is not checked.
- Ruling: show IDM as an `IDM proxy` using the latest opposing pivot — the source material explains setup sequencing but does not give a universal exact IDM algorithm — cost if wrong: the proxy can differ from the channel's intended inducement level.
- Ruling: classify OHLC body evidence by whether open and close straddle the level, and show close-beyond separately when the close ends outside — OHLC does not reveal the intrabar path — cost if wrong: “body break” can be interpreted more broadly by the channel.
- Review ruling: keep the weekly key `floor((time - 345600000) / 604800000)` — the epoch is Thursday and Frost's `week_index` subtracts the same four-day offset before rounding, so this boundary is Monday UTC — cost if wrong: a weekly context could sample a candle one day early. Verified against `crates/core/src/time.rs` and the `Period::Weeks` implementation in `crates/frost-script/src/run.rs`.

## Task record

- Task 1: complete. Focused tests cover initial WAIT, opposing-level validation, external and internal evidence, and visible range levels.
- Task 2: complete. M5 fixture runs separate 4h context and 1h setup calls; mutating the newest forming bar leaves the table unchanged.
- Task 3: complete. Tests cover conservative ambiguity, fixed heuristic selection, possible-shift default, immediate CHOCH switch, and minor CHOCH preserving bias.
- Task 4: complete. Registered in Rust source lookup, server showcase and web picker; documented in the Frost README.

## Verification

- Baseline before source changes: `cargo test --locked -p tradoor-frost-script` passed 81 tests.
- Focused CTC tests: pass (latest count recorded after the final full-suite run).
- Final review found stale event text and missing lower-timeframe suppression. Both are fixed; a new test showed the stale event failure before the reset and passes afterward, and another test verifies a 1h setup layer is suppressed on a 4h chart.
- Full Frost suite: `cargo test --locked -p tradoor-frost-script` passed 90 tests.
- Server registry: `cargo test --locked -p tradoor-server every_one_of_tradoors_own_is_listed_with_its_timeframe` passed.
- Web: `npm run check` and `npm run build` passed. Vite reported the existing large-chunk advisory; build completed successfully.
- Docker: manually built and loaded `tradoor:ctcstructure-20261225` for `linux/amd64`; no CI was used.
- VPS: backed up `/opt/tradoor/compose.yml` to `compose.yml.before-ctcstructure-20261225`, changed only server/recorder image refs, then ran `docker compose config --quiet` and `docker compose up -d server recorder`. Both containers are running; PostgreSQL stayed running and healthy. Public `/api/health` returned `{"db":true,"local":true,"ok":true}`. No migrations were pending.
- `git diff --check`: clean.

## Follow-up: stale candidate swing display

- User identified candidate lows that were too low to trust. The source confirmed the cause: in the default wait mode, the first same-side pivot price stayed in `candidateLow`/`candidateHigh`, while subsequent pivots only increased a counter. The ambiguity status was delayed until a later break condition.
- Regression test was observed failing before the fix (`Not established` with a stale numeric candidate). The corrected behavior enters `WAIT · swing role ambiguous` when a second same-side pivot competes and displays the candidate count instead of the first price. A fixed heuristic still displays its selected price.
- Follow-up verification: Frost suite passed 91 tests; server showcase registry passed; web type-check and build passed. The Vite large-chunk advisory remains.
- The user asked to skip Chrome verification for this follow-up. Manual deployment loaded `tradoor:ctcstructure-ambiguity-20261225` on the VPS and recreated server/recorder; both report running, PostgreSQL is healthy, and public `/api/health` returned `{"db":true,"local":true,"ok":true}`. The deployed formula source asset contains `Candidate low role ambiguous`. No CI or browser test was used.

Final review: independent review findings were handled. A stale event label was reset per completed source candle and covered by a regression test (verified failing before the fix); invalid lower/equal timeframe layers are suppressed and covered by a test. The weekly boundary finding was rejected after checking Tradoor's `week_index` implementation, which uses the same four-day subtraction and Monday UTC boundary.
