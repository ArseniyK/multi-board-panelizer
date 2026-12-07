# Panelizer for EasyEDA Pro

KiKit / KiKakuKa-style panelization of **multiple different boards** inside EasyEDA Pro.
Place boards on a canvas, let it generate tabs with mousebites, V-cuts, rails, fiducials and
tooling holes, then **Build** a native, editable panel PCB in the same project.

## Install

1. EasyEDA Pro → **Settings → Extensions → Extension Manager → Import** → choose
   `build/dist/panelizer_v0.1.3.eext`.
2. Enable it. A **Panelizer** menu appears on the Home and PCB screens → **Open Panelizer…**

(Requires EasyEDA Pro with extension API ≥ 3.2; uses `getDocumentSource` / `setDocumentSource`,
which EasyEDA marks as beta.)

## Using it

| Area | What it does |
| --- | --- |
| **Boards in project** (left) | Every PCB in the project. **+** adds one to the panel (reads its source on first use). **⟳** re-reads it after you edit the board; **⟳ all** re-reads every board in the panel. |
| **Canvas** | Drag boards (snaps to neighbours at the board spacing; Alt = free), wheel zoom, right/middle-drag pan, marquee select. **R / Shift+R** rotate, **Del**, **Ctrl+D** duplicate, arrows nudge (Shift = 0.1 mm), **L** lock, **F** fit, **Ctrl+Z / Ctrl+Shift+Z**. |
| **Rulers & guides** | mm rulers on top/left show the cursor and the selection extent. Drag out of the top ruler for a horizontal guide, out of the left ruler for a vertical one; drag a guide to move it (snaps to board edges/centres and the panel outline), drop it on a ruler or double-click it to delete. Guides are saved with the layout. |
| **Snap ▾** | Toggle snapping to the **outline gap** (pulls the real outlines, not bounding boxes, to exactly the board spacing — shows the live gap, red when below the fab minimum or overlapping), board edges & centres (incl. edge-to-edge at the spacing), guides and the grid (step 0.1–5 mm, **G** toggles). Alt while dragging = free. Also rulers on/off, orientation marks, panel centre lines, clear guides. |
| **Orientation marks** | ▲ arrow = the board's own "up", ◤ flag = its original top-left corner, so rotated copies are easy to tell apart. |
| **Grid…** | N×M array of one board, with gaps, rotation and "flip every other row/column". |
| **Auto-pack…** | MaxRects packing of board bounding boxes (optional 90° rotation). Locked boards stay put. |
| **Tabs** | Click any tab to select it: drag it along the edge (or onto another side), arrows nudge it, **Del** removes it, the Selection tab edits its width. Editing an auto tab switches only that board to **manual tabs** (its other tabs are frozen where they are); **Reset to auto** in the board's Selection panel goes back. Manual tabs belong to their board and follow it when it moves or rotates. A move/add that has nothing to connect to is refused. |
| **Selected tab** | Selection panel edits: centre X / Y (stays on its edge), width, direction (panel default / axis / perpendicular / custom angle), mousebites for this tab only (panel default / custom drill, pitch, offset, prolong / off = solid tab), Duplicate (copy further along the edge), Delete, Reset board to auto. |
| **Dragging a tab** | The tab slides along its board edge (preview drawn on the real, possibly curved edge) and snaps to guides, tabs on other boards (to line them up), the edge centre, the board ends (tab flush with the corner) and the grid — never onto a tab on the same edge. Dimension lines show the distance to the neighbouring tabs / board ends, the rulers mark the tab's extent, and the preview turns red when the tab could not reach anything or would overlap a tab. Pull it well away from the edge to move it to another side; Alt = no snapping. |
| **Tab tool (T)** | Click next to a board edge to add a tab, click a tab to remove it. |
| **V-cut tool (V)** | Click = horizontal cut, Shift+click = vertical; click a cut again to remove it. |
| **Suggest V-cuts** | Marks straight sides of rectangular boards as V-cut wherever a full-length line does not cross a board. |
| **Selection tab** | Position, rotation, lock, and **separation per side** (Auto tabs / Tabs / V-cut / None). |
| **Panel tab** | Spacing, **solid panel** mode (keep all material, route only a channel of *cut width* around each board; tabs become short bridges across the channel), frame (none / top+bottom rails / left+right rails / full frame), tabs, mousebites, tooling holes, fiducials, rail label, V-cut layer, net & designator renaming. |
| **Issues tab** | Live validation; click an issue to jump to it. **Check copper** adds copper-clearance checks. |
| **Build panel** | Creates (or rebuilds) a PCB named after the *PCB name* setting. Layouts auto-save per project; **Export / Import** saves them as JSON. |

### What the build produces

* Every board instance with all primitives (tracks, arcs, vias, pads, pours, silk, regions,
  components and their attributes) rotated / moved into place; ids are regenerated so
  instances never collide.
* Nets suffixed per instance (`GND_P1`, `GND_P2` …) so copies are not connected to each other;
  designators suffixed only when they clash (configurable).
* One merged **board outline** (boards ∪ frame ∪ tabs) on the Board Outline layer.
* Mousebites and tooling holes as non-plated holes (Multi-Layer circular fills, as EasyEDA's own
  stamp holes), fiducials as pads with a mask opening — 4 by default as JLCPCB asks (three corners, the
  fourth shifted 5 mm along the rail so the set stays asymmetric; 3 = classic L pattern) —
  (top, plus the same set on the bottom when
  any board has bottom-side parts — Panel → *Fiducial sides*: Auto / Top only / Top + bottom), label on top silk,
  V-cut lines + "V-CUT" text on the Document layer (EasyEDA's default V-cut layer; selectable).

### Tab direction

**Panel axis** (default) runs every tab along X / Y. **Perpendicular to edge** turns each tab so it
meets the board edge at 90° (KiKit style) — better on curved and diagonal edges, which then also
accept tabs. Each tab can override the panel setting in its inspector.

### Mousebite prolongation (default 0.5 mm)

Like KiKit's mousebite `prolong`: each hole row is extended past both sides of the tab and the
holes are spread along the whole prolonged cut, so the end holes cut through the mill-radius
fillets and no lip is left after breaking. Prolonged holes that would come too close to copper
are dropped automatically. 0 = holes only within the tab width.

### Rail cuts

Break rails / the frame into short pieces after depaneling: **Cut rails every … mm** adds evenly
spaced cuts across every rail (stepping around tooling holes and fiducials), and the **✂ Rail cut**
tool (C) adds a cut across the rail you click (click it again to remove). Cuts are mousebite rows
across the rail or V-cuts (V-cuts always run across the whole panel), per *Rail / frame cut type*.
Works with top/bottom rails, left/right rails, full frames and **solid panels**: there the
scrap sheet acts as the rail — spaced cuts run from each panel edge inward until they reach a
routing channel, and a click with the tool cuts across the scrap at that spot from channel to
channel (shorter direction; Shift = the other one).

**Minimum panel size.** Panel → Frame → *Min panel width / height* (default 70 × 70 mm,
JLCPCB's minimum for SMT assembly; 0 = off). If the panel is smaller, the rails that run across
the short direction get wider (fiducials and tooling holes stay at their distance from the panel
edge), and rails along it get longer. With no rails in that direction you get a warning instead.

**Copper pours.** Each board's pours are clipped to that board's own outline, pulled back by
*tab copper clearance* (0.3 mm): the panel outline has no edge where a tab joins a board, so
otherwise EasyEDA would pour ground into tabs, mousebites and rails. Pour fills (POURED) are
not copied — the build asks EasyEDA to rebuild all pours on the panel (or use Rebuild All Copper
Pours in the PCB editor if your version can't do it from an extension).

**DRC-safe holes.** Rail / frame cut rows stop 0.3 mm (JLCPCB minimum, *fab.minHoleGap*)
short of every outline, so EasyEDA's hole-to-outline DRC stays clean; the thin web left at
each end breaks with the rest of the row. Holes from different rows (two tabs or a tab and
a rail cut meeting) are also kept ≥ 0.3 mm apart edge to edge; duplicates are dropped and
reported in Issues. Mousebites on tabs are 0.6 mm holes at 0.95 mm pitch (0.35 mm webs),
inside JLCPCB's 0.35–0.4 mm recommendation.

**Moving rail cuts.** In Select or Rail cut mode, drag any rail cut line to slide
it along the rail (snaps to grid, guides, board edges and panel centre; Alt =
free). Click a cut in Select mode to select it: the inspector shows its
position (type an exact value) and a Delete button; arrow keys nudge it (Shift =
0.1 mm) and Del removes it. The evenly spaced cuts can be moved too: the first
time you move or delete one, all of them become individual cuts (spacing is set
to 0) so the rest stay where they were.

### Frame cuts

Like KiKit's `framing: frame; cuts: …`: with a full frame, **Frame cuts** (vertical / horizontal /
both) add break lines at the frame's inner corners so the rails can be snapped apart after
depaneling — either a row of mousebites across the rail or full-length V-cuts. Tooling holes move
into the corner squares when a cut would hit them.

### Mill radius (on by default, 1 mm)

Like KiKit's `--post 'millradius: 1mm'`: the outline is post-processed as if cut by a
2 mm router bit, so the inner corners where a tab meets a board, another board or the
frame/sheet get 1 mm fillets (and solid-panel channel ends become round). Unlike a global
pass, fillets are computed per tab against only what it touches, so the boards' own
outlines are never changed and narrow gaps are not filled. Set to 0 for sharp corners.
A warning is shown when the board spacing, gap to frame or cut width is narrower than the bit.

### Boards with several separate outlines (split into pieces)

If one EasyEDA PCB holds several separate boards (e.g. glasses arms, small
breakouts), select it and press **Split into pieces** in the Selection panel.
Each closed outline becomes its own item: drag, rotate, lock or tab it
independently. Parts, tracks and silkscreen follow the piece they sit on; the
few items that span two outlines go with the piece holding most of them (the
toast tells you how many). Duplicating split pieces makes a separate set, so
merging one set never pulls in the copies; layouts from older versions are
repaired the same way on Import. Pieces are labelled `#1…#n`; **Select all pieces** picks
the whole set and **Merge pieces back** returns them to one board, keeping the
selected piece where it is.

### Checks

Overlapping boards, a panel that falls apart into separate pieces, spacing below the fab minimum, boards/pieces with no tab (would fall out) or a
single tab, V-cuts crossing a board, parallel V-cuts closer than 2 mm, V-cut panel size outside
70×70…475×475 mm, mixed copper layer counts, and (Check copper) copper within the configured
clearance of mousebites or V-cuts. Auto tabs avoid steep edges and slide away from copper.

### JLCPCB defaults

5 mm rails, 2 mm tooling holes, 1 mm fiducials 3.85 mm from the panel edge with 2 mm mask
opening, 2 mm board spacing, 5 mm tabs with 0.6 mm holes at 0.95 mm pitch. All values are
editable in the Panel tab. Always run DRC and check the Gerber preview before ordering.

## Development

```
npm install
npm test            # engine tests against real boards in test/fixtures
npm run build       # → build/dist/panelizer_v0.1.3.eext
npx tsx tools/panelize-cli.ts test/layouts/rgb_shades.json out/Panel.epcb2 out/panel.svg
```

```
src/core/      pure TypeScript engine (no EasyEDA calls; runs in Node for tests/CLI)
  source.ts    .epcb2 / document-source records parser & writer
  geom.ts      transforms, EasyEDA path tokens (L / ARC / CIRCLE / R), polygon utils
  board.ts     board loading, outline extraction (chains segments, arcs, holes)
  panel.ts     placement, frame, tabs, mousebites, V-cuts, rails, substrate, validation
  checks.ts    copper clearance (tracks, vias, free pads, footprint pads)
  builder.ts   merged panel source (id remap, net/designator rename, panel features)
  ops.ts pack.ts  grid array, auto-pack, V-cut suggestion
src/ui/        IFrame editor (canvas view, inspector, EasyEDA bridge in eda.ts)
src/index.ts   extension host: menu commands
```

The IFrame bundle and CSS are inlined into `iframe/index.html` at build time.

### Known limitations (v0.1)

* Board flipping/mirroring is not supported (rotation only).
* Unknown primitive types (dimensions, images) are moved by their common coordinate fields and
  reported after the build: check them in the panel.
* Arcs in the merged outline are written as fine polylines.
* Merged BOM/CPL for assembly is not generated yet (designators are unique, so EasyEDA's own BOM
  export works on the panel).

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Arseniy Krasnov.
