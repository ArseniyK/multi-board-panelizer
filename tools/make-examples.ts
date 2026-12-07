import type { Board } from '../src/core/board';
import type { PanelLayout } from '../src/core/config';
/**
 * Generates the generic example boards in examples/boards/ (EasyEDA Pro .epcb2
 * documents) and the example panel layouts in examples/ (layout JSON you can
 * Import in the panelizer, plus an SVG / PNG preview of each).
 *
 *   npm run examples
 *
 * The boards are synthetic: outlines, a few tracks, vias, mounting holes and a
 * GND pour — enough to show what the panelizer does without any real design.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { loadBoard } from '../src/core/board';
import { buildPanelSource } from '../src/core/builder';
import { emptyLayout } from '../src/core/config';
import { mm } from '../src/core/geom';
import { addInstance, autoPack, gridArray, splitInstance, suggestVcuts } from '../src/core/ops';
import { computePanel } from '../src/core/panel';
import { panelToSvg } from '../src/core/svg';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, 'examples');
const boardDir = path.join(outDir, 'boards');

type Path = Array<number | string>;
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** Rounded rectangle (mm) as an EasyEDA path (mil), counter-clockwise. */
function roundedRect(x: number, y: number, w: number, h: number, r: number): Path {
	const p = (a: number, b: number) => [r4(mm(a)), r4(mm(b))];
	if (r <= 0)
		return [...p(x, y), 'L', ...p(x + w, y), ...p(x + w, y + h), ...p(x, y + h), ...p(x, y)];
	return [
		...p(x + r, y),
		'L',
		...p(x + w - r, y),
		'ARC',
		90,
		...p(x + w, y + r),
		'L',
		...p(x + w, y + h - r),
		'ARC',
		90,
		...p(x + w - r, y + h),
		'L',
		...p(x + r, y + h),
		'ARC',
		90,
		...p(x, y + h - r),
		'L',
		...p(x, y + r),
		'ARC',
		90,
		...p(x + r, y),
	];
}

function circle(cx: number, cy: number, r: number): Path {
	return [r4(mm(cx + r)), r4(mm(cy)), 'ARC', 180, r4(mm(cx - r)), r4(mm(cy)), 'ARC', 180, r4(mm(cx + r)), r4(mm(cy))];
}

function polygon(pts: Array<[number, number]>): Path {
	const out: Path = [r4(mm(pts[0][0])), r4(mm(pts[0][1])), 'L'];
	for (const [x, y] of [...pts.slice(1), pts[0]]) out.push(r4(mm(x)), r4(mm(y)));
	return out;
}

interface BoardSpec {
	file: string;
	title: string;
	outlines: Array<Path>;
	/** [x1, y1, x2, y2] in mm, top layer, net SIG. */
	tracks?: Array<[number, number, number, number]>;
	vias?: Array<[number, number]>;
	/** Non-plated mounting holes [x, y, diameter] (mm). */
	holes?: Array<[number, number, number]>;
	/** GND pour on the bottom layer [x, y, w, h] (mm). */
	pour?: [number, number, number, number];
}

const BOARDS: Array<BoardSpec> = [
	{
		file: 'sensor-30x20.epcb2',
		title: 'Sensor 30x20',
		outlines: [roundedRect(0, 0, 30, 20, 2)],
		tracks: [[5, 10, 25, 10], [5, 5, 15, 5], [15, 5, 20, 15]],
		vias: [[5, 10], [25, 10], [20, 15]],
		holes: [[3, 3, 2.2], [27, 17, 2.2]],
		pour: [-1, -1, 32, 22],
	},
	{
		file: 'disc-25.epcb2',
		title: 'Disc 25',
		outlines: [circle(12.5, 12.5, 12.5)],
		tracks: [[6, 12.5, 19, 12.5], [12.5, 6, 12.5, 19]],
		vias: [[6, 12.5], [19, 12.5]],
		pour: [-1, -1, 27, 27],
	},
	{
		file: 'bracket-40x30.epcb2',
		title: 'Bracket 40x30',
		outlines: [polygon([[0, 0], [40, 0], [40, 12], [16, 12], [16, 30], [0, 30]])],
		tracks: [[5, 5, 35, 5], [8, 5, 8, 25]],
		vias: [[35, 5], [8, 25]],
		holes: [[36, 8, 3.2], [4, 26, 3.2]],
		pour: [-1, -1, 42, 32],
	},
	{
		file: 'strip-60x12.epcb2',
		title: 'LED strip 60x12',
		outlines: [roundedRect(0, 0, 60, 12, 1)],
		tracks: [[3, 6, 57, 6]],
		vias: [[3, 6], [57, 6]],
		pour: [-1, -1, 62, 14],
	},
	{
		file: 'trio-keys.epcb2',
		title: 'Keys',
		// three separate outlines in one PCB: use "Split into pieces" to place them independently
		outlines: [roundedRect(0, 0, 18, 18, 1.5), roundedRect(24, 0, 18, 18, 1.5), roundedRect(48, 0, 18, 18, 1.5)],
		tracks: [[3, 9, 15, 9], [27, 9, 39, 9], [51, 9, 63, 9]],
		vias: [[3, 9], [15, 9], [27, 9], [39, 9], [51, 9], [63, 9]],
	},
];

/** Document header shared by all example boards: layers, rules, canvas (from an empty EasyEDA Pro PCB). */
function header(): Array<string> {
	const tpl = fs.readFileSync(path.join(root, 'examples/boards/_template.epcb2'), 'utf8').split('\n').filter(Boolean);
	return tpl;
}

function boardSource(b: BoardSpec, uuid: string): string {
	const lines = header().map(l => l.replace('"title":"TEMPLATE"', `"title":${JSON.stringify(b.title)}`).replace('"uuid":"0000000000000000"', `"uuid":"${uuid}"`));
	let n = 0;
	const id = (p: string) => `${p}${String(++n).padStart(4, '0')}`;
	const rec = (type: string, rid: string, body: object) => `${JSON.stringify({ type, ticket: n, id: rid })}||${JSON.stringify(body)}|`;
	for (const o of b.outlines)
		lines.push(rec('POLY', id('ol'), { partitionId: '', groupId: 0, netName: '', layerId: 11, width: 3.937, path: o, locked: false, zIndex: -1, polyType: 'NORMAL' }));
	lines.push(rec('NET', '["NET","SIG"]', { netType: null }), rec('NET', '["NET","GND"]', { netType: null }));
	for (const [x1, y1, x2, y2] of b.tracks ?? [])
		lines.push(rec('LINE', id('tr'), { partitionId: '', groupId: 0, netName: 'SIG', layerId: 1, startX: r4(mm(x1)), startY: r4(mm(y1)), endX: r4(mm(x2)), endY: r4(mm(y2)), width: 10, locked: false, zIndex: -1 }));
	for (const [x, y] of b.vias ?? [])
		lines.push(rec('VIA', id('vi'), { groupId: 0, netName: 'SIG', ruleName: '', centerX: r4(mm(x)), centerY: r4(mm(y)), holeDiameter: 12, viaDiameter: 24, viaType: 'NORMAL', topSolderExpansion: null, bottomSolderExpansion: null, locked: false, zIndex: 0 }));
	for (const [x, y, d] of b.holes ?? []) {
		const s = r4(mm(d));
		lines.push(rec('PAD', id('mh'), { groupId: 0, netName: '', layerId: 12, num: '', centerX: r4(mm(x)), centerY: r4(mm(y)), padAngle: 0, hole: { holeType: 'ROUND', width: s, height: s }, defaultPad: { padType: 'ELLIPSE', width: s, height: s, radius: 0 }, specialPad: [], padOffsetX: 0, padOffsetY: 0, relativeAngle: 0, plated: false, padType: 'NORMAL', topSolderExpansion: null, bottomSolderExpansion: null, topPasteExpansion: null, bottomPasteExpansion: null, locked: false, zIndex: 0, connectMode: null, spokeSpace: null, spokeWidth: null, spokeAngle: null, padLen: 0, partitionId: '' }));
	}
	if (b.pour) {
		const [x, y, w, h] = b.pour;
		lines.push(rec('POUR', id('po'), { partitionId: '', groupId: 0, netName: 'GND', layerId: 2, width: 0.2, name: 'GND', order: 1, path: [roundedRect(x, y, w, h, 0)], pourType: { pourType: 'SOLID', fineness: 7.874015748031496 }, keepIsland: false, locked: false, zIndex: -1 }));
	}
	return `${lines.join('\n')}\n`;
}

// --- boards ----------------------------------------------------------------
fs.mkdirSync(boardDir, { recursive: true });
BOARDS.forEach((b, k) => {
	const uuid = `e${String(k + 1).padStart(15, '0')}`;
	fs.writeFileSync(path.join(boardDir, b.file), boardSource(b, uuid));
	const parsed = loadBoard(b.file, b.title, fs.readFileSync(path.join(boardDir, b.file), 'utf8'));
	if (parsed.warnings.length)
		console.warn(`${b.file}: ${parsed.warnings.join('; ')}`);
	console.log(`board ${b.file}: ${parsed.region.length} outline(s)`);
});

// --- examples --------------------------------------------------------------
interface Example {
	file: string;
	name: string;
	/** board id -> board file */
	boards: Record<string, string>;
	setup: (layout: PanelLayout, boards: Map<string, Board>) => void;
}

const EXAMPLES: Array<Example> = [
	{
		file: '01-mixed-rails',
		name: 'Mixed boards on rails',
		boards: { sensor: 'sensor-30x20.epcb2', disc: 'disc-25.epcb2', bracket: 'bracket-40x30.epcb2', strip: 'strip-60x12.epcb2' },
		setup: (l, b) => {
			for (const id of ['sensor', 'sensor', 'disc', 'bracket', 'strip']) addInstance(l, b, id);
			autoPack(l, b, true);
		},
	},
	{
		file: '02-grid-vcut',
		name: 'V-scored 3 x 2 array',
		boards: { sensor: 'sensor-30x20.epcb2' },
		setup: (l, b) => {
			l.config.spacing = 0;
			l.config.mousebites.enabled = false;
			gridArray(l, b, 'sensor', 2, 3, { gapX: 0, gapY: 0 });
			for (const i of l.instances) i.sides = { top: 'vcut', bottom: 'vcut', left: 'vcut', right: 'vcut' };
			suggestVcuts(l, b);
		},
	},
	{
		file: '03-solid-panel',
		name: 'Solid panel, outlines routed out',
		boards: { disc: 'disc-25.epcb2', bracket: 'bracket-40x30.epcb2', sensor: 'sensor-30x20.epcb2' },
		setup: (l, b) => {
			l.config.frame.fill = true;
			for (const id of ['disc', 'disc', 'bracket', 'sensor']) addInstance(l, b, id);
			autoPack(l, b, true);
		},
	},
	{
		file: '04-split-pieces-frame',
		name: 'Split pieces in a full frame with corner cuts',
		boards: { trio: 'trio-keys.epcb2', strip: 'strip-60x12.epcb2' },
		setup: (l, b) => {
			l.config.frame.type = 'full';
			l.config.frame.cuts = 'both';
			const t = addInstance(l, b, 'trio');
			splitInstance(l, b, t.uid);
			addInstance(l, b, 'strip');
			autoPack(l, b, true);
		},
	},
	{
		file: '05-small-board-min-size',
		name: 'Single small board grown to 70 x 70 mm',
		boards: { disc: 'disc-25.epcb2' },
		setup: (l, b) => {
			gridArray(l, b, 'disc', 1, 2, { gapX: 2, gapY: 2 });
		},
	},
];

const render = process.argv.includes('--no-png') ? false : hasRsvg();
for (const ex of EXAMPLES) {
	const boards = new Map<string, Board>();
	for (const [id, f] of Object.entries(ex.boards))
		boards.set(id, loadBoard(id, BOARDS.find(x => x.file === f)!.title, fs.readFileSync(path.join(boardDir, f), 'utf8')));
	const layout = emptyLayout(ex.name);
	seedUids();
	ex.setup(layout, boards);
	const geo = computePanel(layout, boards);
	const json = {
		...layout,
		boardFiles: Object.fromEntries(Object.entries(ex.boards).map(([id, f]) => [id, `boards/${f}`])),
		boardNames: Object.fromEntries([...boards].map(([id, b]) => [id, b.name])),
	};
	fs.writeFileSync(path.join(outDir, `${ex.file}.json`), `${JSON.stringify(json, null, '\t')}\n`);
	buildPanelSource(geo, layout, { now: 0 });
	const svg = path.join(outDir, `${ex.file}.svg`);
	fs.writeFileSync(svg, panelToSvg(geo, { scale: 6 }));
	if (render)
		execFileSync('rsvg-convert', ['-o', svg.replace(/\.svg$/, '.png'), svg]);
	const errors = geo.issues.filter(i => i.level === 'error');
	const summary = geo.issues.find(i => i.msg.startsWith('Panel '))?.msg ?? '';
	console.log(`${ex.file}: ${summary}${errors.length ? ` — ${errors.length} error(s): ${errors.map(e => e.msg).join('; ')}` : ''}`);
	if (errors.length)
		process.exitCode = 1;
}

/** Deterministic ids, so regenerated example files only change when the layout does. */
function seedUids(): void {
	let n = 0;
	Math.random = () => {
		n = (n * 16807 + 12345) % 2147483647;
		return n / 2147483647;
	};
}

function hasRsvg(): boolean {
	try {
		execFileSync('rsvg-convert', ['--version'], { stdio: 'ignore' });
		return true;
	}
	catch {
		return false;
	}
}
