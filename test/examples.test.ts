/**
 * Checks on the generic example panels in examples/ (synthetic boards, no real
 * designs): every example builds without errors, the generated document is
 * consistent and the fab rules hold.
 */
import type { Board } from '../src/core/board';
import type { PanelLayout } from '../src/core/config';
import type { PanelGeometry } from '../src/core/panel';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadBoard } from '../src/core/board';
import { buildPanelSource } from '../src/core/builder';
import { normalizeLayout } from '../src/core/config';
import { distToBoundary, flattenFlatPath, mm, pointInMP } from '../src/core/geom';
import { mergePieces, moveTab } from '../src/core/ops';
import { computePanel } from '../src/core/panel';
import { findPcbDoc, liveRecs, parseRecords, parseSource, serializeRecs } from '../src/core/source';

const DIR = path.join(import.meta.dirname, '..', 'examples');
const EXAMPLES = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).sort();

function load(file: string): { layout: PanelLayout; boards: Map<string, Board>; geo: PanelGeometry } {
	const raw = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map<string, Board>();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>))
		boards.set(id, loadBoard(id, raw.boardNames?.[id] ?? id, fs.readFileSync(path.join(DIR, f), 'utf8')));
	return { layout, boards, geo: computePanel(layout, boards) };
}

test('there are example panels', () => {
	assert.ok(EXAMPLES.length >= 5, EXAMPLES.join(', '));
});

test('example boards round-trip and load', () => {
	const dir = path.join(DIR, 'boards');
	for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.epcb2') && !x.startsWith('_'))) {
		const src = fs.readFileSync(path.join(dir, f), 'utf8');
		const recs = parseRecords(src);
		assert.deepEqual(parseRecords(serializeRecs(recs)), recs, f);
		const b = loadBoard(f, f, src);
		assert.deepEqual(b.warnings, [], f);
		assert.ok(b.region.length >= 1, f);
	}
});

for (const file of EXAMPLES) {
	test(`${file}: no errors, consistent document`, () => {
		const { layout, geo } = load(file);
		assert.deepEqual(geo.issues.filter(i => i.level === 'error'), []);
		const size = [(geo.outer.maxX - geo.outer.minX) / mm(1), (geo.outer.maxY - geo.outer.minY) / mm(1)];
		assert.ok(size[0] >= 70 - 1e-6 && size[1] >= 70 - 1e-6, `JLCPCB minimum size: ${size}`);

		const res = buildPanelSource(geo, layout, { now: 1 });
		const recs = liveRecs(findPcbDoc(parseSource(res.source))!);
		const ids = recs.filter(r => typeof r.h.id === 'string' && !(r.h.id as string).startsWith('[') && !['META', 'CANVAS', 'ACTIVE_LAYER', 'RULE_TEMPLATE', 'D3_ATTRIBUTE', 'PREFERENCE', 'PANELIZE'].includes(r.h.type)).map(r => r.h.id as string);
		assert.deepEqual(ids.filter((id, k) => ids.indexOf(id) !== k), [], 'unique ids');
		const declared = new Set(recs.filter(r => r.h.type === 'NET').map(r => JSON.parse(r.h.id as string)[1]));
		for (const r of recs) {
			const n = r.b?.netName ?? r.b?.padNet;
			if (typeof n === 'string' && n)
				assert.ok(declared.has(n), `net ${n} of ${r.h.type} not declared`);
		}
		const outline = recs.filter(r => r.b?.layerId === 11 && r.h.type !== 'LAYER');
		assert.ok(outline.length >= 1 && outline.every(r => r.h.type === 'POLY'), 'only the panel outline on the outline layer');
		const npth = recs.filter(r => r.h.type === 'PAD' && r.b.plated === false);
		const boardHoles = [...geo.placed].reduce((n, p) => n + liveRecs(p.board.pcb).filter(r => r.h.type === 'PAD' && r.b?.plated === false).length, 0);
		assert.equal(npth.length, geo.holes.length + boardHoles, 'every drilled panel hole is a non-plated pad');
	});

	test(`${file}: holes >= 0.3 mm apart, rail cut holes >= 0.3 mm from outlines`, () => {
		const { geo } = load(file);
		const H = geo.holes;
		for (let i = 0; i < H.length; i++) {
			for (let j = i + 1; j < H.length; j++) {
				const gap = (Math.hypot(H[i].x - H[j].x, H[i].y - H[j].y) - (H[i].d + H[j].d) / 2) / mm(1);
				assert.ok(gap >= 0.3 - 1e-3, `holes ${gap.toFixed(3)} mm apart`);
			}
		}
		for (const h of H.filter(x => x.rail))
			assert.ok((distToBoundary(h.x, h.y, geo.substrate) - h.d / 2) / mm(1) >= 0.3 - 1e-3, 'rail cut hole too close to an outline');
	});

	test(`${file}: copper pours stay on their own board`, () => {
		const { layout, geo } = load(file);
		const recs = liveRecs(findPcbDoc(parseSource(buildPanelSource(geo, layout, { now: 1 }).source))!);
		const pours = recs.filter(r => r.h.type === 'POUR');
		for (const r of pours) {
			const pts = (r.b.path as Array<Array<number | string>>).flatMap(f => flattenFlatPath(f).flatMap(pc => pc.pts));
			const owner = geo.placed.find(p => pts.every(q => pointInMP(q.x, q.y, p.region)));
			assert.ok(owner, 'pour inside one board');
			for (const q of pts) assert.ok(distToBoundary(q.x, q.y, owner!.region) >= mm(0.3) - 1, 'pour at least 0.3 mm inside its board');
		}
	});
}

test('02-grid-vcut: V-cuts instead of tabs between the boards', () => {
	const { geo } = load('02-grid-vcut.json');
	assert.ok(geo.vcuts.length >= 3);
	assert.equal(geo.holes.filter(h => h.kind === 'mousebite').length, 0);
});

test('03-solid-panel: material kept, channels routed around the boards', () => {
	const { layout, geo } = load('03-solid-panel.json');
	assert.ok(layout.config.frame.fill);
	const area = (mp: Array<Array<Array<[number, number]>>>) => mp.reduce((s, poly) => s + poly.reduce((t, ring, k) => {
		let a = 0;
		for (let i = 0; i < ring.length; i++) a += ring[i][0] * ring[(i + 1) % ring.length][1] - ring[(i + 1) % ring.length][0] * ring[i][1];
		return t + (k ? -1 : 1) * Math.abs(a / 2);
	}, 0), 0);
	const outer = (geo.outer.maxX - geo.outer.minX) * (geo.outer.maxY - geo.outer.minY);
	assert.ok(area(geo.substrate) > 0.6 * outer, 'most of the sheet is kept');
});

test('04-split-pieces-frame: pieces move on their own, tabs editable, merge back', () => {
	const { layout, boards, geo } = load('04-split-pieces-frame.json');
	const pieces = layout.instances.filter(i => i.piece !== undefined);
	assert.equal(pieces.length, 3);
	assert.equal(new Set(pieces.map(p => p.group)).size, 1);
	// nudge every tab 0.5 mm along its edge: nearly all must be accepted
	let ok = 0;
	geo.tabs.forEach((t, k) => {
		const l = structuredClone(layout);
		const mt = moveTab(l, boards, geo, k, t.center.x / mm(1) - t.n.y * 0.5, t.center.y / mm(1) + t.n.x * 0.5);
		if (computePanel(l, boards).tabs.some(x => x.manualUid === mt?.uid))
			ok++;
	});
	assert.ok(ok >= geo.tabs.length - 1, `${ok}/${geo.tabs.length}`);
	const merged = mergePieces(layout, boards, pieces[0].group!, pieces[0].uid);
	assert.ok(merged && merged.piece === undefined);
	assert.equal(layout.instances.filter(i => i.boardId === pieces[0].boardId).length, 1);
});

test('05-small-board-min-size: rails grown to the 70 x 70 mm minimum', () => {
	const { geo } = load('05-small-board-min-size.json');
	assert.ok(geo.issues.some(i => /minimum panel size/.test(i.msg)));
	assert.equal(geo.fiducials.filter(f => f.layer === 1).length, 4);
});
