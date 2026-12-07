/**
 * Offline panelizer: same engine as the extension, driven from the shell.
 *
 *   npx tsx tools/panelize-cli.ts layout.json out/Panel.epcb2 [out/panel.svg]
 *
 * layout.json = PanelLayout + "boardFiles": { "<boardId>": "path/to/board.epcb2" }
 * Paths are relative to the layout file.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { loadBoard } from '../src/core/board';
import { buildPanelSource } from '../src/core/builder';
import { normalizeLayout } from '../src/core/config';
import { checkCopperClearance } from '../src/core/checks';
import { computePanel } from '../src/core/panel';
import { panelToSvg } from '../src/core/svg';

const [layoutPath, outPath, svgPath] = process.argv.slice(2);
if (!layoutPath || !outPath) {
	console.error('usage: panelize-cli <layout.json> <out.epcb2> [out.svg]');
	process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(layoutPath, 'utf8'));
const layout = normalizeLayout(raw);
const dir = path.dirname(layoutPath);
const boards = new Map();
for (const [id, file] of Object.entries(raw.boardFiles as Record<string, string>)) {
	const src = fs.readFileSync(path.resolve(dir, file), 'utf8');
	const b = loadBoard(id, path.basename(file, '.epcb2'), src);
	boards.set(id, b);
	const w = (b.bbox.maxX - b.bbox.minX) / 39.37007874;
	const h = (b.bbox.maxY - b.bbox.minY) / 39.37007874;
	console.log(`board ${id}: ${b.name} ${w.toFixed(2)}×${h.toFixed(2)} mm, ${b.region.length} region(s), ${b.region.reduce((n, p) => n + p.length - 1, 0)} hole(s), ${b.componentCount} components${b.warnings.length ? `, warnings: ${b.warnings.join('; ')}` : ''}`);
}
const t0 = Date.now();
const geo = computePanel(layout, boards);
checkCopperClearance(geo, layout);
for (const i of geo.issues) console.log(`[${i.level}] ${i.msg}`);
const res = buildPanelSource(geo, layout, { now: 1796200000000 });
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, res.source);
console.log(`wrote ${outPath}: ${res.stats.records} records, ${res.stats.components} components, ${res.stats.libraryDocs} library docs${res.stats.unknownTypes.length ? `, unknown types: ${res.stats.unknownTypes.join(',')}` : ''} (${Date.now() - t0} ms)`);
if (svgPath) {
	fs.writeFileSync(svgPath, panelToSvg(geo));
	console.log(`wrote ${svgPath}`);
}
