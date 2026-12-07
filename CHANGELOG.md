# Changelog

## 0.1.3 — 2026-12-07

- Minimum panel size (default 70 × 70 mm, JLCPCB's assembly minimum): rails grow to reach it.
- Copper pours are clipped to their own board, 0.3 mm inside its edge, so no copper is poured
  into tabs, mousebites or rails; all pours are rebuilt on the panel after the build.
- Pour fills were placed at the wrong scale (EasyEDA stores them in 10 mil units); they are no
  longer copied but rebuilt.
- 4 fiducials by default (the 4th shifted so the pattern stays asymmetric); fiducials on the
  bottom side are added automatically when a board has bottom-side parts.
- Rail cut mousebite rows stop 0.3 mm short of every outline; holes from different rows are kept
  at least 0.3 mm apart and duplicates are removed (hole-to-hole / hole-to-outline DRC).
- Warning when the mousebite pitch leaves less than 0.3 mm between holes.
- Rail cuts can be dragged, selected, nudged and deleted; evenly spaced cuts turn into individual
  cuts on the first edit.
- Manual tabs take priority over automatic tabs of neighbouring boards.
- Toolbar wraps in narrow windows; the Snap menu stays on screen.
- Import repairs duplicated piece sets and duplicate ids from older layout files.
- Generic example boards and panels, extension icon and banner.

## 0.1.0

First version: multi-board placement with snapping, rulers and guides; grid array and
auto-pack; automatic and manual tabs with mousebites (prolong, mill radius, perpendicular or
custom angle, per-tab settings); V-cuts; rails, full frame with corner cuts and solid panels;
rail cuts; split boards with several outlines into pieces; fiducials, tooling holes and label;
live checks; build of a native panel PCB; layout export / import.
