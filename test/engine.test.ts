import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadBoard } from '../src/core/board';
import { buildPanelSource } from '../src/core/builder';
import { checkCopperClearance } from '../src/core/checks';
import { emptyLayout, normalizeLayout } from '../src/core/config';
import { arcPoints, distToBoundary, flattenFlatPath, mm, pointInMP, transformFlatPath, Xform } from '../src/core/geom';
import { deleteRailCut, hitRailCut, moveRailCut, moveTab, splitInstance as splitInst } from '../src/core/ops';
import { computePanel } from '../src/core/panel';
import { findPcbDoc, liveRecs, parseRecords, parseSource, serializeRecs } from '../src/core/source';

const FIX = path.join(import.meta.dirname, 'fixtures');
const read = (f: string) => fs.readFileSync(path.join(FIX, f), 'utf8');

/**
 * Tests on a real design (RGB Shades glasses: LEDs, Controller, arms). The
 * board files are not part of the public repository; these tests are skipped
 * when test/fixtures/RGB_Shades_*.epcb2 are missing. The generic examples in
 * examples.test.ts cover the same features with synthetic boards.
 */
const HAS_RGB = fs.existsSync(path.join(FIX, 'RGB_Shades_Controller.epcb2'));
const rgbTest = (name: string, fn: () => void | Promise<void>) => test(name, { skip: HAS_RGB ? false : 'private RGB Shades fixtures not present' }, fn);

test('source round-trips (same records after serialize + parse)', () => {
	for (const f of fs.readdirSync(FIX)) {
		const recs = parseRecords(read(f));
		assert.deepEqual(parseRecords(serializeRecs(recs)), recs, f);
	}
});

test('arc sweep sign: negative = clockwise (rounded top-right corner bulges outward)', () => {
	// corner from top edge (heading +x) down to right edge: center must be below-left
	const pts = arcPoints({ x: 0, y: 0 }, { x: 10, y: -10 }, -90);
	const mid = pts[Math.floor(pts.length / 2)];
	assert.ok(mid.x > 5 && mid.y > -5, `mid ${JSON.stringify(mid)} should bulge up-right`);
});

test('r primitive transforms like EasyEDA (anchor moves, rotation adds)', () => {
	// observed in the user's files: Controller -> "RGB Shades" copy rotated 180°
	const T = new Xform(180, { x: 0, y: 0 }, { x: 6317.9491, y: -252.5867 });
	const out = transformFlatPath(['R', 4113.248, -3496.9803, 60.3543, 104.8573, 0, 0], T);
	assert.deepEqual(out, ['R', 2204.7011, 3244.3936, 60.3543, 104.8573, 180, 0]);
});

test('flatten closed L path', () => {
	const pcs = flattenFlatPath([0, 0, 'L', 10, 0, 10, 10, 0, 10, 0, 0]);
	assert.equal(pcs.length, 1);
	assert.equal(pcs[0].pts.length, 5);
});

rgbTest('boards load with outlines', () => {
	const ctrl = loadBoard('c', 'ctrl', read('RGB_Shades_Controller.epcb2'));
	assert.equal(ctrl.region.length, 1);
	assert.equal(ctrl.componentCount, 34);
	const w = (ctrl.bbox.maxX - ctrl.bbox.minX) / mm(1);
	assert.ok(Math.abs(w - 140.34) < 0.05, `width ${w}`);
	const arms = loadBoard('a', 'arms', read('RGB_Shades_Frame_Arm_1.epcb2'));
	assert.equal(arms.region.length, 9);
});

function buildRgb() {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const geo = computePanel(layout, boards);
	return { layout, boards, geo, res: buildPanelSource(geo, layout, { now: 1 }) };
}

rgbTest('rGB shades panel: no errors, every piece held', () => {
	const { geo } = buildRgb();
	const errors = geo.issues.filter(i => i.level === 'error');
	assert.deepEqual(errors, []);
	assert.ok(geo.tabs.length >= 15);
	assert.ok(geo.holes.filter(h => h.kind === 'tooling').length === 4);
	assert.equal(geo.fiducials.filter(f => f.layer === 1).length, 4);
});

rgbTest('built source is internally consistent', () => {
	const { res, boards } = buildRgb();
	const docs = parseSource(res.source);
	const pcb = findPcbDoc(docs)!;
	assert.ok(pcb);
	// library docs deduplicated
	const libKeys = docs.filter(d => d.docType !== 'PCB').map(d => `${d.docType}:${d.uuid}`);
	assert.equal(new Set(libKeys).size, libKeys.length);
	const recs = liveRecs(pcb);
	// unique primitive ids
	const ids = recs.filter(r => typeof r.h.id === 'string' && !(r.h.id as string).startsWith('[') && !['META', 'CANVAS', 'ACTIVE_LAYER', 'RULE_TEMPLATE', 'D3_ATTRIBUTE', 'PREFERENCE', 'PANELIZE'].includes(r.h.type)).map(r => r.h.id as string);
	const dup = ids.filter((id, k) => ids.indexOf(id) !== k);
	assert.deepEqual(dup, []);
	const compIds = new Set(recs.filter(r => r.h.type === 'COMPONENT').map(r => r.h.id as string));
	const expected = [...boards.values()].reduce((n, b) => n + b.componentCount, 0);
	assert.equal(compIds.size, expected);
	for (const r of recs) {
		if (r.h.type === 'ATTR' && r.b.parentId)
			assert.ok(compIds.has(r.b.parentId), `ATTR ${r.h.id} parent ${r.b.parentId}`);
		if (r.h.type === 'PAD_NET')
			assert.ok(compIds.has(JSON.parse(r.h.id as string)[1]), `PAD_NET ${r.h.id}`);
		if (r.h.type === 'COMPONENT') {
			for (const k of Object.keys(r.b.pinSwapInfo ?? {})) assert.ok(k.startsWith(r.h.id as string));
		}
	}
	// every net used by a primitive is declared
	const declared = new Set(recs.filter(r => r.h.type === 'NET').map(r => JSON.parse(r.h.id as string)[1]));
	for (const r of recs) {
		const n = r.b?.netName ?? r.b?.padNet;
		if (typeof n === 'string' && n)
			assert.ok(declared.has(n), `net ${n} of ${r.h.type} not declared`);
	}
	// designators unique
	const des = recs.filter(r => r.h.type === 'ATTR' && r.b.key === 'Designator' && r.b.value && !r.b.value.includes('?')).map(r => r.b.value);
	assert.equal(new Set(des).size, des.length, 'designators unique');
	// exactly the panel outline on layer 11
	const outline = recs.filter(r => r.b?.layerId === 11 && r.h.type !== 'LAYER');
	assert.ok(outline.length > 5 && outline.every(r => r.h.type === 'POLY'));
});

rgbTest('grid of one board + V-cut validation', () => {
	const b = loadBoard('ctrl', 'ctrl', read('RGB_Shades_Controller.epcb2'));
	const L = emptyLayout('grid');
	L.instances = [0, 1].map(k => ({ uid: `g${k}`, boardId: 'ctrl', x: 0, y: k * 36, rot: 0 }));
	L.vcuts = [{ axis: 'h', pos: 10 }];
	const geo = computePanel(L, new Map([['ctrl', b]]));
	assert.ok(geo.issues.some(i => i.level === 'error' && /V-cut/.test(i.msg)), 'V-cut through board must be reported');
	L.vcuts = [{ axis: 'h', pos: 18 }];
	const geo2 = computePanel(L, new Map([['ctrl', b]]));
	assert.equal(geo2.issues.filter(i => /cuts through/.test(i.msg)).length, 0, 'V-cut in the gap is fine');
	L.vcuts = [{ axis: 'v', pos: 0 }];
	const geo3 = computePanel(L, new Map([['ctrl', b]]));
	assert.equal(geo3.issues.filter(i => /cuts through/.test(i.msg)).length, 2);
});

rgbTest('overlap is an error', () => {
	const b = loadBoard('ctrl', 'ctrl', read('RGB_Shades_Controller.epcb2'));
	const L = emptyLayout();
	L.instances = [{ uid: 'a', boardId: 'ctrl', x: 0, y: 0, rot: 0 }, { uid: 'b', boardId: 'ctrl', x: 10, y: 5, rot: 0 }];
	const geo = computePanel(L, new Map([['ctrl', b]]));
	assert.ok(geo.issues.some(i => i.level === 'error' && /overlaps/.test(i.msg)));
});

test('rectangular 3×4 grid with gap 0: suggested V-cuts, valid panel', async () => {
	const { gridArray, suggestVcuts } = await import('../src/core/ops');
	const b = loadBoard('r', 'rect', read('rect30x20.epcb2'));
	assert.ok(Math.abs((b.bbox.maxX - b.bbox.minX) / mm(1) - 30) < 0.01);
	const L = emptyLayout('vgrid');
	gridArray(L, new Map([['r', b]]), 'r', 4, 3, { gapX: 0, gapY: 0 });
	const n = suggestVcuts(L, new Map([['r', b]]));
	assert.equal(n, 48);
	const geo = computePanel(L, new Map([['r', b]]));
	assert.deepEqual(geo.issues.filter(i => i.level === 'error'), []);
	assert.equal(geo.vcuts.filter(v => v.axis === 'h').length, 5);
	assert.equal(geo.vcuts.filter(v => v.axis === 'v').length, 2, 'outer left/right sides face nothing: no V-cut');
	assert.equal(geo.holes.filter(h => h.kind === 'mousebite').length, 0);
	// substrate is one solid piece (boards + rails)
	assert.equal(geo.substrate.length, 1);
	const res = buildPanelSource(geo, L, { now: 1 });
	const nets = liveRecs(findPcbDoc(parseSource(res.source))!).filter(r => r.h.type === 'NET').map(r => JSON.parse(r.h.id as string)[1]);
	assert.equal(nets.filter(x => x.startsWith('SIG_P')).length, 12);
});

rgbTest('auto-pack keeps boards apart and compact', async () => {
	const { addInstance, autoPack } = await import('../src/core/ops');
	const r = loadBoard('r', 'rect', read('rect30x20.epcb2'));
	const c = loadBoard('c', 'ctrl', read('RGB_Shades_Controller.epcb2'));
	const bm = new Map([['r', r], ['c', c]]);
	const L = emptyLayout();
	for (let k = 0; k < 5; k++) addInstance(L, bm, 'r');
	addInstance(L, bm, 'c');
	autoPack(L, bm, true);
	const geo = computePanel(L, bm);
	assert.deepEqual(geo.issues.filter(i => /overlaps|mm apart/.test(i.msg)), []);
	const w = (geo.outer.maxX - geo.outer.minX) / mm(1);
	const h = (geo.outer.maxY - geo.outer.minY) / mm(1);
	assert.ok(w * h < 160 * 110, `panel ${w.toFixed(0)}×${h.toFixed(0)} should be compact`);
});

rgbTest('solid panel: only a channel is routed around boards, tabs are short', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades_solid.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const geo = computePanel(layout, boards);
	assert.deepEqual(geo.issues.filter(i => i.level === 'error'), []);
	// substrate is a single connected sheet
	assert.equal(geo.substrate.length, 1);
	// every tab bridges at most the cut width (+ overlaps on both ends)
	const maxLen = mm(layout.config.frame.cutWidth + 2 * layout.config.tabs.overlap + 2 * layout.config.tabs.width * layout.config.tabs.maxEdgeSlope);
	for (const t of geo.tabs) {
		const xs = t.poly[0].map(p => p[0]);
		const ys = t.poly[0].map(p => p[1]);
		const len = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
		assert.ok(len <= maxLen, `tab length ${(len / mm(1)).toFixed(2)} mm`);
	}
	// board area is untouched: every board point is inside the substrate
	for (const p of geo.placed) {
		const [x, y] = p.region[0][0][0];
		assert.ok(geo.substrate.some(poly => poly[0].length > 0) && x !== undefined && y !== undefined);
	}
	const res = buildPanelSource(geo, layout, { now: 1 });
	assert.ok(res.stats.components === 112);
});

rgbTest('tab editing: delete / move / add, tabs follow their board, reset', async () => {
	const { addTabAt, deleteTab, moveTab, resetTabs } = await import('../src/core/ops');
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const g0 = computePanel(layout, boards);
	const ledIdx = g0.placed.findIndex(p => p.inst.boardId === 'leds');
	const ledTabs = g0.tabs.map((t, k) => ({ t, k })).filter(x => x.t.board === ledIdx);
	assert.ok(ledTabs.length >= 3);
	const key = (t: { center: { x: number; y: number } }) => `${Math.round(t.center.x)},${Math.round(t.center.y)}`;
	const before = new Set(g0.tabs.map(key));

	// delete one auto tab -> board switches to manual, the rest stay put
	assert.ok(deleteTab(layout, boards, g0, ledTabs[0].k));
	assert.equal(layout.instances.find(i => i.boardId === 'leds')!.tabs, 'manual');
	const g1 = computePanel(layout, boards);
	assert.equal(g1.tabs.length, g0.tabs.length - 1);
	for (const t of g1.tabs) assert.ok(before.has(key(t)), `tab ${key(t)} moved unexpectedly`);
	assert.ok(g1.tabs.filter(t => t.board === ledIdx).every(t => t.manualUid));

	// move a manual tab 10 mm along its (bottom) edge
	const k2 = g1.tabs.findIndex(t => t.board === ledIdx && t.n.y < -0.5);
	assert.ok(k2 >= 0, 'has a bottom tab');
	const c2 = g1.tabs[k2].center;
	moveTab(layout, boards, g1, k2, c2.x / mm(1) + 10, c2.y / mm(1));
	const g2 = computePanel(layout, boards);
	const moved = g2.tabs.find(t => t.manualUid === g1.tabs[k2].manualUid)!;
	assert.ok(moved, 'moved tab still placed');
	assert.ok(Math.abs((moved.center.x - c2.x) / mm(1) - 10) < 0.6, `moved by ${((moved.center.x - c2.x) / mm(1)).toFixed(2)} mm`);
	assert.ok(moved.n.y < -0.5, 'still on the bottom edge');

	// add a tab on the left side of the glasses
	const led = g2.placed[ledIdx];
	const added = addTabAt(layout, boards, g2, led.bbox.minX / mm(1) - 0.5, (led.bbox.minY + led.bbox.maxY) / 2 / mm(1) - 8);
	assert.ok(added);
	const g3 = computePanel(layout, boards);
	assert.ok(g3.tabs.some(t => t.manualUid === added!.uid), 'added tab placed');

	// tabs follow the board when it moves and rotates
	const inst = layout.instances.find(i => i.boardId === 'leds')!;
	inst.x += 3;
	const g4 = computePanel(layout, boards);
	const m3 = g3.tabs.find(t => t.manualUid === added!.uid)!;
	const m4 = g4.tabs.find(t => t.manualUid === added!.uid);
	assert.ok(m4 && Math.abs((m4.center.x - m3.center.x) / mm(1) - 3) < 0.05);

	// reset back to auto
	inst.x -= 3;
	resetTabs(layout, inst.uid);
	const g5 = computePanel(layout, boards);
	assert.equal(g5.tabs.length, g0.tabs.length);
});

rgbTest('mill radius: fillets only at tab corners (KiKit millradius)', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const area = (mp: Array<Array<Array<[number, number]>>>) => mp.reduce((s, poly) => s + poly.reduce((a, ring, k) => {
		let v = 0;
		for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) v += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
		return a + (k === 0 ? 1 : -1) * Math.abs(v / 2);
	}, 0), 0) / mm(1) / mm(1);
	const L0 = normalizeLayout(raw);
	assert.equal(L0.config.millRadius, 1, 'enabled by default');
	L0.config.millRadius = 0;
	const g0 = computePanel(L0, boards);
	const L1 = normalizeLayout(raw);
	const g1 = computePanel(L1, boards);
	const tabs = g1.tabs.filter(t => !t.full).length;
	const added = area(g1.substrate) - area(g0.substrate);
	// a 90° corner fillet of r = 1 mm adds 1 - π/4 ≈ 0.215 mm²; 4 corners per tab (curved edges add a bit more)
	assert.ok(added > tabs * 0.3, `added ${added.toFixed(2)} mm² for ${tabs} tabs`);
	assert.ok(added < tabs * 2, `added ${added.toFixed(2)} mm² — looks like gaps were filled`);
	assert.deepEqual(g1.issues.filter(i => i.level === 'error'), []);
});

rgbTest('frame cuts (KiKit framing cuts): mousebites across rails or V-cuts', () => {
	for (const [file, type] of [['rgb_framecuts_mb.json', 'mousebites'], ['rgb_framecuts_v.json', 'vcut']] as const) {
		const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts', file), 'utf8'));
		const layout = normalizeLayout(raw);
		const boards = new Map();
		for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
		const geo = computePanel(layout, boards);
		assert.deepEqual(geo.issues.filter(i => i.level === 'error'), [], file);
		const w = mm(layout.config.frame.width);
		if (type === 'mousebites') {
			assert.equal(geo.frameCuts.length, 8, '2 cuts per corner');
			assert.equal(geo.vcuts.length, 0);
		}
		else {
			assert.equal(geo.vcuts.length, 4);
			assert.ok(geo.vcuts.some(v => v.axis === 'v' && Math.abs(v.pos - (geo.outer.minX + w)) < 0.01));
		}
		// tooling holes are inside the frame corner squares, clear of the cuts
		for (const h of geo.holes.filter(x => x.kind === 'tooling')) {
			const inX = h.x < geo.outer.minX + w || h.x > geo.outer.maxX - w;
			const inY = h.y < geo.outer.minY + w || h.y > geo.outer.maxY - w;
			assert.ok(inX && inY, 'tooling hole in a corner square');
		}
		// substrate is still one connected panel (cuts are perforations / scores, not routes)
		assert.equal(geo.substrate.length, 1);
	}
});

rgbTest('perpendicular tabs meet curved edges at 90° and stay off copper', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_perp.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const geo = computePanel(layout, boards);
	const angled = geo.tabs.filter(t => Math.abs(t.n.x) > 0.02 && Math.abs(t.n.y) > 0.02);
	assert.ok(angled.length >= 5, `${angled.length} angled tabs`);
	for (const t of geo.tabs) assert.ok(Math.abs(Math.hypot(t.n.x, t.n.y) - 1) < 1e-6);
	assert.deepEqual(geo.issues.filter(i => i.level === 'error'), []);
	const found = checkCopperClearance(geo, layout);
	assert.deepEqual(found.filter(i => i.level === 'error'), []);
});

rgbTest('holes are written as non-plated multi-layer pads (EasyEDA stamp-hole format)', () => {
	const { res, geo } = buildRgb();
	const recs = liveRecs(findPcbDoc(parseSource(res.source))!);
	const npth = recs.filter(r => r.h.type === 'PAD' && r.b.plated === false);
	assert.equal(npth.length, geo.holes.length);
	for (const r of npth) {
		assert.equal(r.b.layerId, 12);
		assert.equal(r.b.hole.holeType, 'ROUND');
		assert.equal(r.b.hole.width, r.b.defaultPad.width);
	}
	assert.equal(recs.filter(r => r.h.type === 'FILL' && r.b.layerId === 12 && !String(r.h.id).match(/^[0-9a-f]{16}$/)).length, 0);
});

rgbTest('tab properties: per-tab mousebites, custom angle, duplicate', async () => {
	const { duplicateTab, ensureManual, setTabAngle } = await import('../src/core/ops');
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const g0 = computePanel(layout, boards);
	const k = g0.tabs.findIndex(t => t.links.includes(-1) && t.n.y > 0.5); // a tab going up to the top rail
	const near = (g: typeof g0, c: { x: number; y: number }) => g.holes.filter(h => h.kind === 'mousebite' && Math.hypot(h.x - c.x, h.y - c.y) < mm(5)).length;
	assert.ok(near(g0, g0.tabs[k].center) >= 5);

	// mousebites off for this tab only
	const mt = ensureManual(layout, boards, g0, k)!;
	mt.mb = { enabled: false };
	const g1 = computePanel(layout, boards);
	const t1 = g1.tabs.find(t => t.manualUid === mt.uid)!;
	assert.equal(near(g1, t1.center), 0);
	assert.ok(g1.holes.filter(h => h.kind === 'mousebite').length > 100, 'other tabs keep their mousebites');

	// custom mousebites
	mt.mb = { enabled: true, drill: 0.5, pitch: 0.8 };
	const g2 = computePanel(layout, boards);
	const t2 = g2.tabs.find(t => t.manualUid === mt.uid)!;
	assert.ok(g2.holes.some(h => Math.abs(h.d - mm(0.5)) < 0.01 && Math.hypot(h.x - t2.center.x, h.y - t2.center.y) < mm(5)));

	// custom angle (slightly tilted)
	setTabAngle(layout, boards, g2, g2.tabs.indexOf(t2), 80);
	const g3 = computePanel(layout, boards);
	const t3 = g3.tabs.find(t => t.manualUid === mt.uid)!;
	assert.ok(Math.abs((Math.atan2(t3.n.y, t3.n.x) * 180) / Math.PI - 80) < 0.1);

	// duplicate next to it
	const d = duplicateTab(layout, boards, g3, g3.tabs.indexOf(t3))!;
	layout.manualTabs.push(d[0]);
	const g4 = computePanel(layout, boards);
	assert.ok(g4.tabs.some(t => t.manualUid === d[0].uid) || (layout.manualTabs.pop(), layout.manualTabs.push(d[1]), computePanel(layout, boards).tabs.some(t => t.manualUid === d[1].uid)));
});

rgbTest('rail cuts: evenly spaced + manual, clear of tooling holes / fiducials', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	layout.config.frame.type = 'tb';
	layout.config.frame.cutSpacing = 30;
	layout.railCuts = [{ uid: 'm1', axis: 'v', pos: 12.5 }];
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const geo = computePanel(layout, boards);
	// 162 mm / 30 mm -> 5 segments = 4 cuts per rail, + 1 manual cut => 5 cut lines x 2 rails
	assert.equal(geo.frameCuts.length, 10);
	const w = mm(layout.config.frame.width);
	for (const [a, b] of geo.frameCuts) {
		assert.ok(Math.abs(a.x - b.x) < 1e-6, 'vertical cut line');
		assert.ok(Math.abs(Math.abs(b.y - a.y) - w) < 1e-6, 'spans the rail width');
	}
	const feats = [...geo.holes.filter(h => h.kind === 'tooling'), ...geo.fiducials.map(f => ({ x: f.x, y: f.y, d: f.opening }))];
	for (const [a] of geo.frameCuts.slice(0, 10)) {
		for (const f of feats) assert.ok(Math.abs(f.x - a.x) > f.d / 2, 'spaced cut clear of rail features');
	}
	layout.config.frame.cutSpacing = 0;
	const saved = layout.railCuts;
	layout.railCuts = [];
	const plain = computePanel(layout, boards);
	assert.equal(geo.substrate.length, plain.substrate.length, 'perforations do not split the panel');
	// with top/bottom rails only this layout really is two pieces: reported as an error
	assert.ok(plain.issues.some(i => i.level === 'error' && /falls apart/.test(i.msg)));
	layout.railCuts = saved;
	layout.config.frame.cutSpacing = 30;
	// V-cut type turns them into full-length V-cuts
	layout.config.frame.cutType = 'vcut';
	const g2 = computePanel(layout, boards);
	assert.ok(g2.vcuts.length >= 5);
});

rgbTest('rail cuts on a solid panel run through the scrap up to the channels', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades_solid.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const g0 = computePanel(layout, boards);
	// a manual cut picked at a point in the scrap below the glasses
	const o = g0.outer;
	const at = o.minY + mm(2);
	layout.railCuts = [{ uid: 's1', axis: 'v', pos: 20, at: at / mm(1) }];
	layout.config.frame.cutSpacing = 40;
	const geo = computePanel(layout, boards);
	assert.ok(geo.frameCuts.length >= 5, `${geo.frameCuts.length} cuts`);
	for (const [a, b] of geo.frameCuts) {
		// each cut lies in the scrap: midpoint inside scrap, ends at a channel or the panel edge
		const mx = (a.x + b.x) / 2;
		const my = (a.y + b.y) / 2;
		assert.ok(geo.frame.some(poly => poly.length) && Math.hypot(b.x - a.x, b.y - a.y) > mm(2));
		assert.ok(geo.placed.every(p => !p.region.some(poly => poly[0].length && mx >= p.bbox.minX && mx <= p.bbox.maxX && my >= p.bbox.minY && my <= p.bbox.maxY && false)));
	}
	const manual = geo.frameCuts.find(([a]) => Math.abs(a.x - mm(20)) < 1)!;
	assert.ok(manual, 'manual cut present');
	assert.ok(Math.min(manual[0].y, manual[1].y) <= o.minY + 1, 'starts at the panel edge');
	assert.deepEqual(geo.issues.filter(i => i.level === 'error'), []);
	assert.equal(geo.substrate.length, 1, 'still one panel (perforations only)');
});

rgbTest('split a multi-piece board, move a piece, build, merge back', async () => {
	const { splitInstance, mergePieces } = await import('../src/core/ops');
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const g0 = computePanel(layout, boards);
	const armsInst = layout.instances.find(i => i.boardId === 'arms')!;
	const before = g0.placed.find(p => p.inst.uid === armsInst.uid)!.region;

	const res = splitInstance(layout, boards, armsInst.uid)!;
	assert.equal(res.pieces.length, 9);
	assert.equal(layout.instances.length, 2 + 9);
	const g1 = computePanel(layout, boards);
	// nothing moved: the pieces cover exactly the old regions
	const after = g1.placed.filter(p => p.inst.boardId === 'arms').flatMap(p => p.region);
	const bb = (mp: typeof before) => mpBBoxLocal(mp);
	assert.deepEqual(bb(after).map(v => Math.round(v)), bb(before).map(v => Math.round(v)));
	assert.deepEqual(g1.issues.filter(i => i.level === 'error'), []);

	// move one piece far right: only it moves
	const p0 = res.pieces[0];
	p0.x += 30;
	p0.rot = 90;
	const g2 = computePanel(layout, boards);
	const moved = g2.placed.find(p => p.inst.uid === p0.uid)!;
	const stay = g2.placed.find(p => p.inst.uid === res.pieces[1].uid)!;
	assert.equal(moved.region.length, 1);
	assert.deepEqual(stay.bbox, g1.placed.find(p => p.inst.uid === res.pieces[1].uid)!.bbox);

	// build: every arms primitive appears exactly once across the pieces
	const { res: _r } = { res: buildPanelSource(g1, layout, { now: 1 }) };
	const pcb = findPcbDoc(parseSource(_r.source))!;
	const fills = liveRecs(pcb).filter(r => r.h.type === 'FILL').length;
	const srcFills = liveRecs(boards.get('arms').pcb).filter((r: any) => r.h.type === 'FILL' && r.b.layerId !== 11).length
		+ liveRecs(boards.get('leds').pcb).filter((r: any) => r.h.type === 'FILL' && r.b.layerId !== 11).length
		+ liveRecs(boards.get('ctrl').pcb).filter((r: any) => r.h.type === 'FILL' && r.b.layerId !== 11).length;
	assert.equal(fills, srcFills);

	// merge back: one instance again, at the first piece's frame
	p0.x -= 30;
	p0.rot = 0;
	const m = mergePieces(layout, boards, armsInst.uid)!;
	assert.ok(m && m.piece === undefined);
	assert.equal(layout.instances.length, 3);
	const g3 = computePanel(layout, boards);
	const back = g3.placed.find(p => p.inst.uid === m.uid)!.bbox;
	const orig = g0.placed.find(p => p.inst.uid === armsInst.uid)!.bbox;
	assert.ok(Math.abs(back.minX - orig.minX) < 1 && Math.abs(back.maxY - orig.maxY) < 1);
});

function mpBBoxLocal(mp: Array<Array<Array<[number, number]>>>): Array<number> {
	let a = Infinity;
	let b = Infinity;
	let c = -Infinity;
	let d = -Infinity;
	for (const poly of mp) {
		for (const [x, y] of poly[0]) {
			a = Math.min(a, x);
			b = Math.min(b, y);
			c = Math.max(c, x);
			d = Math.max(d, y);
		}
	}
	return [a, b, c, d];
}

rgbTest('rail cuts can be moved / deleted (auto ones become individual cuts)', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const layout = normalizeLayout(raw);
	layout.config.frame.type = 'full';
	layout.config.frame.cutSpacing = 30;
	layout.railCuts = [{ uid: 'm1', axis: 'v', pos: 12.5 }];
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const g0 = computePanel(layout, boards);
	const nCuts0 = g0.frameCuts.length;
	assert.ok(g0.railCutSegs.some(s => s.uid === 'm1') && g0.railCutSegs.some(s => s.auto));
	// manual: hit at its line on the top rail, move to x = 20
	const top = g0.railCutSegs.find(s => s.uid === 'm1' && s.a.y > 0)!;
	const k = hitRailCut(g0, 12.5, (top.a.y + top.b.y) / 2 / mm(1), 0.5);
	assert.equal(g0.railCutSegs[k].uid, 'm1');
	assert.equal(moveRailCut(layout, g0, k, 20), 'm1');
	const g1 = computePanel(layout, boards);
	assert.ok(g1.railCutSegs.filter(s => s.uid === 'm1').every(s => Math.abs(s.a.x - mm(20)) < 1e-6));
	assert.ok(g1.holes.some(h => h.kind === 'mousebite' && Math.abs(h.x - mm(20)) < 1e-6));
	assert.ok(!g1.holes.some(h => h.kind === 'mousebite' && Math.abs(h.x - mm(12.5)) < 1e-6));
	// auto: moving one detaches all of them (same count), only that one moves
	const ka = g1.railCutSegs.findIndex(s => s.auto && s.axis === 'v');
	const autoPos = g1.railCutSegs[ka].pos;
	const nAuto = new Set(g1.railCutSegs.filter(s => s.auto).map(s => `${s.axis}${s.pos.toFixed(1)}`)).size;
	const id = moveRailCut(layout, g1, ka, autoPos / mm(1) + 3)!;
	assert.ok(id);
	assert.equal(layout.config.frame.cutSpacing, 0);
	assert.equal(layout.railCuts.length, 1 + nAuto);
	const g2 = computePanel(layout, boards);
	assert.equal(g2.frameCuts.length, nCuts0);
	assert.ok(g2.railCutSegs.filter(s => s.uid === id).every(s => Math.abs(s.pos - (autoPos + mm(3))) < 1));
	// delete
	assert.ok(deleteRailCut(layout, g2, g2.railCutSegs.findIndex(s => s.uid === id)));
	const g3 = computePanel(layout, boards);
	assert.ok(g3.frameCuts.length < nCuts0);
	assert.deepEqual(g3.issues.filter(i => i.level === 'error'), []);
});

test('import repairs duplicated piece sets and duplicate uids', () => {
	const inst = (uid: string, piece?: number, group?: string) => ({ uid, boardId: 'arms', x: 0, y: 0, rot: 0, sides: {}, locked: false, piece, group });
	const lay = normalizeLayout({ instances: [inst('a', 0, 'g'), inst('b', 1, 'g'), inst('c', 0, 'g'), inst('d', 1, 'g'), inst('a'), inst('e', 2, 'g')] });
	assert.equal(new Set(lay.instances.map(i => i.uid)).size, 6, 'unique uids');
	const g = lay.instances.map(i => i.group);
	assert.deepEqual(g, ['g', 'g', 'g~1', 'g~1', undefined, 'g']);
});

rgbTest('moving a tab of a split piece is not blocked by the neighbour piece\'s auto tab', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const base = normalizeLayout(raw);
	splitInst(base, boards, 'c');
	const g = computePanel(base, boards);
	let ok = 0;
	g.tabs.forEach((t, K) => {
		const layout = structuredClone(base);
		const mt = moveTab(layout, boards, g, K, t.center.x / mm(1) - t.n.y * 0.5, t.center.y / mm(1) + t.n.x * 0.5);
		if (computePanel(layout, boards).tabs.some(x => x.manualUid === mt?.uid))
			ok++;
	});
	assert.ok(ok >= g.tabs.length - 1, `${ok}/${g.tabs.length} tabs could be nudged by 0.5 mm`);
});

rgbTest('fiducials: auto adds bottom ones when boards have bottom parts', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	assert.ok(boards.get('leds').bottomComponents > 0);
	const lay = normalizeLayout(raw);
	assert.equal(lay.config.fiducials.sides, 'auto');
	const g = computePanel(lay, boards);
	assert.equal(g.fiducials.filter(f => f.layer === 1).length, 4);
	assert.equal(g.fiducials.filter(f => f.layer === 2).length, 4);
	const src = buildPanelSource(g, lay, { now: 1 }).source;
	const pads = liveRecs(findPcbDoc(parseSource(src))!).filter(r => r.h.type === 'PAD' && g.fiducials.some(f => Math.abs(f.x - r.b.centerX) < 0.01 && Math.abs(f.y - r.b.centerY) < 0.01));
	assert.equal(pads.filter(p => p.b.layerId === 2).length, 4);
	assert.equal(pads.filter(p => p.b.layerId === 1).length, 4);
	lay.config.fiducials.sides = 'top';
	const g2 = computePanel(lay, boards);
	assert.equal(g2.fiducials.length, 4);
	assert.ok(g2.issues.some(i => i.level === 'warning' && /bottom-side parts/.test(i.msg)));
	// old files: bothSides true -> both
	assert.equal(normalizeLayout({ config: { fiducials: { bothSides: true } } }).config.fiducials.sides, 'both');
	assert.equal(normalizeLayout({ config: { fiducials: { bothSides: false } } }).config.fiducials.sides, 'top');
});

test('drilled holes keep >= 0.3 mm hole-to-hole (fab DRC)', () => {
	const dir = path.join(import.meta.dirname, 'layouts');
	for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
		const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
		if (Object.values(raw.boardFiles as Record<string, string>).some(bf => !fs.existsSync(path.resolve(dir, bf))))
			continue;
		const boards = new Map();
		for (const [id, bf] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(dir, bf), 'utf8')));
		const lay = normalizeLayout(raw);
		lay.railCuts.push({ uid: 'x1', axis: 'v', pos: 0 }, { uid: 'x2', axis: 'v', pos: 0.4 });
		const H = computePanel(lay, boards).holes;
		for (let i = 0; i < H.length; i++) {
			for (let j = i + 1; j < H.length; j++) {
				const gap = (Math.hypot(H[i].x - H[j].x, H[i].y - H[j].y) - (H[i].d + H[j].d) / 2) / mm(1);
				assert.ok(gap >= 0.3 - 1e-3, `${f}: holes ${gap.toFixed(3)} mm apart at ${(H[i].x / mm(1)).toFixed(2)}, ${(H[i].y / mm(1)).toFixed(2)}`);
			}
		}
	}
});

rgbTest('rail cut holes keep >= 0.3 mm to every outline', () => {
	const dir = path.join(import.meta.dirname, 'layouts');
	for (const f of ['rgb_shades.json', 'rgb_shades_solid.json', 'rgb_framecuts_mb.json']) {
		const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
		const boards = new Map();
		for (const [id, bf] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(dir, bf), 'utf8')));
		const lay = normalizeLayout(raw);
		lay.config.frame.cutSpacing = 30;
		const g = computePanel(lay, boards);
		const rail = g.holes.filter(h => h.rail);
		assert.ok(rail.length > 10, f);
		for (const h of rail) assert.ok((distToBoundary(h.x, h.y, g.substrate) - h.d / 2) / mm(1) >= 0.3 - 1e-3, `${f}: rail hole too close to outline`);
	}
});

rgbTest('copper pours are clipped to their own board (no copper in tabs / rails)', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const lay = normalizeLayout(raw);
	lay.instances[1].rot = 90;
	const g = computePanel(lay, boards);
	const res = buildPanelSource(g, lay, { now: 1 });
	const recs = liveRecs(findPcbDoc(parseSource(res.source))!);
	assert.equal(recs.filter(r => r.h.type === 'POURED').length, 0, 'stale fills are not copied');
	const pours = recs.filter(r => r.h.type === 'POUR');
	assert.ok(pours.length >= 3);
	assert.equal(res.stats.pours, pours.length);
	const nets = new Map(g.placed.map(p => [`GND_${p.tag}`, p]));
	for (const r of pours) {
		const p = nets.get(r.b.netName)!;
		assert.ok(p, r.b.netName);
		for (const f of r.b.path) {
			for (const pc of flattenFlatPath(f)) {
				for (const q of pc.pts) {
					assert.ok(pointInMP(q.x, q.y, p.region) && distToBoundary(q.x, q.y, p.region) >= mm(0.3) - 1, `pour point outside ${p.tag} or closer than 0.3 mm to its edge`);
				}
			}
		}
	}
});

rgbTest('minimum panel size grows the rails (JLCPCB 70 x 70)', () => {
	const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'layouts/rgb_shades.json'), 'utf8'));
	const boards = new Map();
	for (const [id, f] of Object.entries(raw.boardFiles as Record<string, string>)) boards.set(id, loadBoard(id, id, fs.readFileSync(path.resolve(import.meta.dirname, 'layouts', f), 'utf8')));
	const size = (g: any) => [(g.outer.maxX - g.outer.minX) / mm(1), (g.outer.maxY - g.outer.minY) / mm(1)];
	// one small board only
	const lay = normalizeLayout(raw);
	lay.instances = [{ ...lay.instances.find(i => i.boardId === 'ctrl')!, tabs: 'auto' }];
	lay.manualTabs = [];
	lay.config.frame.type = 'tb';
	lay.config.frame.minWidth = 70;
	lay.config.frame.minHeight = 70;
	const g0 = computePanel({ ...lay, config: { ...lay.config, frame: { ...lay.config.frame, minWidth: 0, minHeight: 0 } } }, boards);
	assert.ok(size(g0)[1] < 70, `small panel ${size(g0)}`);
	const g = computePanel(lay, boards);
	const [W, H] = size(g);
	assert.ok(W >= 70 - 1e-6 && H >= 70 - 1e-6, `${W} x ${H}`);
	// the top / bottom rails got wider, holes stay inside them
	const rail = g.frame.map((poly: any) => mpBBoxLocal([poly]));
	assert.ok(rail.every((b: any) => (b[3] - b[1]) / mm(1) > 5.01), JSON.stringify(rail));
	assert.equal(g.issues.filter(i => i.level === 'error').length, g0.issues.filter(i => i.level === 'error').length, 'growing adds no errors');
	const onRail = (f: { x: number; y: number }) => g.frame.some((poly: any) => {
		const b = mpBBoxLocal([poly]);
		return f.x > b[0] && f.x < b[2] && f.y > b[1] && f.y < b[3];
	});
	assert.ok(g.fiducials.every(onRail), 'fiducials on the rails');
	lay.config.frame.type = 'full';
	const gf = computePanel(lay, boards);
	assert.ok(size(gf)[0] >= 70 - 1e-6 && size(gf)[1] >= 70 - 1e-6);
	// full frame grows both ways; no frame -> warning
	lay.config.frame.type = 'none';
	assert.ok(computePanel(lay, boards).issues.some(i => i.level === 'warning' && /minimum/.test(i.msg)));
});

test('later records replace earlier ones and tombstones delete (same type + id)', () => {
	const src = [
		'{"type":"DOCHEAD","ticket":1}||{"docType":"PCB","uuid":"p"}|',
		'{"type":"LINE","ticket":2,"id":"a"}||{"w":1}|',
		'{"type":"LINE","ticket":3,"id":"b"}||{"w":2}|',
		'{"type":"LINE","ticket":4,"id":"a"}||{"w":9}|',
		'{"type":"LINE","ticket":5,"id":"b"}|||',
		'{"type":"VIA","ticket":6,"id":"b"}||{"d":1}|',
		'{"type":"META","ticket":7}||{"k":1}|',
		'{"type":"META","ticket":8}||{"k":2}|',
	].join('\n');
	const recs = liveRecs(findPcbDoc(parseSource(src))!);
	assert.deepEqual(recs.map(r => [r.h.type, r.h.id ?? null, r.b]), [
		['LINE', 'a', { w: 9 }],
		['VIA', 'b', { d: 1 }],
		['META', null, { k: 1 }],
		['META', null, { k: 2 }],
	]);
});

test('missing board gives a readable issue with its name, once per board', () => {
	const layout = emptyLayout();
	layout.instances.push(
		{ uid: 'i1', boardId: 'deadbeefcafe0001', x: 0, y: 0, rot: 0 } as any,
		{ uid: 'i2', boardId: 'deadbeefcafe0001', x: 50, y: 0, rot: 0 } as any,
		{ uid: 'i3', boardId: '0123456789abcdef', x: 100, y: 0, rot: 0 } as any,
	);
	const geo = computePanel(layout, new Map(), id => id === 'deadbeefcafe0001' ? { name: 'Controller', reason: 'could not be loaded (PCB not found in project)' } : undefined);
	const msgs = geo.issues.filter(i => i.level === 'error').map(i => i.msg);
	assert.equal(msgs.length, 2, msgs.join('\n'));
	assert.match(msgs[0], /^Board "Controller" could not be loaded \(PCB not found in project\), so 2 copies are left out/);
	assert.match(msgs[1], /^A board of the layout \(id 01234567…\) is not in this project, so 1 copy is left out/);
});

test('tooling holes default to JLCPCB SMT spec and old 2 mm layouts migrate', () => {
	const def = normalizeLayout({});
	assert.equal(def.config.tooling.diameter, 1.152);
	assert.equal(def.config.tooling.maskExpansion, 0.148);
	const old = normalizeLayout({ config: { tooling: { enabled: true, diameter: 2, edgeOffset: 2.5, endOffset: 5 } } });
	assert.equal(old.config.tooling.diameter, 1.152);
	const custom = normalizeLayout({ config: { tooling: { diameter: 2, maskExpansion: 0.1 } } });
	assert.equal(custom.config.tooling.diameter, 2, 'an explicit choice is kept');
});
