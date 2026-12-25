# Candle to Candle Structure Learning Indicator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans` to implement this plan task by task. Keep the checkbox steps current as work proceeds.

**Goal:** Add a Tradoor Frost overlay that helps a learner read the current market structure using the Candle to Candle channel’s terminology and examples while making inferred or uncertain labels visible.

**Architecture:** Add one built-in Frost source that calculates the chart timeframe’s structure and can display separate higher-timeframe context and setup states. Keep structure confirmation, break evidence, IDM/setup readiness, and the optional deterministic swing heuristic as separate states so a setup label cannot silently change the external structure. Register the source in the existing built-in source test and showcase timeframe map.

**Tech Stack:** Frost Script, Rust built-in script tests in `tradoor/crates/frost-script/src/tests.rs`, JSON showcase metadata.

**Spec:** The approved scope in this thread, plus `learning/candle-to-candle/cheat-sheet.md`, `learning/candle-to-candle/deep-dive.md`, `learning/candle-to-candle/curriculum.md`, `learning/candle-to-candle/replay-workbook.md`, and `learning/candle-to-candle/source-evidence.md` at the repository root.

## Global Constraints

- Use the channel’s terms `main`, `external`, `internal`, `pullback`, `valid high/low`, `BOS`, `CHOCH`, and `IDM` with their documented scope.
- Keep structure validation separate from the standard IDM setup gate.
- Treat each timeframe as its own structure. Never promote a lower-timeframe valid swing into a higher-timeframe valid swing.
- Default the structural reference to the chart timeframe. Make higher-timeframe context and setup timeframe choices explicit settings and label each timeframe beside its output.
- The external break confirmation default is a candle close beyond the level, as chosen by the user. Show wick sweep, body crossing, and close beyond as distinct observations. State in the script’s help text that the channel says “body break” but does not specify this exact candle geometry.
- Default swing-role handling to conservative ambiguity and `WAIT`. Offer a toggle for a deterministic heuristic that selects the highest confirmed swing in the current pullback for external continuation levels. Label that selection as an indicator heuristic, not a universal channel rule.
- After an external CHOCH, default to `possible shift — awaiting new structure`. Offer a toggle to switch bias immediately after the confirmed external break.
- Keep the indicator observational. It must not place orders or present a structural label as an entry signal or profitable trade claim.
- Follow the Frost Script language reference in `tradoor/web/public/frost-script-ai.txt`. Higher-timeframe reads support only OHLCV and are limited to eight distinct timeframe calls. Stay within the Frost source, drawing, input, and loop limits in `tradoor/crates/frost-script/src/lib.rs`.
- Do not change Pine support, strategy execution, alert infrastructure, or general Frost language/runtime behavior.

## Review Focus

- **First loaded bars do not contain enough swing history.** Show `WAIT · building reference structure` and omit valid-level/BOS/CHOCH claims until the required pivots exist. Test with fewer than the chosen pivot confirmation bars.
- **Two candidate swings can plausibly control the external range.** In the default mode, display `WAIT · swing role ambiguous`, report how many same-side swings compete, and suppress a single candidate price that could be mistaken for the current reference; never emit an external BOS, major CHOCH, or range update from the ambiguous selection. Test fixtures with competing candidate highs and lows before a break.
- **A wick, body crossing, and candle close disagree.** Display the observed category and confirm external breaks only on close beyond under the selected default. Test wick-only, body-cross-and-close-back, and close-beyond candles.
- **Context and setup timeframes differ.** Keep independent states and show each selected timeframe beside its status. Test chart M5 with context 4h and setup 1h, and compare the output after changing only the newest forming chart candle.
- **The realtime higher-timeframe candle is still forming.** Sample only the previous completed higher-timeframe candle at a UTC boundary. Frost does not expose full bucket coverage, so gaps inside an HTF candle remain a visible limitation.

---

### Task 1: Add the channel-aligned structure state machine

**Files:**
- Create: `tradoor/crates/frost-script/sources/ctcstructure.frost`
- Modify: `tradoor/crates/frost-script/src/tests.rs`
- Test: `tradoor/crates/frost-script/src/tests.rs`

**Interfaces:**
- Consumes: chart OHLC, Frost `state`, pivot functions, labels, lines, `table`, and the five user-selected settings defined in this task.
- Produces: one overlay source named `ctcstructure`; chart-timeframe outputs for external range, internal confirmed swings, candidate/valid swing status, break evidence, BOS/CHOCH class, and a compact current-condition table. Later tasks extend its inputs and table without changing its state meanings.

- [x] **Step 1: Register the source in the Rust test lookup and add a compile/describe test.** Added the source lookup and tested its overlay, non-strategy description and bounded settings.

- [x] **Step 2: Add a deterministic validation fixture.** Added explicit pivot prices where the candidate low remains pending until the completed close takes the opposing high, then the later external break is shown with its confirmation evidence.

- [x] **Step 3: Add a non-confirmation fixture.** The short-history fixture asserts `WAIT` before the pivot window completes; ambiguous candidates also remain in `WAIT` until the heuristic is chosen.

- [x] **Step 4: Implement chart-timeframe swing state.** Added bounded left/right settings and a sliding OHLC pivot window. A detected pivot remains a candidate; the opposing-swing close is required before it becomes an external valid level.

- [x] **Step 5: Implement candidate validation.** Candidate highs/lows retain the relevant prior opposing pivot. The valid boundary updates only after its take; a boundary remains visible as crossed after a later break.

- [x] **Step 6: Implement the bullish mirror as a practice hypothesis.** The detector mirrors its candidate logic and the visible method limits call the bullish mirror provisional.

- [x] **Step 7: Implement separate internal and external break observations.** The latest pivot is labeled an internal proxy; wick sweep, body cross with close back, body cross with close beyond, and gap close beyond are shown separately. External levels confirm on close beyond.

- [x] **Step 8: Classify confirmed breaks by direction and scope.** External continuation is BOS; external countertrend breaks are major CHOCH; internal countertrend breaks are minor CHOCH. Tests cover that minor CHOCH leaves the bias unchanged and the major CHOCH setting defaults to possible shift.

- [x] **Step 9: Render the current state and compact teaching cues.** Draw the active external high/low, mark broken levels, and show candidate prices plus internal proxy events in a compact two-column table with timeframe labels and WAIT guidance.

- [x] **Step 10: Run focused source tests.** The focused CTC source tests pass, including validation, ambiguity, transition, multi-timeframe and break-evidence cases.

### Task 2: Add multi-timeframe context and setup readiness

**Files:**
- Modify: `tradoor/crates/frost-script/sources/ctcstructure.frost`
- Modify: `tradoor/crates/frost-script/src/tests.rs`
- Test: `tradoor/crates/frost-script/src/tests.rs`

**Interfaces:**
- Consumes: chart-timeframe state machine and output meanings from Task 1; Frost higher-timeframe OHLCV calls, a UTC bucket change check, and `table`.
- Produces: separate optional context and setup timeframe states, with no cross-timeframe promotion. The setup layer outputs `IDM not formed`, `IDM waiting`, `IDM taken · look for POI`, or `OFF`, and never changes the external structure state.

- [x] **Step 1: Add timeframe settings and layer toggles.** Context and IDM/setup have independent toggles and timeframe choices, both off by default. The chart remains the reference; a layer is suppressed with a visible warning when its selected timeframe is equal to or below the chart.

- [x] **Step 2: Add a synthetic multi-timeframe fixture.** Added M5 bars with independently selected 4h context and 1h setup, and asserted both labels and IDM proxy output are present.

- [x] **Step 3: Build each selected timeframe’s state from its own OHLCV.** Each function call owns separate state, samples the previous completed OHLCV at its UTC duration boundary, and never imports another timeframe's labels.

- [x] **Step 4: Implement timeframe-specific IDM and setup gates.** Each setup call independently reports IDM proxy not formed, waiting or taken; the setup state does not feed the external structure state.

- [x] **Step 5: Add per-timeframe labels and compact status rows.** Context and setup rows include the selected timeframe and show `OFF` while disabled.

- [x] **Step 6: Add higher-timeframe boundary and independence tests.** The fixture changes only the newest chart candle to an extreme and asserts both timeframe states remain unchanged until it is completed.

- [x] **Step 7: Run focused source tests.** Focused tests pass for chart, 4h context and 1h setup outputs.

### Task 3: Add uncertainty and transition toggles

**Files:**
- Modify: `tradoor/crates/frost-script/sources/ctcstructure.frost`
- Modify: `tradoor/crates/frost-script/src/tests.rs`
- Test: `tradoor/crates/frost-script/src/tests.rs`

**Interfaces:**
- Consumes: candidate/level sets and break events from Tasks 1–2.
- Produces: a default ambiguity-aware mode, an optional fixed heuristic mode, and an optional immediate-bias-switch mode. The heuristic’s selected level is always called an indicator rule in visible text.

- [x] **Step 1: Add the swing-role mode setting.** WAIT is the default. Multiple same-side candidates retain an ambiguity state and prevent external promotion.

- [x] **Step 2: Implement the fixed external continuation heuristic.** The opt-in mode selects the highest high or lowest low across the candidate pullback; its label explicitly says it is an indicator heuristic.

- [x] **Step 3: Add ambiguity tests.** A two-high fixture verifies default WAIT and that the opt-in rule selects the higher candidate.

- [x] **Step 4: Add the CHOCH transition setting.** Possible shift is the default; the second option switches bias on a completed external CHOCH close.

- [x] **Step 5: Add transition tests.** Tests verify minor CHOCH never switches bias, while external CHOCH retains bearish bias by default and changes immediately when selected.

- [x] **Step 6: Run focused source tests.** Focused ambiguity and CHOCH transition tests pass.

### Task 4: Register the built-in and document its reading limits

**Files:**
- Modify: `tradoor/crates/frost-script/sources/showcase.json`
- Modify: `tradoor/crates/frost-script/src/tests.rs`
- Modify: `tradoor/crates/frost-script/README.md`
- Test: `tradoor/crates/frost-script/src/tests.rs`

**Interfaces:**
- Consumes: the complete `ctcstructure` settings and labels from Tasks 1–3.
- Produces: a selectable built-in showcase entry, an automated source/limit regression test, and user-facing documentation explaining the chart-timeframe reference and source-scoped assumptions.

- [x] **Step 1: Add the built-in to the showcase map.** Added `ctcstructure` with a 5m showcase preview. The source defaults its reference to the chart.

- [x] **Step 2: Add a full default-settings source test.** The 3,000-bar default fixture verifies overlay behavior, table presence and drawing limits.

- [x] **Step 3: Document what each label means.** Added README notes for proxy levels, candidate validation, BOS/minor/major CHOCH, IDM/setup, timeframe independence and source limits.

- [x] **Step 4: Document source boundaries in the indicator itself.** Visible table text explains the close-beyond convention, latest-pivot proxy, provisional bullish mirror and unchecked HTF gaps.

- [x] **Step 5: Run the focused and complete Frost test suite.** The complete Frost suite passes after the source was registered.

- [x] **Step 6: Verify the generated description and output limits.** Description and 3,000-bar output tests verify overlay/no strategy, settings count, table, drawings and default execution limits.

## Self-Review Notes

- **Coverage:** Tasks 1–4 cover structure hierarchy, candidate validation, external/internal break scope, BOS/CHOCH, IDM/setup separation, independent timeframe states, user-selected confirmation, ambiguity handling, CHOCH transition, visible caveats, built-in registration, and source tests.
- **Completeness:** Each implementation step names the file and behavior to change. The showcase preview uses the concrete `5m` timeframe accepted by the existing showcase map.
- **Type consistency:** Frost source remains the consumer-facing artifact. Rust tests resolve it by the `ctcstructure` name through `source(name)` and execute it through existing `run_source` helpers.
- **Review focus:** Each of the five high-risk cases in the Review Focus section has a named test in Tasks 1–3.

