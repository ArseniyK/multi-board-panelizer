/**
 * Copper clearance checks against panel separation features.
 * Run on demand (Validate / Build): heavier than the live geometry pass.
 */
import type { Board } from './board';
import type { PanelLayout } from './config';
import type { Pt } from './geom';
import type { Issue, PanelGeometry } from './panel';
import { instRegion, LAYER_BOTTOM, LAYER_TOP } from './board';
import { distPointSeg, mm, mpBBox, toMm, Xform } from './geom';
import { liveRecs } from './source';

/** Copper as round blobs / capsules in board-local coordinates. */
export interface Copper { a: Pt; b: Pt; r: number }

const isCopperLayer = (l: number) => l === LAYER_TOP || l === LAYER_BOTTOM || (l >= 15 && l <= 46);

const cache = new WeakMap<Board, Array<Copper>>();

export function boardCopper(board: Board): Array<Copper> {
	const hit = cache.get(board);
	if (hit)
		return hit;
	const out: Array<Copper> = [];
	// footprint pads, keyed by footprint uuid
	const fpPads = new Map<string, Array<{ x: number; y: number; r: number }>>();
	for (const d of board.docs) {
		if (d.docType !== 'FOOTPRINT')
			continue;
		const pads: Array<{ x: number; y: number; r: number }> = [];
		for (const r of liveRecs(d)) {
			if (r.h.type === 'PAD' && r.b) {
				const w = Math.max(r.b.defaultPad?.width ?? 0, r.b.defaultPad?.height ?? 0);
				pads.push({ x: r.b.centerX, y: r.b.centerY, r: w / 2 });
			}
		}
		fpPads.set(d.uuid, pads);
	}
	const compFootprint = new Map<string, string>();
	const recs = liveRecs(board.pcb);
	for (const r of recs) {
		if (r.h.type === 'ATTR' && r.b?.key === 'Footprint' && r.b.parentId)
			compFootprint.set(r.b.parentId, r.b.value);
	}
	for (const r of recs) {
		const o = r.b;
		switch (r.h.type) {
			case 'LINE':
			case 'ARC':
				if (isCopperLayer(o.layerId))
					out.push({ a: { x: o.startX, y: o.startY }, b: { x: o.endX, y: o.endY }, r: o.width / 2 });
				break;
			case 'VIA':
				out.push({ a: { x: o.centerX, y: o.centerY }, b: { x: o.centerX, y: o.centerY }, r: o.viaDiameter / 2 });
				break;
			case 'PAD': {
				const w = Math.max(o.defaultPad?.width ?? 0, o.defaultPad?.height ?? 0);
				out.push({ a: { x: o.centerX, y: o.centerY }, b: { x: o.centerX, y: o.centerY }, r: w / 2 });
				break;
			}
			case 'COMPONENT': {
				const pads = fpPads.get(compFootprint.get(String(r.h.id)) ?? '');
				if (!pads)
					break;
				const T = new Xform(o.angle ?? 0, { x: 0, y: 0 }, { x: o.x, y: o.y });
				const mirror = o.layerId === LAYER_BOTTOM;
				for (const p of pads) {
					const q = T.pt({ x: mirror ? -p.x : p.x, y: p.y });
					out.push({ a: q, b: q, r: p.r });
				}
				break;
			}
		}
	}
	cache.set(board, out);
	return out;
}

/** Copper of one instance: the whole board, or only what lies on its piece (bbox + 1 mm). */
export function instanceCopper(board: Board, piece?: number): Array<Copper> {
	const all = boardCopper(board);
	if (piece === undefined)
		return all;
	const b = mpBBox(instRegion(board, { piece }));
	const m = mm(1);
	return all.filter(c => [c.a, c.b].some(q => q.x >= b.minX - m && q.x <= b.maxX + m && q.y >= b.minY - m && q.y <= b.maxY + m));
}

/** Appends clearance issues to geo.issues and returns them. */
export function checkCopperClearance(geo: PanelGeometry, layout: PanelLayout): Array<Issue> {
	const cfg = layout.config;
	const found: Array<Issue> = [];
	const tabClr = mm(cfg.tabCopperClearance);
	const vClr = mm(cfg.vcut.copperClearance);
	const bites = geo.holes.filter(h => h.kind === 'mousebite');
	for (const p of geo.placed) {
		const copper = instanceCopper(p.board, p.inst.piece).map(c => ({ a: p.T.pt(c.a), b: p.T.pt(c.b), r: c.r }));
		let biteHits = 0;
		let biteAt: Pt | undefined;
		let biteWorst = Infinity;
		for (const h of bites) {
			if (h.x < p.bbox.minX - mm(2) || h.x > p.bbox.maxX + mm(2) || h.y < p.bbox.minY - mm(2) || h.y > p.bbox.maxY + mm(2))
				continue;
			for (const c of copper) {
				const gap = distPointSeg(h.x, h.y, c.a.x, c.a.y, c.b.x, c.b.y) - c.r - h.d / 2;
				if (gap < tabClr) {
					biteHits++;
					if (gap < biteWorst) {
						biteWorst = gap;
						biteAt = { x: h.x, y: h.y };
					}
					break;
				}
			}
		}
		if (biteHits)
			found.push({ level: biteWorst < 0 ? 'error' : 'warning', msg: `${p.board.name} (${p.tag}): ${biteHits} mousebite hole(s) within ${cfg.tabCopperClearance} mm of copper (worst ${toMm(biteWorst).toFixed(2)} mm)`, at: biteAt });
		for (const v of geo.vcuts) {
			let worst = Infinity;
			let at: Pt | undefined;
			for (const c of copper) {
				for (const q of [c.a, c.b]) {
					const d = distPointSeg(q.x, q.y, v.a.x, v.a.y, v.b.x, v.b.y) - c.r;
					if (d < worst) {
						worst = d;
						at = q;
					}
				}
			}
			if (worst < vClr)
				found.push({ level: 'warning', msg: `${p.board.name} (${p.tag}): copper ${toMm(worst).toFixed(2)} mm from a V-cut (needs ≥ ${cfg.vcut.copperClearance} mm)`, at });
		}
	}
	geo.issues.push(...found);
	return found;
}
