/** Layout operations used by the GUI: add, grid array, auto-pack, V-cut suggestion. */
import type { Board } from './board';
import { assignPieces, instPivot, instRegion, instXform, pieceAt } from './board';
import type { Instance, ManualTab, PanelLayout, Side } from './config';
import { mpBBox, mm, pointInMP, distToBoundary, toMm, transformMP, Xform } from './geom';
import { pack } from './pack';
import type { PanelGeometry, Tab } from './panel';
import { distanceToSegments, nearestSideNormal } from './panel';

export function uid(): string {
	return Math.random().toString(36).slice(2, 10);
}

/** Size (mm) of a board's bbox after rotation. */
export function rotatedSize(b: Board, rot: number, piece?: number): { w: number; h: number } {
	const r = transformMP(instRegion(b, { piece }), new Xform(rot, { x: 0, y: 0 }, { x: 0, y: 0 }));
	const bb = mpBBox(r);
	return { w: toMm(bb.maxX - bb.minX), h: toMm(bb.maxY - bb.minY) };
}

/** Rotated bbox (mm, panel coords) of an instance. */
export function instanceBBox(inst: Instance, b: Board): { minX: number; minY: number; maxX: number; maxY: number } {
	const r = transformMP(instRegion(b, inst), instXform(inst, b));
	const bb = mpBBox(r);
	return { minX: toMm(bb.minX), minY: toMm(bb.minY), maxX: toMm(bb.maxX), maxY: toMm(bb.maxY) };
}

export function layoutBBox(layout: PanelLayout, boards: Map<string, Board>): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
	let out: { minX: number; minY: number; maxX: number; maxY: number } | undefined;
	for (const i of layout.instances) {
		const b = boards.get(i.boardId);
		if (!b || !b.region.length)
			continue;
		const bb = instanceBBox(i, b);
		out = out
			? { minX: Math.min(out.minX, bb.minX), minY: Math.min(out.minY, bb.minY), maxX: Math.max(out.maxX, bb.maxX), maxY: Math.max(out.maxY, bb.maxY) }
			: bb;
	}
	return out;
}

/** Append an instance to the right of the existing layout. */
export function addInstance(layout: PanelLayout, boards: Map<string, Board>, boardId: string, rot = 0): Instance {
	const b = boards.get(boardId)!;
	const { w, h } = rotatedSize(b, rot);
	const bb = layoutBBox(layout, boards);
	const inst: Instance = {
		uid: uid(),
		boardId,
		rot,
		x: bb ? bb.maxX + layout.config.spacing + w / 2 : w / 2,
		y: bb ? bb.minY + h / 2 : h / 2,
	};
	layout.instances.push(inst);
	return inst;
}

export function gridArray(layout: PanelLayout, boards: Map<string, Board>, boardId: string, rows: number, cols: number, opts: { gapX?: number; gapY?: number; rot?: number; alternate?: 'none' | 'rows' | 'cols' } = {}): Array<Instance> {
	const b = boards.get(boardId)!;
	const rot = opts.rot ?? 0;
	const { w, h } = rotatedSize(b, rot);
	const gx = opts.gapX ?? layout.config.spacing;
	const gy = opts.gapY ?? layout.config.spacing;
	const bb = layoutBBox(layout, boards);
	const x0 = bb ? bb.maxX + layout.config.spacing : 0;
	const y0 = bb ? bb.minY : 0;
	const out: Array<Instance> = [];
	for (let r = 0; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			const flip = (opts.alternate === 'rows' && r % 2 === 1) || (opts.alternate === 'cols' && c % 2 === 1);
			const inst: Instance = { uid: uid(), boardId, rot: (rot + (flip ? 180 : 0)) % 360, x: x0 + c * (w + gx) + w / 2, y: y0 + r * (h + gy) + h / 2 };
			out.push(inst);
		}
	}
	layout.instances.push(...out);
	return out;
}

/** Re-arrange unlocked instances compactly. */
export function autoPack(layout: PanelLayout, boards: Map<string, Board>, allowRotate = true): void {
	const s = layout.config.spacing;
	const movable = layout.instances.filter(i => !i.locked && boards.get(i.boardId)?.region.length);
	const locked = layout.instances.filter(i => i.locked && boards.get(i.boardId)?.region.length);
	let ox = 0;
	let oy = 0;
	const fixed = locked.map((i) => {
		const bb = instanceBBox(i, boards.get(i.boardId)!);
		return { x: bb.minX, y: bb.minY, w: bb.maxX - bb.minX + s, h: bb.maxY - bb.minY + s };
	});
	if (fixed.length) {
		ox = Math.min(...fixed.map(f => f.x));
		oy = Math.min(...fixed.map(f => f.y));
		for (const f of fixed) {
			f.x -= ox;
			f.y -= oy;
		}
	}
	const items = movable.map((i) => {
		const { w, h } = rotatedSize(boards.get(i.boardId)!, i.rot, i.piece);
		return { id: i.uid, w: w + s, h: h + s, allowRotate };
	});
	const res = pack(items, fixed);
	for (const r of res) {
		const inst = layout.instances.find(i => i.uid === r.id)!;
		if (r.rotated)
			inst.rot = (inst.rot + 90) % 360;
		const { w, h } = rotatedSize(boards.get(inst.boardId)!, inst.rot, inst.piece);
		inst.x = ox + r.x + w / 2;
		inst.y = oy + r.y + h / 2;
	}
}

/**
 * Mark straight sides of rectangular, axis-aligned boards as V-cut where a
 * full-length line along that side would not cut through any board.
 * Returns the number of sides changed.
 */
export function suggestVcuts(layout: PanelLayout, boards: Map<string, Board>): number {
	let changed = 0;
	const placed = layout.instances
		.map(i => ({ i, b: boards.get(i.boardId)! }))
		.filter(p => p.b?.region.length)
		.map(p => ({ ...p, region: transformMP(instRegion(p.b, p.i), instXform(p.i, p.b)) }));
	const crosses = (axis: 'h' | 'v', pos: number) => placed.some((p) => {
		const bb = mpBBox(p.region);
		const lo = axis === 'h' ? bb.minY : bb.minX;
		const hi = axis === 'h' ? bb.maxY : bb.maxX;
		if (pos <= lo + 1 || pos >= hi - 1)
			return false;
		const a0 = axis === 'h' ? bb.minX : bb.minY;
		const a1 = axis === 'h' ? bb.maxX : bb.maxY;
		for (let s = a0; s <= a1; s += mm(0.5)) {
			const [x, y] = axis === 'h' ? [s, pos] : [pos, s];
			if (pointInMP(x, y, p.region) && distToBoundary(x, y, p.region) > mm(0.05))
				return true;
		}
		return false;
	});
	for (const p of placed) {
		if (Math.abs(p.i.rot % 90) > 1e-6 || p.region.length !== 1)
			continue;
		const bb = mpBBox(p.region);
		let area = 0;
		const ring = p.region[0][0];
		for (let k = 0, j = ring.length - 1; k < ring.length; j = k++) area += ring[j][0] * ring[k][1] - ring[k][0] * ring[j][1];
		const rectangularity = Math.abs(area / 2) / ((bb.maxX - bb.minX) * (bb.maxY - bb.minY));
		if (rectangularity < 0.97)
			continue;
		const sides: Array<[Side, 'h' | 'v', number]> = [['top', 'h', bb.maxY], ['bottom', 'h', bb.minY], ['left', 'v', bb.minX], ['right', 'v', bb.maxX]];
		for (const [side, axis, pos] of sides) {
			if (p.i.sides?.[side] && p.i.sides[side] !== 'auto')
				continue;
			if (!crosses(axis, pos)) {
				p.i.sides = { ...p.i.sides, [side]: 'vcut' };
				changed++;
			}
		}
	}
	return changed;
}

// ---------------------------------------------------------------------------
// tab editing
// ---------------------------------------------------------------------------



/** Board-local manual tab from a tab in panel coordinates (mil). */
function manualFromTab(t: Tab, inst: Instance, b: Board, uidStr = uid()): ManualTab {
	const T = instXform(inst, b);
	const [lx, ly] = T.invert(t.center.x, t.center.y);
	const [nx, ny] = T.invDir(t.n.x, t.n.y);
	const out: ManualTab = { uid: uidStr, inst: inst.uid, x: +toMm(lx).toFixed(4), y: +toMm(ly).toFixed(4), nx: +nx.toFixed(6), ny: +ny.toFixed(6) };
	return out;
}

/**
 * Freeze the auto tabs of one board as manual tabs and switch the board to
 * manual tabs. Returns a map from the geometry tab index to the new manual tab.
 */
export function detachTabs(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, instUid: string): Map<number, ManualTab> {
	const out = new Map<number, ManualTab>();
	const inst = layout.instances.find(i => i.uid === instUid);
	const placed = geo.placed.find(p => p.inst.uid === instUid);
	if (!inst || !placed || inst.tabs === 'manual')
		return out;
	const b = boards.get(inst.boardId)!;
	geo.tabs.forEach((t, k) => {
		if (t.board !== placed.index || t.full || t.manualUid)
			return;
		const mt = manualFromTab(t, inst, b);
		if (Math.abs(t.width - mm(layout.config.tabs.width)) > 0.01)
			mt.width = +toMm(t.width).toFixed(3);
		layout.manualTabs.push(mt);
		out.set(k, mt);
	});
	inst.tabs = 'manual';
	return out;
}

/** Make sure geometry tab `k` is a manual tab (detaching its board if needed) and return it. */
export function ensureManual(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, k: number): ManualTab | undefined {
	const t = geo.tabs[k];
	if (!t)
		return undefined;
	if (t.manualUid)
		return layout.manualTabs.find(m => m.uid === t.manualUid);
	if (t.full)
		return undefined; // V-cut bridges are controlled by the side mode
	const p = geo.placed[t.board];
	if (!p)
		return undefined;
	return detachTabs(layout, boards, geo, p.inst.uid).get(k);
}

export function deleteTab(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, k: number): boolean {
	const mt = ensureManual(layout, boards, geo, k);
	if (!mt)
		return false;
	layout.manualTabs = layout.manualTabs.filter(m => m.uid !== mt.uid);
	return true;
}

/** Move a tab to a panel position (mm). Keeps its edge direction unless it was dropped clearly on another side. */
export function moveTab(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, k: number, x: number, y: number): ManualTab | undefined {
	const mt = ensureManual(layout, boards, geo, k);
	if (!mt)
		return undefined;
	const tab = geo.tabs[k];
	const inst = layout.instances.find(i => i.uid === (mt.inst ?? geo.placed[tab.board]?.inst.uid));
	if (!inst)
		return mt;
	const b = boards.get(inst.boardId)!;
	const T = instXform(inst, b);
	const pt = { x: mm(x), y: mm(y) };
	// keep the normal while the drop point is still in front of the same edge
	const piece = geo.pieces.find(pc => pc.index === tab.owner) ?? geo.pieces.find(pc => pc.board === tab.board);
	let n = tab.n;
	if (piece) {
		const ns = nearestSideNormal(piece.bbox, pt);
		const along = Math.abs((pt.x - tab.center.x) * -n.y + (pt.y - tab.center.y) * n.x);
		const away = (pt.x - tab.center.x) * n.x + (pt.y - tab.center.y) * n.y;
		const halfSpan = Math.abs(n.x) > 0.5 ? (piece.bbox.maxY - piece.bbox.minY) / 2 : (piece.bbox.maxX - piece.bbox.minX) / 2;
		if ((ns.x !== Math.round(n.x) || ns.y !== Math.round(n.y)) && (along > halfSpan || away < -mm(3)))
			n = ns;
	}
	const [lx, ly] = T.invert(pt.x, pt.y);
	const [nx, ny] = T.invDir(n.x, n.y);
	mt.inst = inst.uid;
	mt.x = +toMm(lx).toFixed(4);
	mt.y = +toMm(ly).toFixed(4);
	mt.nx = +nx.toFixed(6);
	mt.ny = +ny.toFixed(6);
	return mt;
}

/** Add a manual tab at a panel position (mm), attached to the nearest board. */
export function addTabAt(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, x: number, y: number, width?: number): ManualTab | undefined {
	const pt = { x: mm(x), y: mm(y) };
	let best: { p: typeof geo.placed[number]; d: number; bb: typeof geo.pieces[number] } | undefined;
	for (const pc of geo.pieces) {
		const d = pointInMP(pt.x, pt.y, pc.region) ? 0 : distToBoundary(pt.x, pt.y, pc.region);
		if (!best || d < best.d)
			best = { p: geo.placed[pc.board], d, bb: pc };
	}
	if (!best || best.d > mm(15))
		return undefined;
	const inst = best.p.inst;
	const b = boards.get(inst.boardId)!;
	const T = instXform(inst, b);
	const n = nearestSideNormal(best.bb.bbox, pt);
	const [lx, ly] = T.invert(pt.x, pt.y);
	const [nx, ny] = T.invDir(n.x, n.y);
	const mt: ManualTab = { uid: uid(), inst: inst.uid, x: +toMm(lx).toFixed(4), y: +toMm(ly).toFixed(4), nx: +nx.toFixed(6), ny: +ny.toFixed(6) };
	if (width)
		mt.width = width;
	layout.manualTabs.push(mt);
	return mt;
}

/** Back to automatic tabs for a board: drops its manual tabs. */
export function resetTabs(layout: PanelLayout, instUid: string): void {
	const inst = layout.instances.find(i => i.uid === instUid);
	if (inst)
		delete inst.tabs;
	layout.manualTabs = layout.manualTabs.filter(m => m.inst !== instUid);
}

/** Index of the tab under a panel point (mm), with a tolerance (mm). */
export function hitTab(geo: PanelGeometry, x: number, y: number, tol: number): number {
	const px = mm(x);
	const py = mm(y);
	const t = mm(tol);
	let best = -1;
	let bestD = Infinity;
	geo.tabs.forEach((tab, k) => {
		const ring = tab.poly[0];
		const inside = pointInMP(px, py, [tab.poly]);
		const d = inside ? 0 : distToBoundary(px, py, [[ring]]);
		if (d <= t && d < bestD) {
			bestD = d;
			best = k;
		}
	});
	return best;
}

/** Owning instance + board of a manual tab. */
function tabOwner(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, mt: ManualTab, k: number): { inst: Instance; b: Board } | undefined {
	const inst = layout.instances.find(i => i.uid === (mt.inst ?? geo.placed[geo.tabs[k]?.board]?.inst.uid));
	const b = inst && boards.get(inst.boardId);
	return inst && b ? { inst, b } : undefined;
}

/** Point the tab in a fixed direction: outward normal at `deg` (panel degrees, 0 = +X, 90 = +Y). */
export function setTabAngle(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, k: number, deg: number): ManualTab | undefined {
	const mt = ensureManual(layout, boards, geo, k);
	if (!mt)
		return undefined;
	const o = tabOwner(layout, boards, geo, mt, k);
	if (!o)
		return mt;
	const a = (deg * Math.PI) / 180;
	const [nx, ny] = instXform(o.inst, o.b).invDir(Math.cos(a), Math.sin(a));
	mt.nx = +nx.toFixed(6);
	mt.ny = +ny.toFixed(6);
	mt.direction = 'fixed';
	return mt;
}

/** Copy a tab further along the same edge (falls back to the other direction). */
export function duplicateTab(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry, k: number, gap = 3): Array<ManualTab> | undefined {
	const t = geo.tabs[k];
	const mt = ensureManual(layout, boards, geo, k);
	if (!t || !mt)
		return undefined;
	const o = tabOwner(layout, boards, geo, mt, k);
	if (!o)
		return undefined;
	const T = instXform(o.inst, o.b);
	const step = t.width + mm(gap);
	const tv = { x: -t.n.y, y: t.n.x };
	const out: Array<ManualTab> = [];
	for (const sgn of [1, -1]) {
		const px = t.center.x + tv.x * step * sgn;
		const py = t.center.y + tv.y * step * sgn;
		const [lx, ly] = T.invert(px, py);
		out.push({ ...structuredClone(mt), uid: uid(), inst: o.inst.uid, x: +toMm(lx).toFixed(4), y: +toMm(ly).toFixed(4) });
	}
	return out;
}

// ---------------------------------------------------------------------------
// split / merge multi-piece boards
// ---------------------------------------------------------------------------

/**
 * Replace a whole-board instance by one instance per outline piece, at the
 * same place. Manual tabs move to the piece they sit on. Returns the new
 * instances and how many board items span more than one piece.
 */
export function splitInstance(layout: PanelLayout, boards: Map<string, Board>, instUid: string): { pieces: Array<Instance>; spanning: number } | undefined {
	const idx = layout.instances.findIndex(i => i.uid === instUid);
	const inst = layout.instances[idx];
	const b = inst && boards.get(inst.boardId);
	if (!inst || !b || inst.piece !== undefined || b.region.length < 2)
		return undefined;
	const T = instXform(inst, b);
	const group = inst.uid;
	const pieces: Array<Instance> = b.region.map((_, k) => {
		const pv = instPivot(b, { piece: k });
		const [x, y] = T.apply(pv.x, pv.y);
		const out: Instance = { ...structuredClone(inst), uid: uid(), piece: k, group, x: +toMm(x).toFixed(4), y: +toMm(y).toFixed(4) };
		return out;
	});
	layout.instances.splice(idx, 1, ...pieces);
	for (const mt of layout.manualTabs) {
		if (mt.inst !== instUid)
			continue;
		const k = pieceAt(b, mm(mt.x), mm(mt.y));
		mt.inst = pieces[k].uid;
	}
	return { pieces, spanning: assignPieces(b).spanning.length };
}

/** Put the pieces of a split board back together (relative to the first piece). */
export function mergePieces(layout: PanelLayout, boards: Map<string, Board>, group: string, refUid?: string): Instance | undefined {
	const pieces = layout.instances.filter(i => i.group === group && i.piece !== undefined);
	if (!pieces.length)
		return undefined;
	const ref = pieces.find(p => p.uid === refUid) ?? pieces[0];
	const b = boards.get(ref.boardId);
	if (!b)
		return undefined;
	const T = instXform(ref, b);
	const [x, y] = T.apply(b.center.x, b.center.y);
	const merged: Instance = { ...structuredClone(ref), uid: uid(), x: +toMm(x).toFixed(4), y: +toMm(y).toFixed(4) };
	delete merged.piece;
	delete merged.group;
	const first = layout.instances.indexOf(pieces[0]);
	const uids = new Set(pieces.map(p => p.uid));
	layout.instances = layout.instances.filter(i => !uids.has(i.uid));
	layout.instances.splice(Math.min(first, layout.instances.length), 0, merged);
	for (const mt of layout.manualTabs) {
		if (mt.inst && uids.has(mt.inst))
			mt.inst = merged.uid;
	}
	return merged;
}

// ---------------------------------------------------------------------------
// rail cuts (mousebite / V-cut breaks across rails, frame or solid scrap)
// ---------------------------------------------------------------------------

/** Index into geo.railCutSegs of the cut line near (x, y) (mm), or -1. */
export function hitRailCut(geo: PanelGeometry, x: number, y: number, tol: number): number {
	let best = -1;
	let bd = mm(tol);
	geo.railCutSegs.forEach((s, k) => {
		const d = distanceToSegments(mm(x), mm(y), [[s.a, s.b]]);
		if (d <= bd) {
			bd = d;
			best = k;
		}
	});
	return best;
}

/**
 * Turn the evenly spaced automatic rail cuts into manual ones (spacing set to 0),
 * so single cuts can be moved or deleted. Returns the uid of the cut that was
 * at segment k (the same line), if any.
 */
export function detachRailCuts(layout: PanelLayout, geo: PanelGeometry, k?: number): string | undefined {
	const seg = k !== undefined ? geo.railCutSegs[k] : undefined;
	if (seg?.uid)
		return seg.uid;
	let found: string | undefined;
	const seen = new Set<string>();
	for (const s of geo.railCutSegs) {
		if (!s.auto)
			continue;
		const key = `${s.axis}:${s.pos.toFixed(1)}`;
		if (seen.has(key))
			continue;
		seen.add(key);
		const rc = { uid: uid(), axis: s.axis, pos: +toMm(s.pos).toFixed(3) };
		layout.railCuts.push(rc);
		if (seg && seg.axis === s.axis && Math.abs(seg.pos - s.pos) < 0.5)
			found = rc.uid;
	}
	layout.config.frame.cutSpacing = 0;
	return found;
}

/** Move the rail cut at segment k to position pos (mm, x for vertical cuts, y for horizontal). */
export function moveRailCut(layout: PanelLayout, geo: PanelGeometry, k: number, pos: number, alongDelta = 0): string | undefined {
	const id = detachRailCuts(layout, geo, k);
	const rc = layout.railCuts.find(r => r.uid === id);
	if (!rc)
		return undefined;
	rc.pos = +pos.toFixed(3);
	if (rc.at !== undefined)
		rc.at = +(rc.at + alongDelta).toFixed(3);
	return rc.uid;
}

export function deleteRailCut(layout: PanelLayout, geo: PanelGeometry, k: number): boolean {
	const id = detachRailCuts(layout, geo, k);
	const n = layout.railCuts.length;
	layout.railCuts = layout.railCuts.filter(r => r.uid !== id);
	return layout.railCuts.length < n;
}
