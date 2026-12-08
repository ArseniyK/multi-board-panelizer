# Panelizer for EasyEDA Pro

![Panelizer](images/banner.jpg)

Put **several different boards** into one production panel without leaving EasyEDA Pro.
Place the boards from your project on a canvas, let Panelizer add tabs with mousebites,
V-cuts, rails or a frame, fiducials and tooling holes, then **Build** a native, editable
panel PCB in the same project. Defaults follow JLCPCB's panel rules.

It works like [KiKit](https://github.com/yaqwsx/KiKit) or KiKakuKa, but inside EasyEDA and with
a visual editor.

![Editor with mixed boards on rails](docs/gui-rails.jpg)

## Features

- **Any mix of boards** from the current project, any number of copies, any rotation.
- **Placement**: drag & drop with snapping (outline-to-outline at the board spacing, edges,
  centres, guides, grid), N × M arrays, automatic packing, rulers and guides.
- **Tabs with mousebites**: automatic tabs that avoid copper and steep edges, or place, move,
  resize and angle every tab yourself. KiKit-style *prolong* and *mill radius*.
- **V-cuts**: per board side, as cut lines across the panel, or suggested automatically.
- **Rails or frame**: top/bottom rails, left/right rails, a full frame with corner cuts, or a
  **solid panel** where only a channel around each board is routed out.
- **Rail cuts**: break rails into short pieces with mousebite rows or V-cuts; drag them where
  you want them.
- **Boards with several outlines** (for example glasses arms): split them into pieces and place
  each piece on its own.
- **Fiducials and tooling holes**: 4 fiducials in an asymmetric pattern, also on the bottom when
  your boards have parts there; tooling holes to JLCPCB's SMT spec (1.152 mm, non-plated,
  0.148 mm mask expansion).
- **JLCPCB rules**: 70 × 70 mm minimum panel size, 0.3 mm hole-to-hole and hole-to-outline gaps,
  board spacing, V-cut panel limits. Live checks in the Issues tab.
- **Native result**: the panel is an ordinary EasyEDA PCB with all parts, tracks, pours and
  silkscreen; nets are kept apart per copy (`GND_P1`, `GND_P2` …).

## Install

**From the Extensions Marketplace**: search for *Panelizer* on
[jlcext.com](https://jlcext.com) and install it.

**From a file**: download the `.eext` from the
[Releases](https://github.com/ArseniyK/multi-board-panelizer/releases) page, then in EasyEDA Pro open **Advanced → Extension Manager** (older versions:
**Settings → Extensions → Extension Manager…**), click **Import Extension** and pick
`multi-board-panelizer_vX.Y.Z.eext`. Updating: import the new file the same way.

Requires EasyEDA Pro with extension API 3.2 or newer.

## Quick start

1. Open the project that contains your boards (one PCB per board).
2. Menu **Panelizer → Open Panelizer…** (on the Home screen or in the PCB editor).
3. In **Boards in project** on the left, press **+** next to each board you want, as many
   times as you want copies.
4. Arrange them: drag on the canvas, or use **Auto-pack…** / **Grid…**.
5. Pick the frame in the **Panel** tab (rails top + bottom is the default) and check the
   **Issues** tab: it must show no errors.
6. Press **Build panel**. A new PCB named after *PCB name* is created (or updated) in the
   project and opened.
7. In the panel PCB, run **DRC** and look at the Gerber preview before ordering.

Your layout is saved with the project automatically; **Export** / **Import** save it as a file.

## Using the editor

### Boards

| Action | How |
| --- | --- |
| Add a board | **+** in the board list |
| Re-read a board after editing it | **⟳** next to the board, **⟳ all** for every board in the panel |
| Move | drag; arrows nudge 1 mm, Shift + arrows 0.1 mm |
| Rotate | **R** / **Shift+R**, or the Selection tab |
| Duplicate / delete | **Ctrl+D** / **Del** |
| Lock (Auto-pack leaves it alone) | **L** |
| Fit view / zoom / pan | **F** / wheel / right- or middle-drag |
| Undo / redo | **Ctrl+Z** / **Ctrl+Shift+Z** |
| Free move (no snapping) | hold **Alt** while dragging |

**Snap ▾** chooses what boards snap to: the real outline of the neighbours at exactly the board
spacing (the live gap is shown, red when too small), board edges and centres, guides and the
grid (**G** toggles). Drag out of a ruler to create a guide; drag it back to remove it.

The ▲ arrow on each board marks its own "up" and the corner flag its original top-left corner,
so rotated copies are easy to tell apart.

### Tabs

Tabs are created automatically on every side that faces a neighbour or the frame. Click a tab to
select it:

- drag it along the edge (it snaps to other tabs, the edge centre, the board ends and guides);
  pull it away from the edge to move it to another side;
- the **Selection** tab edits its position, width, direction (panel axis, perpendicular to the
  edge, or any angle) and its mousebites (panel default, custom, or none for a solid tab);
- **Duplicate** copies it further along the edge, **Del** removes it.

Editing a tab switches only that board to manual tabs; its other tabs stay where they are.
**Reset to auto** in the board's Selection panel goes back. The **Tab** tool (**T**) adds a tab
where you click.

Per board side you can choose *Auto tabs*, *Tabs*, *V-cut* or *None* in the Selection tab.

### V-cuts

Set a side to *V-cut*, use **Suggest V-cuts** for rectangular boards, or the **V-cut** tool
(**V**): click for a horizontal cut, Shift+click for a vertical one, click a cut to remove it.

![V-scored array](examples/02-grid-vcut.png)

### Frame, rails and solid panels

In the **Panel** tab, *Frame / rails* is one of none, rails top + bottom, rails left + right or
full frame. With a full frame, *Corner cuts* add break lines at the frame's inner corners.

**Solid panel** keeps all the material and routes only a channel (*Cut width*, 2 mm) around
each board; tabs become short bridges across the channel.

![Solid panel](docs/gui-solid.jpg)

### Rail cuts

*Cut rails every … mm* adds evenly spaced cuts across the rails (they step around tooling holes
and fiducials). The **✂ Rail cut** tool (**C**) adds a cut where you click. Drag any cut to move
it; click it to select it, then type an exact position or press **Del**. Cuts are mousebite
rows or V-cuts (*Rail / frame cut type*). Mousebite rows stop 0.3 mm short of the outline so
DRC stays clean.

### Boards with several outlines

If one PCB holds several separate boards, select it and press **Split into pieces**. Each
outline becomes its own item that you can move, rotate and tab on its own. Parts, tracks and
silkscreen go with the piece they sit on. **Merge pieces back** returns them to one board.

![Split pieces in a full frame](docs/gui-split.jpg)

## Panel settings

| Group | Settings (defaults) |
| --- | --- |
| Panel | PCB name, board spacing (2 mm) |
| Frame | solid panel, cut width (2 mm), frame type (rails top + bottom), rail width (5 mm), gap to frame, corner radius (1 mm), **min panel width / height (70 × 70 mm)**, corner cuts, rail cut spacing, rail cut type |
| Tabs | auto tabs, direction, width (5 mm), spacing (40 mm), min / max per side, max length (12 mm), avoid copper, mill radius (1 mm) |
| Mousebites | on, drill (0.6 mm), pitch (0.95 mm), offset into the board (0.25 mm), prolong (0.5 mm) |
| Tooling holes | 1.152 mm non-plated, 0.148 mm mask expansion (what JLCPCB's SMT line recognises), 2.5 mm from the edge, 5 mm from the ends |
| Fiducials | 1 mm pad, 2 mm opening, 3.85 mm from the edge, 4 per side, sides: auto / top / top + bottom |
| Label | rail text (defaults to the PCB name) |
| Output | V-cut layer, copper clearance for tabs and V-cuts, net and designator renaming |

If a panel is smaller than the minimum size, the rails that run across the short direction get
wider (fiducials and tooling holes keep their distance from the panel edge).

## What the build produces

- Every board copy with all its primitives (parts, tracks, vias, pads, pours, regions, silk),
  moved and rotated into place with fresh ids.
- Nets renamed per copy (`GND_P1`, `GND_P2` …) so copies are not connected to each other;
  designators renamed only when they clash.
- One board outline for the whole panel (boards, frame and tabs merged).
- Mousebites and tooling holes as non-plated holes, fiducials as pads with a mask opening, the
  label on the top silkscreen, V-cut lines on the Document layer.
- Copper pours are clipped to their own board (0.3 mm inside its edge) so no copper ends up in
  tabs or rails, and all pours are rebuilt on the panel. If your EasyEDA version cannot do this
  from an extension, the status line says so: run *Rebuild All Copper Pours* yourself.

Building again updates the same panel PCB.

## Checks

The Issues tab lists errors and warnings as you work; click one to jump to it:
overlapping boards, a panel that falls apart, boards with no tab or a single tab, spacing below
the fab minimum, V-cuts that cross a board, V-cut panels outside 70 × 70 … 475 × 475 mm,
mousebite pitch below the 0.3 mm hole gap, panels below the minimum size, mixed layer counts.
**Check copper** also looks for copper close to mousebites and V-cuts.

## Examples

The [examples](examples/) folder has generic boards and panel layouts, rendered here:

| | |
| --- | --- |
| ![Mixed boards on rails](examples/01-mixed-rails.png) | ![Solid panel](examples/03-solid-panel.png) |
| Mixed boards on rails | Solid panel |
| ![Split pieces](examples/04-split-pieces-frame.png) | ![Minimum size](examples/05-small-board-min-size.png) |
| Split pieces in a full frame with corner cuts | Small boards grown to 70 × 70 mm |

## Limitations

- Boards can be rotated but not mirrored.
- The merged outline uses fine line segments for arcs.
- No merged BOM / pick-and-place export yet; EasyEDA's own BOM export works on the panel because
  designators are unique.
- Uses EasyEDA's document source API, which EasyEDA marks as beta.

Always run DRC and check the Gerber preview before you order.

Found a bug or have an idea? [Open an issue](https://github.com/ArseniyK/multi-board-panelizer/issues).

## Development

Source: <https://github.com/ArseniyK/multi-board-panelizer>. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) for building and testing.

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Arseniy Krasnov.
