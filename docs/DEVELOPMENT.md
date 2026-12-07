# Development

Requires Node.js 20.17 or newer.

```sh
npm install
npm test             # engine + example tests (node:test)
npm run lint         # ESLint (@antfu/eslint-config, tabs, single quotes, semicolons)
npx tsc --noEmit     # type check
npm run build        # -> build/dist/multi-board-panelizer_vX.Y.Z.eext
npm run examples     # regenerate examples/ (boards, layouts, SVG + PNG previews)
npm run cli -- examples/01-mixed-rails.json out/Panel.epcb2 out/panel.svg
```

`npm run examples` writes PNG previews when `rsvg-convert` (librsvg) is installed.

## Layout

```
src/core/      engine: pure TypeScript, no EasyEDA calls, runs in Node for tests and the CLI
  source.ts    .epcb2 / document source records: parse, serialize
  geom.ts      transforms, EasyEDA path tokens (L / ARC / CIRCLE / R), polygon helpers
  board.ts     board loading, outline extraction, split pieces
  panel.ts     placement, frame / rails, tabs, mousebites, V-cuts, rail cuts, checks
  checks.ts    copper clearance checks
  builder.ts   panel source: id remapping, net / designator renaming, pours, panel features
  ops.ts       editing operations (grid, auto-pack, tabs, pieces, rail cuts)
  pack.ts      MaxRects packing
  offset.ts    Clipper-based offsets and booleans
  svg.ts       SVG preview (CLI, examples)
src/ui/        editor in an EasyEDA IFrame (canvas view, inspector, EasyEDA bridge in eda.ts)
src/index.ts   extension entry: menu commands
tools/         CLI and example generator
test/          engine.test.ts (needs private real-design fixtures, skipped without them),
               examples.test.ts (generic)
examples/      generic boards (boards/*.epcb2) and panel layouts (*.json) with previews
```

The editor bundle and its CSS are inlined into `iframe/index.html` at build time, so the
extension does not depend on how EasyEDA resolves IFrame resources.

## EasyEDA document format notes

- One record per line: `{"type","ticket","id"}||{body}|`; an empty body is a deleted record.
- A file holds library documents (symbols, devices, footprints) followed by the PCB document,
  each starting with a `DOCHEAD` record.
- Units are mil, y points up. Layers: 1 top, 2 bottom, 3 top silk, 11 board outline,
  12 multi-layer, 13 document.
- Path tokens: `x,y,"L",x,y…`, `"ARC",sweep,x,y` (positive sweep = counter-clockwise),
  `["CIRCLE",cx,cy,r]`, `["R",x,y,w,h,rot,radius]`.
- Board outlines are many separate `POLY` segments on layer 11 and are chained on load.
- Non-plated holes are `PAD` records on layer 12 with `plated: false`.
- Copper pour fills (`POURED`) are stored in units of 10 mil and are recomputed by EasyEDA; the
  builder does not copy them and asks EasyEDA to rebuild the pours instead.

## Releasing

1. Bump `version` in `extension.json` and `package.json`, add a `CHANGELOG.md` entry.
2. `npm test && npm run lint && npx tsc --noEmit && npm run build`.
3. Upload `build/dist/*.eext` on [jlcext.com](https://jlcext.com) → Extension Management.
