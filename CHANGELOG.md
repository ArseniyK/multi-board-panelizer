# Changelog

## 0.1.5 — 2026-12-08

- Tooling holes now follow JLCPCB's SMT spec: 1.152 mm non-plated holes with 0.148 mm solder
  mask expansion (new *Hole mask expansion* setting). JLCPCB did not accept the 2 mm holes as
  SMT tooling holes. Layouts saved with the old 2 mm default switch to 1.152 mm when opened.
- Warning when the tooling hole size is not one JLCPCB's SMT line recognises.
- No marketplace banner (the marketplace's default cover is used); the banner stays in the README.

## 0.1.4 — 2026-12-07

- Build safety: the panel is written only when its PCB is the active document in EasyEDA; if
  another tab takes the focus during the build, it is switched back once, otherwise the build
  stops without changing anything. Boards are read the same way, and a document that does not
  finish loading in time is an error.
- The panel PCB is remembered per project. A panel name that belongs to a board used in the panel
  is refused, and overwriting any other existing PCB asks first.
- A failed save after the build is reported.
- Board files: a later record of the same item replaces the earlier one and deleted items stay
  deleted.
- The layout is saved right after each edit and when the window is closed.
- Missing boards are named in the Issues tab; importing a layout with boards that are not in the
  project warns about them by name.
- Repository, homepage and issue links.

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
