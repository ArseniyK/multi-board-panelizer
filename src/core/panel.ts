import type { Board } from './board';
import type { Instance, PanelLayout, Side, SideMode } from './config';
import type { BBox, MultiPolygon, Polygon, Pt, Xform } from './geom';
/**
 * Panel geometry: places boards, builds frame, tabs, mousebites, fiducials,
 * tooling holes and V-cuts, merges everything into one substrate and validates it.
 * Pure geometry, no EasyEDA API calls: used by both the GUI preview and the builder.
 */
import polygonClipping from 'polygon-clipping';
import { instRegion, instXform } from './board';
import { instanceCopper } from './checks';
import { bboxOverlap, distPointSeg, distToBoundary, emptyBBox, mm, mpBBox, pointInMP, rayHit, rectPoly, roundedRectPoly, toMm, transformMP } from './geom';
import { clip, offsetMP, offsetTree } from './offset';

export interface PlacedBoard {
	index: number;
	inst: Instance;
	board: Board;
	T: Xform;
	region: MultiPolygon;
	bbox: BBox;
	/** Short tag used for net / designator suffixes. */
	tag: string;
}

export interface Hole { x: number; y: number; d: number; kind: 'mousebite' | 'tooling'; /** solder mask expansion (internal units; default when absent) */ mask?: number; /** prolonged past the tab (optional, dropped near copper) */ extra?: boolean; /** holes of one row keep their designed pitch */ row?: number; /** rail / frame cut hole (kept clear of the outline) */ rail?: boolean }
let rowSeq = 0;
export interface Fiducial { x: number; y: number; d: number; opening: number; layer: 1 | 2 }

export interface Tab {
	poly: Polygon;
	/** Instance index of the board that generated the tab. */
	board: number;
	/** Point on the owner's edge at the tab centre, outward normal, width (mil). */
	center: Pt;
	n: Pt;
	width: number;
	/** Set for tabs coming from layout.manualTabs. */
	manualUid?: string;
	/** Piece index (see PanelGeometry.pieces). */
	owner: number;
	side: Side | 'manual';
	full: boolean;
	/** Piece indices this tab connects to (-1 = frame). */
	links: Array<number>;
}

export interface VCut { axis: 'h' | 'v'; pos: number; a: Pt; b: Pt }

export interface Issue {
	level: 'error' | 'warning' | 'info';
	msg: string;
	/** Panel coords (mil) to jump to. */
	at?: Pt;
}

export interface Piece { index: number; board: number; region: MultiPolygon; bbox: BBox }

export interface PanelGeometry {
	placed: Array<PlacedBoard>;
	pieces: Array<Piece>;
	frame: MultiPolygon;
	tabs: Array<Tab>;
	substrate: MultiPolygon;
	holes: Array<Hole>;
	fiducials: Array<Fiducial>;
	label?: { x: number; y: number; text: string; size: number };
	vcuts: Array<VCut>;
	/** Frame break lines (mousebite type), for display. */
	frameCuts: Array<[Pt, Pt]>;
	/** Rail cut lines that can be dragged: manual ones (uid) and the evenly spaced automatic ones (auto). */
	railCutSegs: Array<RailCutSeg>;
	outer: BBox;
	issues: Array<Issue>;
}

export interface RailCutSeg { a: Pt; b: Pt; axis: 'v' | 'h'; /** mil */ pos: number; uid?: string; auto?: boolean }

/** A connected piece of substrate. A board can consist of several pieces. */
interface Obstacle { mp: MultiPolygon; bbox: BBox; index: number; board: number; name: string } // index -1 = frame

const SIDES: Array<{ side: Side; n: Pt; t: Pt }> = [
	{ side: 'top', n: { x: 0, y: 1 }, t: { x: 1, y: 0 } },
	{ side: 'bottom', n: { x: 0, y: -1 }, t: { x: 1, y: 0 } },
	{ side: 'right', n: { x: 1, y: 0 }, t: { x: 0, y: 1 } },
	{ side: 'left', n: { x: -1, y: 0 }, t: { x: 0, y: 1 } },
];

const add = (a: Pt, b: Pt, k = 1): Pt => ({ x: a.x + b.x * k, y: a.y + b.y * k });
const dot = (a: Pt, b: Pt): number => a.x * b.x + a.y * b.y;

/** Name of a board id and why it is missing, for issue messages. */
export type BoardInfoFn = (id: string) => { name?: string; reason?: string } | undefined;

export function placeBoards(layout: PanelLayout, boards: Map<string, Board>, issues: Array<Issue> = [], boardInfo: BoardInfoFn = () => undefined): Array<PlacedBoard> {
	const missing = new Set<string>();
	const out: Array<PlacedBoard> = [];
	layout.instances.forEach((inst) => {
		const board = boards.get(inst.boardId);
		if (!board) {
			if (!missing.has(inst.boardId)) {
				missing.add(inst.boardId);
				const n = layout.instances.filter(i => i.boardId === inst.boardId).length;
				const info = boardInfo(inst.boardId);
				const what = info?.name ? `Board "${info.name}"` : `A board of the layout (id ${inst.boardId.slice(0, 8)}…)`;
				const why = info?.reason ?? (info?.name ? 'is not loaded' : 'is not in this project');
				const copies = n === 1 ? '1 copy is' : `${n} copies are`;
				issues.push({ level: 'error', msg: `${what} ${why}, so ${copies} left out of the panel. Add the board to the project or delete ${n === 1 ? 'it' : 'them'} from the layout.` });
			}
			return;
		}
		if (inst.piece !== undefined && !board.region[inst.piece]) {
			issues.push({ level: 'error', msg: `${board.name}: piece #${inst.piece + 1} no longer exists (the board has ${board.region.length} outline(s) now). Delete it or merge the pieces back.` });
			return;
		}
		const T = instXform(inst, board);
		const region = transformMP(instRegion(board, inst), T);
		const index = out.length;
		out.push({ index, inst, board, T, region, bbox: mpBBox(region), tag: `P${index + 1}` });
	});
	return out;
}

function sideBox(b: BBox, side: Side): { c: Pt; len: number } {
	switch (side) {
		case 'top': return { c: { x: (b.minX + b.maxX) / 2, y: b.maxY }, len: b.maxX - b.minX };
		case 'bottom': return { c: { x: (b.minX + b.maxX) / 2, y: b.minY }, len: b.maxX - b.minX };
		case 'right': return { c: { x: b.maxX, y: (b.minY + b.maxY) / 2 }, len: b.maxY - b.minY };
		case 'left': return { c: { x: b.minX, y: (b.minY + b.maxY) / 2 }, len: b.maxY - b.minY };
	}
}

interface Own { index: number; region: MultiPolygon }

/** Point on own piece edge found by shooting from outside the bbox along -n. */
function edgePoint(own: Own, start: Pt, n: Pt): Pt | undefined {
	const d = { x: -n.x, y: -n.y };
	const t = rayHit(start, d, own.region);
	return Number.isFinite(t) ? add(start, d, t) : undefined;
}

function firstObstacle(from: Pt, n: Pt, obstacles: Array<Obstacle>, maxLen: number): { t: number; index: number } | undefined {
	let best: { t: number; index: number } | undefined;
	const probe = add(from, n, 0.5);
	for (const o of obstacles) {
		// already touching (zero gap, e.g. V-cut arrays)
		if (probe.x >= o.bbox.minX && probe.x <= o.bbox.maxX && probe.y >= o.bbox.minY && probe.y <= o.bbox.maxY && pointInMP(probe.x, probe.y, o.mp))
			return { t: 0, index: o.index };
		const t = rayHit(from, n, o.mp, 0.01);
		if (t <= maxLen && (!best || t < best.t))
			best = { t, index: o.index };
	}
	return best;
}

interface TabBuild { tab: Tab; holes: Array<Hole> }

interface TabExtra { board: number; manualUid?: string; perp?: boolean; mb?: Partial<PanelLayout['config']['mousebites']> }

/**
 * Re-orient a tab so it meets the board edge at 90°: the edge chord across the
 * tab width (found with the given axis direction) defines the local edge
 * tangent; returns the new normal, tangent and support point, or undefined.
 */
function perpendicularFrame(own: Own, n: Pt, t: Pt, c: Pt, width: number): { n: Pt; t: Pt; c: Pt } | undefined {
	const hw = width / 2;
	const e0 = edgePoint(own, add(c, n, 1), n);
	const eL = edgePoint(own, add(add(c, t, -hw), n, 1), n);
	const eR = edgePoint(own, add(add(c, t, hw), n, 1), n);
	if (!e0 || !eL || !eR)
		return undefined;
	let tx = eR.x - eL.x;
	let ty = eR.y - eL.y;
	const len = Math.hypot(tx, ty);
	if (len < 1e-6)
		return undefined;
	tx /= len;
	ty /= len;
	if (tx * t.x + ty * t.y < 0) {
		tx = -tx;
		ty = -ty;
	}
	let ne = { x: ty, y: -tx };
	if (ne.x * n.x + ne.y * n.y < 0)
		ne = { x: -ne.x, y: -ne.y };
	const te = { x: tx, y: ty };
	// support point just outside the edge within the tab strip
	let sup = 0;
	for (const poly of own.region) {
		for (const [x, y] of poly[0]) {
			const du = (x - e0.x) * te.x + (y - e0.y) * te.y;
			if (Math.abs(du) <= hw * 1.2)
				sup = Math.max(sup, (x - e0.x) * ne.x + (y - e0.y) * ne.y);
		}
	}
	return { n: ne, t: te, c: add(e0, ne, sup + 0.5) };
}

function buildTab(
	own: Own,
	n: Pt,
	t: Pt,
	c: Pt,
	width: number,
	obstacles: Array<Obstacle>,
	layout: PanelLayout,
	full: boolean,
	side: Side | 'manual',
	extra: TabExtra = { board: -1 },
): TabBuild | undefined {
	if (extra.perp && !full) {
		const f = perpendicularFrame(own, n, t, c, width);
		if (!f)
			return undefined;
		return buildTabCore(own, f.n, f.t, f.c, width, obstacles, layout, full, side, extra);
	}
	return buildTabCore(own, n, t, c, width, obstacles, layout, full, side, extra);
}

function buildTabCore(
	own: Own,
	n: Pt,
	t: Pt,
	c: Pt,
	width: number,
	obstacles: Array<Obstacle>,
	layout: PanelLayout,
	full: boolean,
	side: Side | 'manual',
	extra: TabExtra = { board: -1 },
): TabBuild | undefined {
	const cfg = layout.config;
	const maxLen = mm(cfg.tabs.maxLength);
	const overlap = mm(cfg.tabs.overlap);
	const nSamples = full ? Math.max(5, Math.ceil(width / mm(2))) : 3;
	const halfW = width / 2 - 0.5;
	const others = obstacles.filter(o => o.index !== own.index);
	let vLo = Infinity;
	let vHi = -Infinity;
	let vAmax = -Infinity;
	let vBmin = Infinity;
	const links = new Set<number>();
	let hits = 0;
	let mid: Pt | undefined;
	for (let k = 0; k < nSamples; k++) {
		const u = -halfW + (2 * halfW * k) / (nSamples - 1);
		const start = add(add(c, t, u), n, 1);
		const A = edgePoint(own, start, n);
		if (!A) {
			if (full)
				continue;
			return undefined;
		}
		const hit = firstObstacle(add(A, n, 0.01), n, others, maxLen);
		if (!hit) {
			if (full)
				continue;
			return undefined;
		}
		hits++;
		if (k === Math.floor(nSamples / 2))
			mid = A;
		links.add(hit.index);
		const vA = dot({ x: A.x - c.x, y: A.y - c.y }, n);
		vLo = Math.min(vLo, vA);
		vAmax = Math.max(vAmax, vA);
		vHi = Math.max(vHi, vA + hit.t);
		vBmin = Math.min(vBmin, vA + hit.t);
	}
	if (!hits)
		return undefined;
	// Reject tabs on steep / diagonal edges: the cut would run along the slope.
	if (!full && !extra.manualUid && (vAmax - vLo > width * cfg.tabs.maxEdgeSlope || vHi - vBmin > width * cfg.tabs.maxEdgeSlope))
		return undefined;
	vLo -= overlap;
	vHi += overlap;
	const hw = width / 2;
	const p = (u: number, v: number): [number, number] => {
		const q = add(add(c, t, u), n, v);
		return [q.x, q.y];
	};
	const ring = [p(-hw, vLo), p(hw, vLo), p(hw, vHi), p(-hw, vHi), p(-hw, vLo)];
	// orient CCW
	const poly: Polygon = [ring];
	const tab: Tab = { poly, owner: own.index, side, full, links: [...links], board: extra.board, center: mid ?? c, n, width, manualUid: extra.manualUid };

	const holes: Array<Hole> = [];
	const mb = { ...cfg.mousebites, ...(extra.mb ?? {}) };
	if (!full && mb.enabled) {
		const drill = mm(mb.drill);
		const pitch = mm(mb.pitch);
		const off = mm(mb.offset);
		// KiKit "prolong": extend the hole row past the tab sides so it also cuts the mill fillets
		const prolong = mm(mb.prolong ?? 0);
		let us: Array<number>;
		if (prolong > 0) {
			// KiKit style: holes along the whole prolonged cut, end holes centred past the tab sides
			const rowLen = width + 2 * prolong;
			const n = Math.max(1, Math.min(Math.round(rowLen / pitch), Math.floor(rowLen / (drill + mm(cfg.fab.minHoleGap ?? 0.3)))));
			us = Array.from({ length: n + 1 }, (_, k) => -rowLen / 2 + (k * rowLen) / n);
		}
		else {
			const count = Math.max(1, Math.floor((width - drill) / pitch) + 1);
			const span = (count - 1) * pitch;
			us = Array.from({ length: count }, (_, k) => -span / 2 + k * pitch);
		}
		const ownRow = ++rowSeq;
		const farRow = new Map<number, number>();
		for (const u of us) {
			const extra = Math.abs(u) > width / 2 - drill / 2 + 1e-6;
			// cut on own side
			const E = edgePoint(own, add(add(c, t, u), n, 1), n);
			if (E)
				holes.push({ ...add(E, n, -off), d: drill, kind: 'mousebite', extra, row: ownRow });
			// cut on the far side when the tab ends on another board
			for (const li of links) {
				if (li < 0)
					continue;
				const other = obstacles.find(o => o.index === li)!;
				const from = add(add(c, t, u), n, vAmax + 0.01);
				const tt = rayHit(from, n, other.mp, 0.01);
				if (!farRow.has(li))
					farRow.set(li, ++rowSeq);
				if (Number.isFinite(tt))
					holes.push({ ...add(from, n, tt + off), d: drill, kind: 'mousebite', extra, row: farRow.get(li) });
			}
		}
	}
	return { tab, holes };
}

function polyBBox(p: Polygon): BBox {
	return mpBBox([p]);
}

function tabsOverlap(a: Polygon, b: Polygon): boolean {
	if (!bboxOverlap(polyBBox(a), polyBBox(b)))
		return false;
	const inter = polygonClipping.intersection([a], [b]);
	return inter.length > 0;
}

function minRegionDistance(a: MultiPolygon, b: MultiPolygon): number {
	let best = Infinity;
	for (const pa of a) {
		for (const [x, y] of pa[0]) best = Math.min(best, distToBoundary(x, y, b));
	}
	for (const pb of b) {
		for (const [x, y] of pb[0]) best = Math.min(best, distToBoundary(x, y, a));
	}
	return best;
}

/**
 * Where a manual tab goes: the nearest piece (of `owner` when given), the edge
 * normal (given, or the nearest bbox side), and the support point `c` from
 * which buildTab shoots back onto the edge.
 */
export function resolveManualTab(geo: PanelGeometry, pt: Pt, owner: PlacedBoard | undefined, nx?: number, ny?: number): { piece: Piece; n: Pt; t: Pt; c: Pt } | undefined {
	const cands = geo.pieces.filter(pc => !owner || pc.board === owner.index);
	let piece: Piece | undefined;
	let bestD = Infinity;
	for (const pc of cands) {
		const d = pointInMP(pt.x, pt.y, pc.region) ? 0 : distToBoundary(pt.x, pt.y, pc.region);
		if (d < bestD) {
			bestD = d;
			piece = pc;
		}
	}
	if (!piece || bestD > mm(15))
		return undefined;
	let n: Pt;
	if (nx !== undefined && ny !== undefined && owner) {
		const [x, y] = owner.T.dir(nx, ny);
		n = { x, y };
	}
	else if (nx !== undefined && ny !== undefined) {
		n = { x: nx, y: ny };
	}
	else {
		n = nearestSideNormal(piece.bbox, pt);
	}
	const len = Math.hypot(n.x, n.y) || 1;
	n = { x: n.x / len, y: n.y / len };
	const t = { x: -n.y, y: n.x };
	// support line of the piece in direction n
	let sup = -Infinity;
	for (const poly of piece.region) {
		for (const [x, y] of poly[0]) sup = Math.max(sup, dot({ x: x - pt.x, y: y - pt.y }, n));
	}
	return { piece, n, t, c: add(pt, n, sup) };
}

/**
 * Intervals (along the other axis) where the line x = pos ('v') or y = pos ('h')
 * lies inside mp (even-odd). Used to cut across the scrap of a solid panel.
 */
export function lineIntervals(mp: MultiPolygon, axis: 'v' | 'h', pos: number): Array<[number, number]> {
	const hits: Array<number> = [];
	for (const poly of mp) {
		for (const ring of poly) {
			for (let i = 0; i + 1 < ring.length; i++) {
				const [x1, y1] = ring[i];
				const [x2, y2] = ring[i + 1];
				const a1 = axis === 'v' ? x1 : y1;
				const a2 = axis === 'v' ? x2 : y2;
				if ((a1 <= pos && a2 > pos) || (a2 <= pos && a1 > pos)) {
					const k = (pos - a1) / (a2 - a1);
					hits.push(axis === 'v' ? y1 + k * (y2 - y1) : x1 + k * (x2 - x1));
				}
			}
		}
	}
	hits.sort((a, b) => a - b);
	const out: Array<[number, number]> = [];
	for (let i = 0; i + 1 < hits.length; i += 2) {
		if (hits[i + 1] - hits[i] > 1)
			out.push([hits[i], hits[i + 1]]);
	}
	return out;
}

/** The scrap interval of a solid panel crossed by a cut line at point `at` (mil), if any. */
export function scrapIntervalAt(geo: PanelGeometry, axis: 'v' | 'h', pos: number, at: number): [number, number] | undefined {
	return lineIntervals(geo.frame, axis, pos).find(([a, b]) => at >= a && at <= b);
}

export function nearestSideNormal(b: BBox, pt: Pt): Pt {
	const d = [
		{ n: { x: 0, y: 1 }, d: Math.abs(b.maxY - pt.y) },
		{ n: { x: 0, y: -1 }, d: Math.abs(pt.y - b.minY) },
		{ n: { x: 1, y: 0 }, d: Math.abs(b.maxX - pt.x) },
		{ n: { x: -1, y: 0 }, d: Math.abs(pt.x - b.minX) },
	].sort((a, c) => a.d - c.d);
	return d[0].n;
}

/**
 * Simulate milling with a round bit of radius r (KiKit's millradius): inner
 * corners where a tab meets what it connects cannot be sharp. Done per tab
 * against each piece it touches (board piece or frame), inside a small window,
 * so long strips along narrow gaps are never filled and the boards' own
 * outlines away from tabs are untouched.
 */
export function millFillets(substrate: MultiPolygon, geo: PanelGeometry, frame: MultiPolygon, r: number): MultiPolygon {
	if (r <= 0 || !substrate.length || !geo.tabs.length)
		return substrate;
	const fillets: MultiPolygon = [];
	for (const t of geo.tabs) {
		if (t.full)
			continue;
		const tb = mpBBox([t.poly]);
		const win: MultiPolygon = [rectPoly(tb.minX - 3 * r, tb.minY - 3 * r, tb.maxX + 3 * r, tb.maxY + 3 * r)];
		const near = offsetTree([t.poly], r * 1.05, 0.05);
		const targets: Array<MultiPolygon> = [];
		for (const k of new Set([t.owner, ...t.links])) {
			if (k === -1)
				targets.push(frame);
			else if (k >= 0 && geo.pieces[k])
				targets.push(geo.pieces[k].region);
		}
		for (const target of targets) {
			const local = clip('intersection', target, win);
			if (!local.length)
				continue;
			const u = clip('union', [t.poly], local);
			const closed = offsetTree(offsetTree(u, r, 0.05), -r, 0.05);
			const add = clip('intersection', clip('difference', closed, u), near);
			for (const poly of add) {
				if (Math.abs(ringAreaRaw(poly[0])) > 20) // > ~0.013 mm²
					fillets.push(poly);
			}
		}
	}
	if (!fillets.length)
		return substrate;
	// drop microscopic leftovers of the boolean ops
	return clip('union', substrate, fillets).filter(poly => Math.abs(ringAreaRaw(poly[0])) > 80);
}

export function computePanel(layout: PanelLayout, boards: Map<string, Board>, boardInfo?: BoardInfoFn): PanelGeometry {
	const cfg = layout.config;
	const issues: Array<Issue> = [];
	const placed = placeBoards(layout, boards, issues, boardInfo);
	const geo: PanelGeometry = { placed, pieces: [], frameCuts: [], railCutSegs: [], frame: [], tabs: [], substrate: [], holes: [], fiducials: [], vcuts: [], outer: emptyBBox(), issues };
	const live = placed.filter(p => p.region.length);
	for (const p of placed) {
		if (!p.region.length)
			issues.push({ level: 'error', msg: `${p.board.name}: no closed board outline` });
		for (const w of p.board.warnings) issues.push({ level: 'warning', msg: `${p.board.name}: ${w}` });
	}
	if (!live.length)
		return geo;

	// --- frame ---------------------------------------------------------------
	const bb = emptyBBox();
	for (const p of live) {
		bb.minX = Math.min(bb.minX, p.bbox.minX);
		bb.minY = Math.min(bb.minY, p.bbox.minY);
		bb.maxX = Math.max(bb.maxX, p.bbox.maxX);
		bb.maxY = Math.max(bb.maxY, p.bbox.maxY);
	}
	const w = mm(cfg.frame.width);
	/** Rail widths: wH = top / bottom rails, wV = left / right rails (grown to reach the minimum panel size). */
	let wH = w;
	let wV = w;
	const fill = !!cfg.frame.fill;
	const cut = mm(cfg.frame.cutWidth);
	const m = fill ? cut : mm(cfg.frame.margin ?? cfg.spacing);
	const outer = { ...bb };
	let frame: MultiPolygon = [];
	// In solid mode the panel border is solid on every side; `type` then only
	// decides where tooling holes / fiducials go (none -> top + bottom).
	const type = fill && cfg.frame.type === 'none' ? 'tb' : cfg.frame.type;
	if (fill || type === 'tb' || type === 'full') {
		outer.minY = bb.minY - m - w;
		outer.maxY = bb.maxY + m + w;
	}
	if (fill || type === 'lr' || type === 'full') {
		outer.minX = bb.minX - m - w;
		outer.maxX = bb.maxX + m + w;
	}
	// minimum panel size (JLCPCB assembly: 70 x 70 mm): widen the rails that run
	// across the short direction, or lengthen the rails along it
	{
		const minW = mm(cfg.frame.minWidth ?? 0);
		const minH = mm(cfg.frame.minHeight ?? 0);
		const grow = (need: number, hasRails: boolean, alongRails: boolean, axis: 'x' | 'y') => {
			if (need <= 0.01)
				return;
			if (!hasRails && !alongRails) {
				issues.push({ level: 'warning', msg: `Panel is ${toMm(axis === 'x' ? outer.maxX - outer.minX : outer.maxY - outer.minY).toFixed(1)} mm ${axis === 'x' ? 'wide' : 'tall'}, below the ${toMm(axis === 'x' ? minW : minH)} mm minimum: add ${axis === 'x' ? 'left / right' : 'top / bottom'} rails to reach it` });
				return;
			}
			if (axis === 'x') {
				outer.minX -= need / 2;
				outer.maxX += need / 2;
				if (hasRails)
					wV += need / 2;
			}
			else {
				outer.minY -= need / 2;
				outer.maxY += need / 2;
				if (hasRails)
					wH += need / 2;
			}
			issues.push({ level: 'info', msg: `${axis === 'x' ? 'Width' : 'Height'} raised to the ${toMm(axis === 'x' ? minW : minH)} mm minimum panel size (${hasRails ? `${axis === 'x' ? 'side' : 'top / bottom'} rails ${toMm(axis === 'x' ? wV : wH).toFixed(2)} mm` : 'rails lengthened'})` });
		};
		const railsX = fill || type === 'lr' || type === 'full';
		const railsY = fill || type === 'tb' || type === 'full';
		grow(minW - (outer.maxX - outer.minX), railsX, railsY, 'x');
		grow(minH - (outer.maxY - outer.minY), railsY, railsX, 'y');
	}
	if (fill) {
		// Solid panel: everything except a routing channel of `cutWidth` around each board.
		const keepOut = offsetMP(polygonClipping.union(live[0].region, ...live.slice(1).map(p => p.region)).map(poly => [poly[0]]), cut);
		const sheet = [roundedRectPoly(outer.minX, outer.minY, outer.maxX, outer.maxY, mm(cfg.frame.radius))];
		let rest: MultiPolygon = keepOut.length ? polygonClipping.difference(sheet, keepOut) : sheet;
		// morphological opening: drop slivers of scrap thinner than ~1 mm between near-touching channels
		const s = Math.min(cut / 2, mm(0.5));
		if (s > 0 && rest.length) {
			rest = offsetMP(offsetMP(rest, -s), s);
			rest = polygonClipping.intersection(rest, sheet);
		}
		// keep only material connected to the border; enclosed islands would fall out
		const eps = 1;
		frame = rest.filter((poly) => {
			const b = mpBBox([poly]);
			return b.minX <= outer.minX + eps || b.minY <= outer.minY + eps || b.maxX >= outer.maxX - eps || b.maxY >= outer.maxY - eps;
		});
		const dropped = rest.length - frame.length;
		if (dropped)
			issues.push({ level: 'info', msg: `${dropped} enclosed scrap area(s) between boards are routed out completely` });
	}
	else if (type === 'tb') {
		frame.push(rectPoly(outer.minX, outer.maxY - wH, outer.maxX, outer.maxY));
		frame.push(rectPoly(outer.minX, outer.minY, outer.maxX, outer.minY + wH));
	}
	else if (type === 'lr') {
		frame.push(rectPoly(outer.minX, outer.minY, outer.minX + wV, outer.maxY));
		frame.push(rectPoly(outer.maxX - wV, outer.minY, outer.maxX, outer.maxY));
	}
	else if (type === 'full') {
		const o = rectPoly(outer.minX, outer.minY, outer.maxX, outer.maxY)[0];
		const i = rectPoly(outer.minX + wV, outer.minY + wH, outer.maxX - wV, outer.maxY - wH)[0].slice().reverse();
		frame.push([o, i]);
	}
	geo.frame = frame;
	geo.outer = outer;

	// --- tabs ----------------------------------------------------------------
	for (const p of live) {
		for (const poly of p.region) geo.pieces.push({ index: geo.pieces.length, board: p.index, region: [poly], bbox: mpBBox([poly]) });
	}
	const obstacles: Array<Obstacle> = geo.pieces.map(pc => ({ mp: pc.region, bbox: pc.bbox, index: pc.index, board: pc.board, name: placed[pc.board].board.name }));
	if (frame.length)
		obstacles.push({ mp: frame, bbox: mpBBox(frame), index: -1, board: -1, name: 'frame' });
	const boardOwn = (p: PlacedBoard): Own => ({ index: -100 - p.index, region: p.region });
	const vcutSides: Array<{ p: PlacedBoard; side: Side }> = [];
	// copper of each placed board in panel coords (lazy), for copper-aware tab placement
	const copperCache = new Map<number, Array<{ a: Pt; b: Pt; r: number }>>();
	const copperOf = (bi: number) => {
		let c = copperCache.get(bi);
		if (!c) {
			const p = placed[bi];
			c = instanceCopper(p.board, p.inst.piece).map(k => ({ a: p.T.pt(k.a), b: p.T.pt(k.b), r: k.r }));
			copperCache.set(bi, c);
		}
		return c;
	};
	const clr = mm(cfg.tabCopperClearance);
	const holesHitCopper = (holes: Array<Hole>, boardIdx: Array<number>) => {
		for (const bi of boardIdx) {
			for (const c of copperOf(bi)) {
				for (const h of holes) {
					if (distPointSeg(h.x, h.y, c.a.x, c.a.y, c.b.x, c.b.y) - c.r - h.d / 2 < clr)
						return true;
				}
			}
		}
		return false;
	};
	const tabWidth = mm(cfg.tabs.width);
	const accept = (tb: TabBuild | undefined, avoidCopper = false) => {
		if (!tb)
			return false;
		if (tb.holes.length) {
			const bs = new Set<number>();
			for (const k of [tb.tab.owner, ...tb.tab.links]) {
				if (k >= 0)
					bs.add(geo.pieces[k].board);
			}
			// prolonged holes are optional: drop the ones that would touch copper
			tb.holes = tb.holes.filter(h => !h.extra || !holesHitCopper([h], [...bs]));
			if (avoidCopper && holesHitCopper(tb.holes, [...bs]))
				return false;
		}
		if (geo.tabs.some(t => tabsOverlap(t.poly, tb.tab.poly)))
			return false;
		// a tab must not cut through a third piece
		for (const o of geo.pieces) {
			if (o.index === tb.tab.owner || tb.tab.links.includes(o.index))
				continue;
			if (tb.tab.owner <= -100 && o.board === -100 - tb.tab.owner)
				continue;
			if (bboxOverlap(o.bbox, polyBBox(tb.tab.poly)) && polygonClipping.intersection(o.region, [tb.tab.poly]).length)
				return false;
		}
		geo.tabs.push(tb.tab);
		geo.holes.push(...tb.holes);
		return true;
	};

	// V-cut sides first (full-length bridges), then regular tabs per piece
	for (const p of live) {
		const axisAligned = Math.abs(p.inst.rot % 90) < 1e-6;
		for (const { side, n, t } of SIDES) {
			if ((p.inst.sides?.[side] ?? 'auto') !== 'vcut')
				continue;
			const { c, len } = sideBox(p.bbox, side);
			if (!axisAligned)
				issues.push({ level: 'error', msg: `${p.board.name}: V-cut needs a rotation that is a multiple of 90°`, at: c });
			const tb = buildTab(boardOwn(p), n, t, c, len, obstacles.filter(o => o.board !== p.index), layout, true, side, { board: p.index });
			if (!tb)
				continue; // nothing on that side: the board edge is the panel edge
			accept(tb);
			vcutSides.push({ p, side });
		}
	}
	// manual tabs first (attached to a board, or legacy absolute positions):
	// they win over automatic tabs of neighbouring boards / pieces, which then avoid them
	const byUid = new Map(placed.map(p => [p.inst.uid, p]));
	for (const mt of layout.manualTabs) {
		const owner = mt.inst ? byUid.get(mt.inst) : undefined;
		if (mt.inst && !owner)
			continue; // board was removed
		const pt = owner ? (([x, y]) => ({ x, y }))(owner.T.apply(mm(mt.x), mm(mt.y))) : { x: mm(mt.x), y: mm(mt.y) };
		const r = resolveManualTab(geo, pt, owner, mt.nx, mt.ny);
		if (!r) {
			issues.push({ level: 'warning', msg: 'Manual tab is not next to any board', at: pt });
			continue;
		}
		const perp = (mt.direction ?? cfg.tabs.direction) === 'perpendicular';
		const ok = accept(buildTab({ index: r.piece.index, region: r.piece.region }, r.n, r.t, r.c, mm(mt.width ?? cfg.tabs.width), obstacles, layout, false, 'manual', { board: r.piece.board, manualUid: mt.uid, perp, mb: mt.mb }));
		if (!ok)
			issues.push({ level: 'warning', msg: 'Manual tab could not be placed (nothing to connect to within max tab length, or overlaps another tab)', at: pt });
	}

	// pass 1: copper-free tabs everywhere; pass 2: pieces still held by < 2 tabs may use copper-touching spots
	const holding = (pi: number) => geo.tabs.filter(tb => tb.owner === pi || tb.links.includes(pi)).length;
	const passes: Array<boolean> = cfg.tabs.avoidCopper ? [true, false] : [false];
	for (const avoid of passes) {
		for (const pc of geo.pieces) {
			const p = placed[pc.board];
			if (p.inst.tabs === 'manual')
				continue;
			if (!avoid && cfg.tabs.avoidCopper && holding(pc.index) >= 2)
				continue;
			for (const { side, n, t } of SIDES) {
				const mode: SideMode = p.inst.sides?.[side] ?? 'auto';
				if (mode === 'none' || mode === 'vcut')
					continue;
				if (!cfg.tabs.auto && mode === 'auto')
					continue;
				// for multi-piece boards the per-side override applies to pieces touching that bbox side
				const { c, len } = sideBox(pc.bbox, side);
				const usable = len - 2 * mm(cfg.tabs.cornerClearance) - tabWidth;
				let count = Math.round(len / mm(cfg.tabs.spacing));
				count = Math.max(cfg.tabs.minPerSide, Math.min(cfg.tabs.maxPerSide, count));
				if (usable < 0)
					count = 1;
				const shift = [0, 1, -1, 2, -2, 3, -3, 4, -4].map(v => v * mm(1.5));
				for (let k = 0; k < count; k++) {
					if (!avoid && cfg.tabs.avoidCopper && holding(pc.index) >= 2)
						break;
					const u0 = count === 1 ? 0 : -usable / 2 + (usable * k) / (count - 1);
					// slide the tab along the side until it finds a flat, reachable spot
					for (const du of shift) {
						const u = u0 + du;
						if (Math.abs(u) > len / 2 - tabWidth / 2)
							continue;
						if (accept(buildTab({ index: pc.index, region: pc.region }, n, t, add(c, t, u), tabWidth, obstacles, layout, false, side, { board: pc.board, perp: cfg.tabs.direction === 'perpendicular' }), avoid))
							break;
					}
				}
			}
		}
	}

	// --- V-cuts --------------------------------------------------------------
	const vcutKeys = new Set<string>();
	const addVcut = (axis: 'h' | 'v', pos: number) => {
		const key = `${axis}:${Math.round(pos)}`;
		if (vcutKeys.has(key))
			return;
		vcutKeys.add(key);
		geo.vcuts.push(axis === 'h'
			? { axis, pos, a: { x: outer.minX, y: pos }, b: { x: outer.maxX, y: pos } }
			: { axis, pos, a: { x: pos, y: outer.minY }, b: { x: pos, y: outer.maxY } });
	};
	for (const { p, side } of vcutSides) {
		if (side === 'top')
			addVcut('h', p.bbox.maxY);
		else if (side === 'bottom')
			addVcut('h', p.bbox.minY);
		else if (side === 'left')
			addVcut('v', p.bbox.minX);
		else addVcut('v', p.bbox.maxX);
	}
	for (const v of layout.vcuts) addVcut(v.axis, mm(v.pos));

	// --- frame cuts (break the full frame at its inner corners) ----------------
	const fc = cfg.frame.cuts ?? 'none';
	const cutDrill = mm(cfg.mousebites.drill);
	const cutPitch = mm(cfg.mousebites.pitch);
	const holeGap = mm(cfg.fab.minHoleGap ?? 0.3);
	/** Set while a rail cut row is emitted, so its segments can be dragged in the editor. */
	let cutSrc: { axis: 'v' | 'h'; pos: number; uid?: string; auto?: boolean } | undefined;
	const row = (a: Pt, b: Pt) => {
		const full = Math.hypot(b.x - a.x, b.y - a.y);
		// keep the end holes a fab gap inside the outline (rail edges / routing channel):
		// hole-to-outline DRC, and a thin web keeps the rail stiff until it is broken
		const inset = cutDrill / 2 + holeGap;
		const rid = ++rowSeq;
		if (full > 2 * inset) {
			const ux = (b.x - a.x) / full;
			const uy = (b.y - a.y) / full;
			const a2 = { x: a.x + ux * inset, y: a.y + uy * inset };
			const len = full - 2 * inset;
			const n = Math.max(1, Math.min(Math.round(len / cutPitch), Math.floor(len / (cutDrill + holeGap))));
			for (let k = 0; k <= n; k++) geo.holes.push({ x: a2.x + ux * (len * k) / n, y: a2.y + uy * (len * k) / n, d: cutDrill, kind: 'mousebite', row: rid, rail: true });
		}
		else if (full > 2 * holeGap + cutDrill - 1e-6) {
			geo.holes.push({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: cutDrill, kind: 'mousebite', row: rid, rail: true });
		}
		geo.frameCuts.push([a, b]);
		if (cutSrc)
			geo.railCutSegs.push({ a, b, ...cutSrc });
	};
	const cutXs: Array<number> = [];
	const cutYs: Array<number> = [];
	if (fc !== 'none') {
		if (type !== 'full' || fill) {
			issues.push({ level: 'info', msg: 'Frame cuts apply to a full frame (not rails only or solid panels); none added' });
		}
		else {
			if (fc === 'v' || fc === 'both')
				cutXs.push(outer.minX + wV, outer.maxX - wV);
			if (fc === 'h' || fc === 'both')
				cutYs.push(outer.minY + wH, outer.maxY - wH);
			if (cfg.frame.cutType === 'vcut') {
				const before = geo.tabs.length;
				for (const x of cutXs) addVcut('v', x);
				for (const y of cutYs) addVcut('h', y);
				// a full-length V-cut along the rail's inner edge also scores the tabs that land on it
				const hitTabs = geo.tabs.slice(0, before).filter((t) => {
					const b = mpBBox([t.poly]);
					return cutXs.some(x => b.minX < x - 1 && b.maxX > x + 1) || cutYs.some(y => b.minY < y - 1 && b.maxY > y + 1);
				}).length;
				if (hitTabs)
					issues.push({ level: 'warning', msg: `Frame V-cuts run across ${hitTabs} tab(s) where they meet the frame; consider mousebite frame cuts` });
			}
			else {
				for (const x of cutXs) {
					row({ x, y: outer.maxY - wH }, { x, y: outer.maxY });
					row({ x, y: outer.minY }, { x, y: outer.minY + wH });
				}
				for (const y of cutYs) {
					row({ x: outer.minX, y }, { x: outer.minX + wV, y });
					row({ x: outer.maxX - wV, y }, { x: outer.maxX, y });
				}
			}
		}
	}
	// frame cut geometry for clearance checks: full lines for V-cuts, rail segments for mousebites
	const cutSegs: Array<[Pt, Pt]> = cfg.frame.cutType === 'vcut'
		? [...cutXs.map(x => [{ x, y: outer.minY }, { x, y: outer.maxY }] as [Pt, Pt]), ...cutYs.map(y => [{ x: outer.minX, y }, { x: outer.maxX, y }] as [Pt, Pt])]
		: geo.frameCuts;
	const clearOfCuts = (q: Pt, r: number) => distanceToSegments(q.x, q.y, cutSegs) > r;

	// --- rails: tooling holes, fiducials, label ------------------------------
	const rails: Array<{ horizontal: boolean; edge: number; inward: number; width: number }> = [];
	if (type === 'tb' || type === 'full') {
		rails.push({ horizontal: true, edge: outer.maxY, inward: -1, width: wH }, { horizontal: true, edge: outer.minY, inward: 1, width: wH });
	}
	else if (type === 'lr') {
		rails.push({ horizontal: false, edge: outer.minX, inward: 1, width: wV }, { horizontal: false, edge: outer.maxX, inward: -1, width: wV });
	}
	const railPt = (r: typeof rails[number], fromStart: boolean, endOff: number, edgeOff: number): Pt => {
		const across = r.edge + r.inward * edgeOff;
		if (r.horizontal)
			return { x: fromStart ? outer.minX + endOff : outer.maxX - endOff, y: across };
		return { x: across, y: fromStart ? outer.minY + endOff : outer.maxY - endOff };
	};
	if (cfg.tooling.enabled) {
		if (!rails.length) {
			issues.push({ level: 'info', msg: 'Tooling holes need a frame or rails; none added' });
		}
		else {
			const d = mm(cfg.tooling.diameter);
			let endOff = mm(cfg.tooling.endOffset);
			// keep tooling holes off the frame cuts: move them into the frame corners
			if (!rails.every(r => [true, false].every(s => clearOfCuts(railPt(r, s, endOff, mm(cfg.tooling.edgeOffset)), d / 2 + mm(0.5))))) {
				endOff = Math.min(wH, wV) / 2;
				issues.push({ level: 'info', msg: 'Tooling holes moved into the frame corners to stay clear of the frame cuts' });
			}
			for (const r of rails) {
				for (const s of [true, false]) {
					const q = railPt(r, s, endOff, mm(cfg.tooling.edgeOffset));
					geo.holes.push({ ...q, d, kind: 'tooling', mask: mm(Math.max(0, cfg.tooling.maskExpansion ?? 0)) });
				}
			}
			if (mm(cfg.tooling.edgeOffset + cfg.tooling.diameter / 2) > Math.min(...rails.map(r => r.width)))
				issues.push({ level: 'warning', msg: 'Tooling holes do not fit inside the rail width' });
			if (cfg.fab.name === 'JLCPCB' && Math.abs(cfg.tooling.diameter - 1.152) > 0.001)
				issues.push({ level: 'warning', msg: `JLCPCB's SMT line recognises only 1.152 mm non-plated tooling holes; ${cfg.tooling.diameter} mm holes will be ignored and JLCPCB adds its own` });
		}
	}
	if (cfg.fiducials.enabled) {
		if (!rails.length) {
			issues.push({ level: 'info', msg: 'Fiducials need a frame or rails; none added' });
		}
		else {
			const f = cfg.fiducials;
			const spots: Array<Pt> = [
				railPt(rails[0], true, mm(f.endOffset), mm(f.edgeOffset)),
				railPt(rails[0], false, mm(f.endOffset), mm(f.edgeOffset)),
				railPt(rails[1], true, mm(f.endOffset), mm(f.edgeOffset)),
			];
			// 4th one: opposite corner, shifted along the rail so no rotation / flip maps the set onto itself
			if ((f.count ?? 4) === 4)
				spots.push(railPt(rails[1], false, mm(f.endOffset + (f.asymOffset ?? 5)), mm(f.edgeOffset)));
			if (!spots.every(q => clearOfCuts(q, mm(f.diameter / 2 + 0.4))))
				issues.push({ level: 'warning', msg: 'A fiducial sits on a frame cut; increase the fiducial end offset' });
			const bottomParts = placed.filter(p => (p.board.bottomComponents ?? 0) > 0).map(p => p.board.name);
			const both = f.sides === 'both' || (f.sides === 'auto' && bottomParts.length > 0);
			if (f.sides === 'auto' && both)
				issues.push({ level: 'info', msg: `Fiducials on top and bottom: ${[...new Set(bottomParts)].join(', ')} ha${bottomParts.length > 1 ? 've' : 's'} bottom-side parts` });
			if (f.sides === 'top' && bottomParts.length)
				issues.push({ level: 'warning', msg: `${[...new Set(bottomParts)].join(', ')} ha${bottomParts.length > 1 ? 've' : 's'} bottom-side parts but fiducials are top only (Panel → Fiducial sides)` });
			for (const s of spots) {
				geo.fiducials.push({ ...s, d: mm(f.diameter), opening: mm(f.opening), layer: 1 });
				if (both)
					geo.fiducials.push({ ...s, d: mm(f.diameter), opening: mm(f.opening), layer: 2 });
			}
			if (mm(f.edgeOffset + f.opening / 2) > Math.min(...rails.map(r => r.width)) + 0.01)
				issues.push({ level: 'warning', msg: 'Fiducial mask opening does not fit inside the rail width' });
		}
	}
	if (cfg.label.enabled && rails.length) {
		const text = cfg.label.text || cfg.name;
		const size = 45; // mil (EasyEDA default silkscreen text height)
		const r = rails[1];
		if (r.horizontal) {
			const approxW = text.length * size * 0.75;
			geo.label = { x: (outer.minX + outer.maxX) / 2 - approxW / 2, y: r.edge + r.inward * (r.width / 2) - size / 2, text, size };
		}
		else {
			geo.label = { x: r.edge + r.inward * (r.width / 2), y: (outer.minY + outer.maxY) / 2, text, size };
		}
	}

	// --- rail cuts: evenly spaced + manual (break rails into short pieces) -------
	// solid panels: the scrap sheet acts as the rails on every side
	const hasH = fill || type === 'tb' || type === 'full';
	const hasV = fill || type === 'lr' || type === 'full';
	const railFeatures: Array<{ p: Pt; r: number }> = [
		...geo.holes.filter(h => h.kind === 'tooling').map(h => ({ p: { x: h.x, y: h.y } as Pt, r: h.d / 2 })),
		...geo.fiducials.map(f => ({ p: { x: f.x, y: f.y } as Pt, r: f.opening / 2 })),
	];
	const nearFeature = (axis: 'v' | 'h', pos: number) => railFeatures.some(f => Math.abs((axis === 'v' ? f.p.x : f.p.y) - pos) < f.r + cutDrill / 2 + mm(0.5));
	/** Solid panel: mousebite row along a scrap interval of the cut line. */
	const scrapRow = (axis: 'v' | 'h', pos: number, [a, b]: [number, number]) => {
		if (axis === 'v')
			row({ x: pos, y: a }, { x: pos, y: b });
		else row({ x: a, y: pos }, { x: b, y: pos });
	};
	const emitRailCut = (axis: 'v' | 'h', pos: number, only?: 'top' | 'bottom' | 'left' | 'right', at?: number) => {
		if (cfg.frame.cutType === 'vcut') {
			addVcut(axis, pos);
			if (cutSrc)
				geo.railCutSegs.push(axis === 'v' ? { a: { x: pos, y: outer.minY }, b: { x: pos, y: outer.maxY }, ...cutSrc } : { a: { x: outer.minX, y: pos }, b: { x: outer.maxX, y: pos }, ...cutSrc });
			return;
		}
		if (fill) {
			// from the clicked point (or from each panel edge) through the scrap up to the routing channels
			const iv = lineIntervals(frame, axis, pos);
			const lo = axis === 'v' ? outer.minY : outer.minX;
			const hi = axis === 'v' ? outer.maxY : outer.maxX;
			const pick = (v: number) => iv.find(([p0, p1]) => v >= p0 - 1 && v <= p1 + 1);
			const wanted: Array<[number, number] | undefined> = at !== undefined
				? [pick(at)]
				: [
						!only || only === 'top' || only === 'right' ? pick(hi - 1) : undefined,
						!only || only === 'bottom' || only === 'left' ? pick(lo + 1) : undefined,
					];
			const seen = new Set<string>();
			for (const w2 of wanted) {
				if (!w2 || seen.has(w2.join()))
					continue;
				seen.add(w2.join());
				scrapRow(axis, pos, w2);
			}
			return;
		}
		if (axis === 'v') {
			if (!only || only === 'top')
				row({ x: pos, y: outer.maxY - wH }, { x: pos, y: outer.maxY });
			if (!only || only === 'bottom')
				row({ x: pos, y: outer.minY }, { x: pos, y: outer.minY + wH });
		}
		else {
			if (!only || only === 'left')
				row({ x: outer.minX, y: pos }, { x: outer.minX + wV, y: pos });
			if (!only || only === 'right')
				row({ x: outer.maxX - wV, y: pos }, { x: outer.maxX, y: pos });
		}
	};
	const spacing = mm(cfg.frame.cutSpacing ?? 0);
	if (spacing > 0) {
		if (!hasH && !hasV) {
			issues.push({ level: 'info', msg: 'Rail cuts need rails, a frame or a solid panel; none added' });
		}
		else {
			const along = (axis: 'v' | 'h') => {
				const lo = axis === 'v' ? outer.minX : outer.minY;
				const hi = axis === 'v' ? outer.maxX : outer.maxY;
				const L = hi - lo;
				const n = Math.max(1, Math.round(L / spacing));
				for (let k = 1; k < n; k++) {
					let pos = lo + (L * k) / n;
					// step aside from tooling holes / fiducials
					for (const d of [0, 1, -1, 2, -2, 3, -3].map(v => v * mm(1.5))) {
						if (!nearFeature(axis, pos + d)) {
							pos += d;
							break;
						}
					}
					if (!nearFeature(axis, pos)) {
						cutSrc = { axis, pos, auto: true };
						emitRailCut(axis, pos);
						cutSrc = undefined;
					}
				}
			};
			if (hasH)
				along('v');
			if (hasV)
				along('h');
		}
	}
	for (const rc of layout.railCuts ?? []) {
		const pos = mm(rc.pos);
		if ((rc.axis === 'v' && !hasH) || (rc.axis === 'h' && !hasV)) {
			issues.push({ level: 'warning', msg: 'A rail cut is not on any rail (frame type changed?)', at: rc.axis === 'v' ? { x: pos, y: outer.maxY } : { x: outer.minX, y: pos } });
			continue;
		}
		const before = geo.frameCuts.length;
		cutSrc = { axis: rc.axis, pos, uid: rc.uid };
		emitRailCut(rc.axis, pos, rc.rail, rc.at !== undefined ? mm(rc.at) : undefined);
		cutSrc = undefined;
		// warn only if the emitted cut really passes a tooling hole / fiducial
		const segs: Array<[Pt, Pt]> = cfg.frame.cutType === 'vcut'
			? [rc.axis === 'v' ? [{ x: pos, y: outer.minY }, { x: pos, y: outer.maxY }] : [{ x: outer.minX, y: pos }, { x: outer.maxX, y: pos }]]
			: geo.frameCuts.slice(before);
		const hit = railFeatures.find(f => distanceToSegments(f.p.x, f.p.y, segs) < f.r + cutDrill / 2 + mm(0.3));
		if (hit)
			issues.push({ level: 'warning', msg: 'A rail cut runs through a tooling hole or fiducial', at: hit.p });
	}

	// --- substrate -----------------------------------------------------------
	const parts: Array<MultiPolygon> = [...live.map(p => p.region), frame, geo.tabs.map(t => t.poly)].filter(x => x.length);
	let substrate = polygonClipping.union(parts[0], ...parts.slice(1));
	substrate = millFillets(substrate, geo, frame, mm(cfg.millRadius ?? 0));
	if (cfg.frame.radius > 0 && type !== 'none')
		substrate = polygonClipping.intersection(substrate, [roundedRectPoly(outer.minX, outer.minY, outer.maxX, outer.maxY, mm(cfg.frame.radius))]);
	// drop microscopic slivers left by boolean ops (< ~0.05 mm²)
	geo.substrate = substrate.filter(poly => Math.abs(ringAreaRaw(poly[0])) > 80);

	// rail / scrap cut holes must keep the fab gap to every outline (hole-to-outline DRC)
	{
		const g = mm(cfg.fab.minHoleGap ?? 0.3);
		const n0 = geo.holes.length;
		geo.holes = geo.holes.filter(h => !h.rail || distToBoundary(h.x, h.y, geo.substrate) - h.d / 2 >= g - 0.02);
		if (geo.holes.length < n0)
			issues.push({ level: 'info', msg: `${n0 - geo.holes.length} rail cut hole(s) left out: closer than ${cfg.fab.minHoleGap ?? 0.3} mm to an outline` });
	}
	geo.holes = spaceHoles(geo.holes, mm(cfg.fab.minHoleGap ?? 0.3), issues);
	if (cfg.mousebites.enabled && cfg.mousebites.pitch - cfg.mousebites.drill < (cfg.fab.minHoleGap ?? 0.3) - 1e-6)
		issues.push({ level: 'warning', msg: `Mousebite pitch ${cfg.mousebites.pitch} mm leaves ${(cfg.mousebites.pitch - cfg.mousebites.drill).toFixed(2)} mm between ${cfg.mousebites.drill} mm holes; ${cfg.fab.name} needs ≥ ${cfg.fab.minHoleGap ?? 0.3} mm (hole-to-hole DRC)` });

	validate(geo, layout);
	return geo;
}

function validate(geo: PanelGeometry, layout: PanelLayout): void {
	const { issues, placed } = geo;
	const cfg = layout.config;
	const fab = cfg.fab;
	const live = placed.filter(p => p.region.length);
	const wMm = toMm(geo.outer.maxX - geo.outer.minX);
	const hMm = toMm(geo.outer.maxY - geo.outer.minY);

	// spacing / overlaps
	const vcutTouch = (a: PlacedBoard, b: PlacedBoard) => geo.vcuts.length > 0 && Object.values(a.inst.sides ?? {}).includes('vcut') && Object.values(b.inst.sides ?? {}).includes('vcut');
	for (let i = 0; i < live.length; i++) {
		for (let j = i + 1; j < live.length; j++) {
			const a = live[i];
			const b = live[j];
			if (!bboxOverlap(a.bbox, b.bbox, mm(cfg.spacing)))
				continue;
			if (bboxOverlap(a.bbox, b.bbox, -0.5) && polygonClipping.intersection(a.region, b.region).some(p => Math.abs(ringAreaRaw(p[0])) > 10)) {
				issues.push({ level: 'error', msg: `${a.board.name} (${a.tag}) overlaps ${b.board.name} (${b.tag})`, at: center(a.bbox) });
				continue;
			}
			const d = minRegionDistance(a.region, b.region);
			if (vcutTouch(a, b))
				continue;
			if (toMm(d) < fab.minSpacing - 0.01)
				issues.push({ level: 'warning', msg: `${a.tag} and ${b.tag} are ${toMm(d).toFixed(2)} mm apart; ${fab.name} needs ≥ ${fab.minSpacing} mm for routing`, at: center(a.bbox) });
		}
	}

	// every piece must be held by something
	for (const pc of geo.pieces) {
		const holding = geo.tabs.filter(t => t.owner === pc.index || t.links.includes(pc.index) || t.owner === -100 - pc.board).length;
		const held = holding > 0;
		if (holding === 1) {
			const p = placed[pc.board];
			issues.push({ level: 'warning', msg: `${p.board.name} (${p.tag})${p.region.length > 1 ? ` piece ${pc.index}` : ''} is held by a single tab`, at: center(pc.bbox) });
		}
		if (!held) {
			const p = placed[pc.board];
			issues.push({ level: 'error', msg: `${p.board.name} (${p.tag})${p.region.length > 1 ? ` piece ${pc.index}` : ''} has no tabs; it would fall out of the panel`, at: center(pc.bbox) });
		}
	}

	// the whole panel must be one connected piece
	if (geo.substrate.length > 1) {
		const sorted = [...geo.substrate].sort((a, b) => Math.abs(ringAreaRaw(b[0])) - Math.abs(ringAreaRaw(a[0])));
		for (const poly of sorted.slice(1)) {
			const names = live.filter(p => p.region.some(r => pointInMP(r[0][0][0], r[0][0][1], [poly]))).map(p => `${p.tag}`);
			issues.push({ level: 'error', msg: `The panel falls apart: a separate piece${names.length ? ` with ${names.join(', ')}` : ''} is not connected to the rest (add tabs, a frame or move boards closer)`, at: center(mpBBox([poly])) });
		}
	}

	// V-cuts
	const sorted = { h: [] as Array<number>, v: [] as Array<number> };
	for (const v of geo.vcuts) {
		sorted[v.axis].push(v.pos);
		for (const p of live) {
			if (v.axis === 'h' ? (v.pos <= p.bbox.minY + 1 || v.pos >= p.bbox.maxY - 1) : (v.pos <= p.bbox.minX + 1 || v.pos >= p.bbox.maxX - 1))
				continue;
			// line passes through the bbox: check for interior points
			const lo = v.axis === 'h' ? p.bbox.minX : p.bbox.minY;
			const hi = v.axis === 'h' ? p.bbox.maxX : p.bbox.maxY;
			for (let s = lo; s <= hi; s += mm(0.5)) {
				const x = v.axis === 'h' ? s : v.pos;
				const y = v.axis === 'h' ? v.pos : s;
				if (pointInMP(x, y, p.region) && distToBoundary(x, y, p.region) > mm(0.05)) {
					issues.push({ level: 'error', msg: `V-cut ${v.axis === 'h' ? 'y' : 'x'}=${toMm(v.pos).toFixed(2)} mm cuts through ${p.board.name} (${p.tag})`, at: { x, y } });
					break;
				}
			}
		}
	}
	for (const axis of ['h', 'v'] as const) {
		const s = sorted[axis].sort((a, b) => a - b);
		for (let k = 1; k < s.length; k++) {
			const gap = toMm(s[k] - s[k - 1]);
			if (gap > 0.01 && gap < fab.minVcutSpacing)
				issues.push({ level: 'warning', msg: `Parallel V-cuts are ${gap.toFixed(2)} mm apart; ${fab.name} needs ≥ ${fab.minVcutSpacing} mm` });
		}
	}
	if (geo.vcuts.length) {
		const [minW, minH] = fab.minVcutPanel;
		const [maxW, maxH] = fab.maxVcutPanel;
		if (wMm < minW || hMm < minH)
			issues.push({ level: 'error', msg: `V-cut panels must be at least ${minW}×${minH} mm (${fab.name}); this one is ${wMm.toFixed(1)}×${hMm.toFixed(1)} mm` });
		if (wMm > maxW || hMm > maxH)
			issues.push({ level: 'error', msg: `V-cut panels must be at most ${maxW}×${maxH} mm (${fab.name})` });
	}
	const [mxW, mxH] = fab.maxPanel;
	if ((mxW && wMm > mxW) || (mxH && hMm > mxH))
		issues.push({ level: 'error', msg: `Panel exceeds ${fab.name} maximum ${mxW}×${mxH} mm` });
	const bit = 2 * (cfg.millRadius ?? 0);
	if (bit > 0) {
		const gaps: Array<[string, number]> = cfg.frame.fill ? [['Cut width', cfg.frame.cutWidth]] : [['Board spacing', cfg.spacing], ['Gap to frame', cfg.frame.margin ?? cfg.spacing]];
		for (const [name, v] of gaps) {
			if (v > 0 && v < bit - 1e-6)
				issues.push({ level: 'warning', msg: `${name} ${v} mm is narrower than the ${bit} mm router bit (mill radius ${cfg.millRadius} mm)` });
		}
	}
	if (cfg.frame.fill && cfg.frame.cutWidth < fab.minSpacing)
		issues.push({ level: 'warning', msg: `Cut width ${cfg.frame.cutWidth} mm is narrower than the ${fab.minSpacing} mm ${fab.name} routes` });
	if (cfg.tabs.width < fab.minTabWidth)
		issues.push({ level: 'warning', msg: `Tab width ${cfg.tabs.width} mm is below the ${fab.minTabWidth} mm ${fab.name} recommends for tabs with stamp holes` });

	// layer stack consistency
	const stacks = new Set(live.map(p => p.board.copperLayers.join(',')));
	if (stacks.size > 1)
		issues.push({ level: 'warning', msg: `Boards use different copper layer counts (${[...new Set(live.map(p => p.board.copperLayers.length))].join(' / ')}); the panel will use the largest stack` });

	issues.push({ level: 'info', msg: `Panel ${wMm.toFixed(1)} × ${hMm.toFixed(1)} mm, ${live.length} boards, ${geo.tabs.length} tabs, ${geo.holes.filter(h => h.kind === 'mousebite').length} mousebite holes, ${geo.vcuts.length} V-cuts` });
}

function center(b: BBox): Pt {
	return { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
}

function ringAreaRaw(r: Array<[number, number]>): number {
	let a = 0;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1];
	return a / 2;
}

export function distanceToSegments(x: number, y: number, segs: Array<[Pt, Pt]>): number {
	let best = Infinity;
	for (const [a, b] of segs) best = Math.min(best, distPointSeg(x, y, a.x, a.y, b.x, b.y));
	return best;
}

/**
 * Keep drilled holes at least `gap` apart edge to edge (fab DRC "hole to hole").
 * Tooling holes win over mousebites, regular mousebites over prolonged ones;
 * exact duplicates (two tab rows / frame cuts meeting) collapse into one.
 */
export function spaceHoles(holes: Array<Hole>, gap: number, issues?: Array<Issue>): Array<Hole> {
	const rank = (h: Hole) => (h.kind === 'tooling' ? 0 : h.extra ? 2 : 1);
	const order = holes.map((h, i) => ({ h, i })).sort((a, b) => rank(a.h) - rank(b.h) || a.i - b.i);
	const cell = mm(3);
	const grid = new Map<string, Array<Hole>>();
	const key = (x: number, y: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
	const keep = new Set<Hole>();
	let dropped = 0;
	for (const { h } of order) {
		const cx = Math.floor(h.x / cell);
		const cy = Math.floor(h.y / cell);
		let ok = true;
		for (let dx = -1; dx <= 1 && ok; dx++) {
			for (let dy = -1; dy <= 1 && ok; dy++) {
				for (const o of grid.get(`${cx + dx},${cy + dy}`) ?? []) {
					if (o.row !== undefined && o.row === h.row)
						continue;
					if (Math.hypot(o.x - h.x, o.y - h.y) - (o.d + h.d) / 2 < gap - 0.01) {
						ok = false;
						break;
					}
				}
			}
		}
		if (!ok) {
			dropped++;
			continue;
		}
		keep.add(h);
		const k = key(h.x, h.y);
		const list = grid.get(k) ?? [];
		list.push(h);
		grid.set(k, list);
	}
	if (dropped && issues)
		issues.push({ level: 'info', msg: `${dropped} mousebite hole(s) dropped: closer than ${toMm(gap).toFixed(2)} mm to another hole` });
	return holes.filter(h => keep.has(h));
}
