import type { BBox, FlatPath, MultiPolygon, Pt } from './geom';
import type { Doc, Rec } from './source';
/**
 * Board loading: parses a PCB source and extracts its outline region.
 */
import polygonClipping from 'polygon-clipping';
import { flattenFlatPath, isMultiPath, mm, mpBBox, ringArea, simplifyRing, toRing, Xform } from './geom';
import { findPcbDoc, liveRecs, parseSource } from './source';

export const LAYER_OUTLINE = 11;
export const LAYER_MULTI = 12;
export const LAYER_DOCUMENT = 13;
export const LAYER_TOP = 1;
export const LAYER_BOTTOM = 2;
export const LAYER_TOP_SILK = 3;

export interface Board {
	id: string;
	name: string;
	docs: Array<Doc>;
	pcb: Doc;
	/** Board substrate region in board-local coordinates. */
	region: MultiPolygon;
	bbox: BBox;
	center: Pt;
	componentCount: number;
	/** Components placed on the bottom side. */
	bottomComponents: number;
	/** Copper layer ids in use (1, 2 and enabled inner layers). */
	copperLayers: Array<number>;
	warnings: Array<string>;
}

const JOIN_TOL = 0.6; // mil

function samePt(a: Pt, b: Pt, tol = JOIN_TOL): boolean {
	return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;
}

/** Chain open polylines into closed loops. */
export function chainLoops(pieces: Array<{ closed: boolean; pts: Array<Pt> }>, warnings: Array<string>): Array<Array<Pt>> {
	const loops: Array<Array<Pt>> = [];
	const open: Array<Array<Pt>> = [];
	for (const p of pieces) {
		if (p.closed)
			loops.push(p.pts);
		else if (p.pts.length > 1 && samePt(p.pts[0], p.pts[p.pts.length - 1]) && p.pts.length > 3)
			loops.push(p.pts.slice(0, -1));
		else if (p.pts.length > 1)
			open.push(p.pts);
	}
	const used = Array.from({ length: open.length }).fill(false) as Array<boolean>;
	for (let s = 0; s < open.length; s++) {
		if (used[s])
			continue;
		used[s] = true;
		const chain = [...open[s]];
		let progressed = true;
		while (progressed && !samePt(chain[0], chain[chain.length - 1])) {
			progressed = false;
			const end = chain[chain.length - 1];
			for (let k = 0; k < open.length; k++) {
				if (used[k])
					continue;
				const seg = open[k];
				if (samePt(seg[0], end)) {
					chain.push(...seg.slice(1));
				}
				else if (samePt(seg[seg.length - 1], end)) {
					chain.push(...[...seg].reverse().slice(1));
				}
				else {
					continue;
				}
				used[k] = true;
				progressed = true;
				break;
			}
		}
		if (samePt(chain[0], chain[chain.length - 1]) && chain.length > 3) {
			chain.pop();
			loops.push(chain);
		}
		else {
			warnings.push(`Open outline segment near (${chain[0].x.toFixed(1)}, ${chain[0].y.toFixed(1)}) mil ignored`);
		}
	}
	return loops;
}

export function outlineRegion(pcb: Doc, warnings: Array<string>): MultiPolygon {
	const pieces: Array<{ closed: boolean; pts: Array<Pt> }> = [];
	for (const r of liveRecs(pcb)) {
		if (r.b?.layerId !== LAYER_OUTLINE)
			continue;
		if (r.h.type !== 'POLY' && r.h.type !== 'FILL')
			continue;
		const path = r.b.path;
		if (!Array.isArray(path))
			continue;
		const flats: Array<FlatPath> = isMultiPath(path) ? path : [path as FlatPath];
		for (const f of flats) pieces.push(...flattenFlatPath(f));
	}
	const loops = chainLoops(pieces, warnings).filter(l => Math.abs(ringArea(l)) > 1);
	if (!loops.length)
		return [];
	// Even-odd combination: XOR all loops so nested contours become holes.
	let mp: MultiPolygon = [[simplifyRing(toRing(loops[0]))]];
	for (let k = 1; k < loops.length; k++) mp = polygonClipping.xor(mp, [[simplifyRing(toRing(loops[k]))]]);
	return mp;
}

export function loadBoard(id: string, name: string, source: string): Board {
	const warnings: Array<string> = [];
	const docs = parseSource(source);
	const pcb = findPcbDoc(docs);
	if (!pcb)
		throw new Error(`"${name}": source has no PCB document`);
	const region = outlineRegion(pcb, warnings);
	if (!region.length)
		warnings.push('No closed board outline found on the Board Outline layer');
	const bbox = mpBBox(region);
	const center = region.length ? { x: (bbox.minX + bbox.maxX) / 2, y: (bbox.minY + bbox.maxY) / 2 } : { x: 0, y: 0 };
	let componentCount = 0;
	let bottomComponents = 0;
	const copper = new Set<number>([LAYER_TOP, LAYER_BOTTOM]);
	for (const r of liveRecs(pcb)) {
		if (r.h.type === 'COMPONENT') {
			componentCount++;
			if (r.b?.layerId === LAYER_BOTTOM)
				bottomComponents++;
		}
		if (r.h.type === 'LAYER' && r.b.layerType === 'SIGNAL' && r.b.use)
			copper.add(r.b.layerId);
	}
	return { id, name, docs, pcb, region, bbox, center, componentCount, bottomComponents, copperLayers: [...copper].sort((a, b) => a - b), warnings };
}

/** Light-weight copper/feature extraction for clearance checks & preview (board-local). */
export interface Feature { kind: 'copper' | 'hole' | 'comp'; x: number; y: number; r: number }

export function boardFeatures(b: Board): Array<Feature> {
	const out: Array<Feature> = [];
	for (const r of liveRecs(b.pcb) as Array<Rec>) {
		const o = r.b;
		switch (r.h.type) {
			case 'VIA':
				out.push({ kind: 'copper', x: o.centerX, y: o.centerY, r: (o.viaDiameter ?? 0) / 2 });
				break;
			case 'PAD':
				out.push({ kind: 'copper', x: o.centerX, y: o.centerY, r: Math.max(o.defaultPad?.width ?? 0, o.defaultPad?.height ?? 0) / 2 });
				break;
			case 'LINE':
				if (o.layerId === LAYER_TOP || o.layerId === LAYER_BOTTOM || (o.layerId >= 15 && o.layerId <= 46)) {
					const n = Math.max(1, Math.ceil(Math.hypot(o.endX - o.startX, o.endY - o.startY) / 20));
					for (let k = 0; k <= n; k++) out.push({ kind: 'copper', x: o.startX + ((o.endX - o.startX) * k) / n, y: o.startY + ((o.endY - o.startY) * k) / n, r: o.width / 2 });
				}
				break;
			case 'COMPONENT':
				out.push({ kind: 'comp', x: o.x, y: o.y, r: 0 });
				break;
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// instances that stand for one piece of a multi-piece board
// ---------------------------------------------------------------------------
export interface InstLike { boardId: string; x: number; y: number; rot: number; piece?: number }

/** Board-local region of an instance (whole board, or one piece). */
export function instRegion(board: Board, inst: { piece?: number }): MultiPolygon {
	if (inst.piece === undefined)
		return board.region;
	const poly = board.region[inst.piece];
	return poly ? [poly] : [];
}

/** Board-local pivot: board centre, or the piece's bbox centre. */
export function instPivot(board: Board, inst: { piece?: number }): Pt {
	if (inst.piece === undefined)
		return board.center;
	const b = mpBBox(instRegion(board, inst));
	return Number.isFinite(b.minX) ? { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 } : board.center;
}

/** Board-local -> panel transform of an instance (x, y = pivot position in mm). */
export function instXform(inst: InstLike, board: Board): Xform {
	return new Xform(inst.rot, instPivot(board, inst), { x: mm(inst.x), y: mm(inst.y) });
}

/** Which piece (index into board.region) a board-local point belongs to: inside, else nearest. */
export function pieceAt(board: Board, x: number, y: number): number {
	let best = 0;
	let bestD = Infinity;
	board.region.forEach((poly, k) => {
		if (bestD === 0)
			return;
		const mp: MultiPolygon = [poly];
		const d = pointInPoly(x, y, poly) ? 0 : distToPoly(x, y, mp);
		if (d < bestD) {
			bestD = d;
			best = k;
		}
	});
	return best;
}

function pointInPoly(x: number, y: number, poly: MultiPolygon[number]): boolean {
	const inRing = (r: Array<[number, number]>) => {
		let inside = false;
		for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
			const [xi, yi] = r[i];
			const [xj, yj] = r[j];
			if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
				inside = !inside;
		}
		return inside;
	};
	if (!poly.length || !inRing(poly[0]))
		return false;
	return !poly.slice(1).some(inRing);
}

function distToPoly(x: number, y: number, mp: MultiPolygon): number {
	let best = Infinity;
	for (const poly of mp) {
		for (const ring of poly) {
			for (let i = 0; i + 1 < ring.length; i++) {
				const [x1, y1] = ring[i];
				const [x2, y2] = ring[i + 1];
				const ex = x2 - x1;
				const ey = y2 - y1;
				const l2 = ex * ex + ey * ey;
				let t = l2 > 0 ? ((x - x1) * ex + (y - y1) * ey) / l2 : 0;
				t = Math.max(0, Math.min(1, t));
				best = Math.min(best, Math.hypot(x - (x1 + t * ex), y - (y1 + t * ey)));
			}
		}
	}
	return best;
}

export interface PieceAssignment {
	/** record -> piece index (records shared by all pieces are absent) */
	of: Map<Rec, number>;
	/** records whose points lie on more than one piece */
	spanning: Array<Rec>;
}

const assignCache = new WeakMap<Board, PieceAssignment>();

/** Assign every PCB primitive of a multi-piece board to the piece it sits on. */
export function assignPieces(board: Board): PieceAssignment {
	const hit = assignCache.get(board);
	if (hit)
		return hit;
	const of = new Map<Rec, number>();
	const spanning: Array<Rec> = [];
	const recs = liveRecs(board.pcb);
	const byId = new Map<string, number>();
	const pts = (r: Rec): Array<[number, number]> => {
		const o = r.b;
		const out: Array<[number, number]> = [];
		const pair = (kx: string, ky: string) => {
			if (typeof o[kx] === 'number' && typeof o[ky] === 'number')
				out.push([o[kx], o[ky]]);
		};
		switch (r.h.type) {
			case 'LINE':
			case 'ARC':
				pair('startX', 'startY');
				pair('endX', 'endY');
				break;
			case 'VIA':
			case 'PAD':
				pair('centerX', 'centerY');
				break;
			case 'POLY':
			case 'FILL':
			case 'POUR':
			case 'REGION': {
				const flats: Array<FlatPath> = isMultiPath(o.path) ? o.path : Array.isArray(o.path) ? [o.path] : [];
				for (const f of flats) {
					for (const pc of flattenFlatPath(f)) {
						for (const p of pc.pts) out.push([p.x, p.y]);
					}
				}
				break;
			}
			default:
				pair('x', 'y');
				pair('centerX', 'centerY');
				pair('startX', 'startY');
				pair('endX', 'endY');
		}
		return out;
	};
	const assign = (r: Rec, p: Array<[number, number]>) => {
		if (!p.length)
			return;
		const counts = new Map<number, number>();
		for (const [x, y] of p) {
			const k = pieceAt(board, x, y);
			counts.set(k, (counts.get(k) ?? 0) + 1);
		}
		const k = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
		of.set(r, k);
		if (counts.size > 1 && r.b?.layerId !== LAYER_OUTLINE)
			spanning.push(r);
		if (typeof r.h.id === 'string')
			byId.set(r.h.id, k);
	};
	const second: Array<Rec> = [];
	for (const r of recs) {
		if (['NET', 'RULE_SELECTOR', 'GROUP', 'LAYER', 'LAYER_PHYS', 'RULE', 'CANVAS', 'META', 'PRIMITIVE', 'ACTIVE_LAYER', 'RULE_TEMPLATE', 'SILK_OPTS', 'D3_ATTRIBUTE', 'PREFERENCE', 'PANELIZE', 'DELETE_DOC'].includes(r.h.type))
			continue;
		if (r.h.type === 'PAD_NET' || r.h.type === 'POURED' || (r.h.type === 'ATTR' && r.b?.parentId)) {
			second.push(r);
			continue;
		}
		assign(r, pts(r));
	}
	for (const r of second) {
		let owner: string | undefined;
		if (r.h.type === 'ATTR') {
			owner = r.b.parentId;
		}
		else if (typeof r.h.id === 'string' && r.h.id.startsWith('[')) {
			try {
				owner = JSON.parse(r.h.id)[1];
			}
			catch {}
		}
		const k = owner !== undefined ? byId.get(owner) : undefined;
		if (k !== undefined)
			of.set(r, k);
		else assign(r, pts(r));
	}
	const res = { of, spanning };
	assignCache.set(board, res);
	return res;
}
