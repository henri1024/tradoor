# Session Volume Profile Color and UTC Day Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Color the total-volume bars in the Session Volume + Delta Profile and add an optional full-day session that starts at midnight UTC.

**Architecture:** Reuse the indicator's existing Style tab and per-instance style storage to color the right-hand histogram. Add a UTC daily preset to the shared Rust session window resolver and expose it through the existing indicator catalog so fetches, rendering, and hover all use the same boundaries.

**Tech Stack:** Rust, WebAssembly, SolidJS, TypeScript, Deno.

**Spec:** [Feature requirements](#feature-requirements)

## Feature requirements

- The gray bars on the right of the session open in the screenshot are total volume. Give them a blue default and an editable **Total volume** swatch in the indicator's **Style** tab. Rows inside the value area use the full selected opacity and outside rows use half that opacity. The left histogram keeps the existing positive and negative delta colors.
- Add **Daily (UTC)** to **Inputs → Session**. It covers 00:00 UTC through the next midnight, with the end excluded. **Latest session** shows today's profile. **Recent sessions** uses the same historical lookback as the other presets and shows separate UTC days.
- Existing layouts keep their selected session. A newly added indicator still starts in New York unless the user has saved another default.

## Global Constraints

- Scope is the **Session Volume + Delta Profile** indicator on candle charts.
- Use session value `4` for Daily (UTC). Keep existing values `0` through `3` for New York, London, Asia, and Custom.
- Use the existing style storage, market data endpoint, and one-day request chunking. No workspace migration or new dependencies.
- Local verification uses the project's Rust 1.95 and Deno 2.9.8 toolchain from CI.

## Review Focus

1. Loading a saved chart with no session parameter or a Custom session must keep its selection. Task 2 pins the existing IDs.
2. The first instant of the next UTC day must start a new profile, and a request at that instant must not fetch yesterday's trades for today's profile. Task 2 checks both sides of midnight.
3. A daylight saving time transition must still yield consecutive 24-hour UTC windows. Task 2 checks recent sessions across a transition.
4. A custom translucent swatch must produce both value area opacities, including when only estimated volume is available. Task 1 renders a chart with candle history alone.
5. Editing the session changes the indicator ID. The picked color must follow the indicator. Task 1 checks the existing settings update path with the ID used by Task 2.

## File map

| File | Responsibility |
| --- | --- |
| `crates/render/src/chart.rs` | Read the color and draw the session histogram. Resolve the selected preset and use the shared windows for recorded data, rendering, and hover. |
| `crates/core/src/time.rs` | Define the named preset and generate its midnight UTC windows. |
| `crates/core/src/studies.rs` | Validate session setting values and label the legend. |
| `web/src/lib/study-schema.ts` | Register the color swatch and the session choice in the existing settings tabs. |
| `web/src/lib/study-schema.test.ts` | Cover the settings choices and style behavior. |

---

### Task 1: Color the total-volume bars

**Files:** Modify and test `crates/render/src/chart.rs` and `web/src/lib/study-schema.ts` with `web/src/lib/study-schema.test.ts`.

**Interfaces:** Consume `Styles::color(&self, owner: &str, plot: &str, default: Color) -> Color` and `studyPlots(id: string, lines: readonly StudyLine[]): StylePlot[]`. Register the per-instance plot key `volume`.

- [ ] **Write the renderer regression test** beside `hovering_a_session_volume_delta_profile_row_returns_its_values_and_coverage`.

```rust
#[test]
fn session_profile_uses_the_total_volume_swatch() {
    let mut c = chart();
    c.set_studies("sessionprofile");
    let now = candles(500).last().unwrap().open_time + HOUR;

    assert!(painted(c.render(now), Color::rgba(0x7fb2ff99)) > 0);
    c.set_styles("sessionprofile:0:0:0:70:30/volume=#9b47ce80,,");
    let ink = Color::rgba(0x9b47ce80);
    let frame = c.render(now);
    assert!(painted(frame, ink) > 0);
    assert!(painted(frame, ink.faded(128)) > 0);
}
```

- [ ] **Write the web regression test** in `study-schema.test.ts` and import `replaceStudy` from `./study-style.ts`.

```ts
Deno.test('the session profile volume swatch follows a change of session', () => {
  const from = 'sessionprofile:0:0:0:70:30';
  const to = 'sessionprofile:4:0:0:70:30';
  assertEquals(studyPlots(from, []), [
    { key: 'volume', label: 'Total volume', color: '#7fb2ff99', noToggle: true, noWidth: true },
  ]);
  const panel = { studies: from, hidden: '', studyStyles: { [from + '/volume']: '#9b47ce80,,' } };
  assertEquals(replaceStudy(panel, from, to).studyStyles, { [to + '/volume']: '#9b47ce80,,' });
});
```

- [ ] **Confirm red.** From the repo root, run `cargo test --locked -p tradoor-render session_profile_uses_the_total_volume_swatch`. From `web`, run `deno test src/lib/study-schema.test.ts --filter 'the session profile volume swatch'`. Expect no blue vertices and no style row respectively.

- [ ] **Implement the color.** In `paint_session_profile`, resolve the selected color before the loop, then replace the two volume color fields in `VolumeDeltaPaint` as shown.

```rust
let volume = self.styles.color(&study.id, "volume", Color::rgba(0x7fb2ff99));
```

```rust
vol_color: volume.faded(128),
va_vol_color: volume,
```

  Add this alongside the VPVR style rows in `studyPlots`. The existing settings component renders the swatch and saves its opacity.

```ts
if (kind === 'sessionprofile') out.push({ key: 'volume', label: 'Total volume', color: '#7fb2ff99', noToggle: true, noWidth: true });
```

- [ ] **Confirm green.** Repeat the two targeted commands and check both pass.
- [ ] **Commit Task 1.** Stage the three files above and commit with `feat: color session profile volume bars`.

### Task 2: Add Daily (UTC)

**Files:** Modify `crates/core/src/time.rs`, `crates/core/src/studies.rs`, `crates/render/src/chart.rs`, and `web/src/lib/study-schema.ts`. Add tests in `chart.rs` and `study-schema.test.ts`.

**Interfaces:** Extend `session_windows(preset: SessionPreset, custom: &[CustomSession], from: i64, to: i64) -> Vec<SessionWindow>` with `SessionPreset::DailyUtc`. The engine advertises `session` parameter values 0–4 to the web settings and uses the existing profile fetch and paint paths.

- [ ] **Write the chart regression tests** in the session profile tests in `chart.rs`.

```rust
#[test]
fn daily_session_profile_rolls_at_utc_midnight() {
    use tradoor_core::time::parse_iso;

    let mut c = chart();
    c.set_studies("sessionprofile:4:0:0:70:30");
    let study = c.studies.first().unwrap().clone();
    assert_eq!(study.label, "Session V+D · Daily (UTC)");
    let midnight = parse_iso("2026-03-08").unwrap();

    let before = c.session_windows_for(&study, midnight - 1);
    assert_eq!(before.len(), 1);
    assert_eq!((before[0].start, before[0].end), (midnight - DAY, midnight));
    let after = c.session_windows_for(&study, midnight);
    assert_eq!(after.len(), 1);
    assert_eq!((after[0].start, after[0].end, after[0].name), (midnight, midnight + DAY, "Daily (UTC)"));
    assert!(c.needed_profile_windows(midnight).is_empty());
    assert_eq!(c.needed_profile_windows(midnight + HOUR), vec![(midnight, midnight + HOUR)]);
}

#[test]
fn recent_daily_profiles_keep_consecutive_utc_days() {
    use tradoor_core::time::parse_iso;

    let mut c = chart();
    c.set_studies("sessionprofile:4:1:0:70:30");
    let midnight = parse_iso("2026-03-09").unwrap();
    let study = c.studies.first().unwrap();
    let windows = c.session_windows_for(study, midnight + HOUR);
    let dates: Vec<_> = windows.iter().rev().take(3).map(|w| (w.start, w.end)).collect();
    assert_eq!(dates, vec![(midnight, midnight + DAY), (midnight - DAY, midnight), (midnight - 2 * DAY, midnight - DAY)]);
}

#[test]
fn existing_session_profiles_keep_their_session() {
    let mut c = chart();
    for (id, expected) in [
        ("sessionprofile", "NY"),
        ("sessionprofile:0:0:0:70:30", "NY"),
        ("sessionprofile:1:0:0:70:30", "London"),
        ("sessionprofile:2:0:0:70:30", "Asia"),
        ("sessionprofile:3:0:0:70:30", "Custom"),
    ] {
        c.set_studies(id);
        assert_eq!(c.studies.first().unwrap().label, format!("Session V+D · {expected}"));
    }
}
```

- [ ] **Write the web settings regression test** in `study-schema.test.ts`.

```ts
Deno.test('the session profile lists Daily (UTC) at index four', () => {
  const session = param('session', 0, 0, 4);
  assertEquals(paramUi('sessionprofile', session).options, ['New York', 'London', 'Asia', 'Custom', 'Daily (UTC)']);
});
```

- [ ] **Confirm red.** Run `cargo test --locked -p tradoor-render daily_session_profile_rolls_at_utc_midnight` from the repo root and `deno test src/lib/study-schema.test.ts --filter 'the session profile lists Daily'` from `web`. Expect the engine to reject session value 4 and the web options to omit Daily (UTC).

- [ ] **Add the preset.** In `time.rs`, add `DailyUtc` to `SessionPreset` and add this match arm in `session_windows`.

```rust
SessionPreset::DailyUtc => push(0, 24 * 60, "Daily (UTC)", 0),
```

- [ ] **Connect the preset to the study.** In `studies.rs`, change the `SessionProfile` session parameter from `p("session", 0, 0, 3)` to `p("session", 0, 0, 4)`, add `4 Daily (UTC)` to its comment, and make the label branch:

```rust
if self.kind == StudyKind::SessionProfile {
    const NAMES: [&str; 5] = ["NY", "London", "Asia", "Custom", "Daily (UTC)"];
    return format!("{short} · {}", NAMES[self.param(0).min(4)]);
}
```

  In `chart.rs`, add this arm to the preset match in `session_windows_for`.

```rust
4 => SessionPreset::DailyUtc,
```

- [ ] **Expose the choice.** Replace the `session` entry under `PARAMS.sessionprofile` in `study-schema.ts`.

```ts
session: { label: 'Session', options: ['New York', 'London', 'Asia', 'Custom', 'Daily (UTC)'] },
```

- [ ] **Confirm green.** Run the commands below from the repo root.

```sh
cargo test --locked -p tradoor-render daily_
cargo test --locked -p tradoor-render existing_session_profiles_keep_their_session
(cd web && deno test src/lib/study-schema.test.ts src/engine/profile-refresh.test.ts)
```

- [ ] **Commit Task 2.** Stage the five files above and commit with `feat: add a UTC daily session to the volume profile`.

### Release verification

- [ ] Run the repo's build and size checks against the regenerated engine so the shipped web app and WASM advertise the same settings.

```sh
cargo test --workspace --exclude tradoor-wasm --locked
./scripts/build-wasm.sh
(cd web && deno install && deno task check && deno task test && deno task build && deno task size)
```

- [ ] On a local candle chart for a recorded market, add **Session Volume + Delta Profile**. Verify the volume histogram is blue on the right and delta uses its existing colors on the left. In **Style**, set **Total volume** to a noticeable color and confirm both value area shades update.
- [ ] In **Inputs**, switch to **Daily (UTC)** with **Latest session**. Confirm the chart header and legend identify the daily profile, its origin is midnight UTC, and a row hover still shows volume and coverage. With **Recent sessions**, scroll across midnight and verify consecutive daily profiles. Reload and confirm both the session and color persist.
