# 0021: App icons are generated in plain Node from one committed SVG

Status: accepted
Ticket: TB-037

## Context
The desktop installers, app windows and the web tab need the product mark as macOS `icns`, Windows `ico`, Linux and
window PNG, and a favicon. The mark must be drawn once, and the sized files must not drift from it. `pnpm check`
runs on the plain `node` CI image: it has no browser, no display and no Electron binary (installs run with
`--ignore-scripts`), so a drift test cannot rasterize there with Playwright or Electron. Nothing in the workspace
renders SVG in Node, and no dependency declares one.

## Decision
- `brand/logo.svg` (viewBox `0 0 100 100`) is the only drawing of the mark.
- `scripts/brand.mjs` (`pnpm brand`) reads it and writes the `icns`, `ico`, window PNG and favicon. The files are
  committed, so packaging and the web build need no generation step.
- The script rasterizes the SVG itself, in plain Node: a strict parser for a small subset (`rect` with `rx`, stroked
  `path` with `M L H V A` and relative forms, round caps and joins, `translate`, the three palette colours) and an
  anti-aliased distance-field renderer. Anything outside the subset is an error, not a silent mis-render. PNG goes
  through `node:zlib`; `icns` and `ico` are written by hand.
- A test in `pnpm test` renders the SVG again and compares every committed file pixel by pixel, naming any stale file.
- macOS gets the Big Sur margin (shape about 80% of the canvas); Windows, Linux and the favicon keep the draft inset.

## Consequences
- No new dependency, no native binary, same pixels on macOS and Linux. Generation and the drift test run anywhere
  Node runs.
- A logo using more of SVG (curves, gradients, text, fill paths) needs the renderer extended, or replaced by
  `@resvg/resvg-js` as a dev dependency: the change is one function, and the committed files make it invisible to
  packaging. Rollback: delete the icon entries in `electron-builder.yml` and the favicon link.
- No data, schema or migration. Local mode: only icons change. Hosted mode: the web build gains a favicon; no
  behaviour change. No security surface: the input is a tracked file, nothing is spawned or fetched.

## Alternatives
- `@resvg/resvg-js` dev dependency: full SVG and reference-quality output, but a native prebuilt package per OS for a
  logo of three shapes. Kept as the upgrade path.
- Playwright or Electron to rasterize: already installed, but `pnpm check` would need a browser or a display in the
  check job, and Chromium anti-aliasing differs by OS, so the drift test turns fuzzy.
- Let electron-builder convert one PNG at package time: no committed `icns`/`ico` to check, still needs a rasterizer
  for the PNG, and macOS needs its own margin.
- macOS `sips`/`iconutil`: macOS only; the drift test must run on Linux CI.
