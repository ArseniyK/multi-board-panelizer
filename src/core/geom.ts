/**
 * Geometry helpers. All coordinates are EasyEDA data units (mil), y axis up.
 * Arc sweeps follow the usual math convention: positive = counter-clockwise.
 */

export interface Pt { x: number; y: number }
export type Ring = Array<[number, number]>;
/** polygon-clipping compatible types */
export type Polygon = Array<Ring>; // [outer, ...holes]
export type MultiPolygon = Array<Polygon>;

export const MIL_PER_MM = 1000 / 25.4;
export const mm = (v: number): number => v * MIL_PER_MM;
export const toMm = (v: number): number => v / MIL_PER_MM;

export function round4(v: number): number {
	const r = Math.round(v * 10000) / 10000;
	return Object.is(r, -0) ? 0 : r;
}

export function normAngle(a: number): number {
	let r = a % 360;
	if (r < 0)
		r += 360;
	return round4(r === 360 ? 0 : r);
}

function sinCos(deg: number): [number, number] {
	const n = normAngle(deg);
	if (n === 0)
		return [0, 1];
	if (n === 90)
		return [1, 0];
	if (n === 180)
		return [0, -1];
	if (n === 270)
		return [-1, 0];
	const r = (n * Math.PI) / 180;
	return [Math.sin(r), Math.cos(r)];
}

/**
 * Rigid transform: rotate by `rot` degrees about `pivot`, then move the pivot to `to`.
 * p' = R(rot) * (p - pivot) + to
 */
export class Xform {
	readonly s: number;
	readonly c: number;
	constructor(readonly rot: number, readonly pivot: Pt, readonly to: Pt) {
		[this.s, this.c] = sinCos(rot);
	}

	static identity(): Xform {
		return new Xform(0, { x: 0, y: 0 }, { x: 0, y: 0 });
	}

	apply(x: number, y: number): [number, number] {
		const dx = x - this.pivot.x;
		const dy = y - this.pivot.y;
		return [round4(this.c * dx - this.s * dy + this.to.x), round4(this.s * dx + this.c * dy + this.to.y)];
	}

	pt(p: Pt): Pt {
		const [x, y] = this.apply(p.x, p.y);
		return { x, y };
	}

	angle(a: number): number {
		return normAngle(a + this.rot);
	}

	/** Inverse mapping (panel -> board-local). */
	invert(x: number, y: number): [number, number] {
		const dx = x - this.to.x;
		const dy = y - this.to.y;
		return [this.c * dx + this.s * dy + this.pivot.x, -this.s * dx + this.c * dy + this.pivot.y];
	}

	/** Rotate a direction vector (no translation). */
	dir(x: number, y: number): [number, number] {
		return [this.c * x - this.s * y, this.s * x + this.c * y];
	}

	invDir(x: number, y: number): [number, number] {
		return [this.c * x + this.s * y, -this.s * x + this.c * y];
	}
}

// ---------------------------------------------------------------------------
// EasyEDA path tokens
//   flat path:  [x0, y0, "L", x1, y1, x2, y2, "ARC", sweep, x3, y3, ...]
//               ["CIRCLE", cx, cy, r]
//               ["R", x, y, w, h, rot, radius]   (x,y = top-left corner, y up)
//   multi path (FILL / POUR / REGION / POURED): Array<flat path>
// ---------------------------------------------------------------------------

export type FlatPath = Array<number | string>;

export function isMultiPath(p: unknown): p is Array<FlatPath> {
	return Array.isArray(p) && p.length > 0 && Array.isArray(p[0]);
}

export function transformFlatPath(path: FlatPath, T: Xform): FlatPath {
	const out: FlatPath = [];
	let mode = 'L';
	let i = 0;
	while (i < path.length) {
		const tok = path[i];
		if (typeof tok === 'string') {
			mode = tok;
			out.push(tok);
			i++;
			if (mode === 'CIRCLE') {
				const [x, y] = T.apply(path[i] as number, path[i + 1] as number);
				out.push(x, y, path[i + 2]);
				i += 3;
			}
			else if (mode === 'R') {
				const [x, y] = T.apply(path[i] as number, path[i + 1] as number);
				out.push(x, y, path[i + 2], path[i + 3], T.angle(path[i + 4] as number), path[i + 5]);
				i += 6;
			}
			continue;
		}
		if (mode === 'ARC' || mode === 'CARC') {
			// sweep, x, y
			const [x, y] = T.apply(path[i + 1] as number, path[i + 2] as number);
			out.push(path[i], x, y);
			i += 3;
		}
		else {
			const [x, y] = T.apply(path[i] as number, path[i + 1] as number);
			out.push(x, y);
			i += 2;
		}
	}
	return out;
}

export function transformAnyPath(path: unknown, T: Xform): unknown {
	if (!Array.isArray(path))
		return path;
	if (isMultiPath(path))
		return path.map(p => transformFlatPath(p, T));
	return transformFlatPath(path as FlatPath, T);
}

/** Points along an arc from p0 to p1 with the given sweep (deg), excluding p0, including p1. */
export function arcPoints(p0: Pt, p1: Pt, sweep: number, maxStepDeg = 5): Array<Pt> {
	if (Math.abs(sweep) < 1e-9)
		return [p1];
	const a = (sweep * Math.PI) / 180;
	const dx = p1.x - p0.x;
	const dy = p1.y - p0.y;
	const chord = Math.hypot(dx, dy);
	if (chord < 1e-9)
		return [p1];
	// center = midpoint + left-normal * h  (left of p0->p1 for CCW)
	const h = (chord / 2) / Math.tan(a / 2);
	const cx = (p0.x + p1.x) / 2 - (dy / chord) * h;
	const cy = (p0.y + p1.y) / 2 + (dx / chord) * h;
	const r = Math.hypot(p0.x - cx, p0.y - cy);
	const th0 = Math.atan2(p0.y - cy, p0.x - cx);
	const n = Math.max(2, Math.ceil(Math.abs(sweep) / maxStepDeg));
	const pts: Array<Pt> = [];
	for (let k = 1; k < n; k++) {
		const th = th0 + (a * k) / n;
		pts.push({ x: cx + r * Math.cos(th), y: cy + r * Math.sin(th) });
	}
	pts.push(p1);
	return pts;
}

export function circleRing(cx: number, cy: number, r: number, segs = 48): Array<Pt> {
	const pts: Array<Pt> = [];
	for (let k = 0; k < segs; k++) {
		const th = (2 * Math.PI * k) / segs;
		pts.push({ x: cx + r * Math.cos(th), y: cy + r * Math.sin(th) });
	}
	return pts;
}

export function rectRing(x: number, y: number, w: number, h: number, rot = 0, radius = 0): Array<Pt> {
	// (x, y) top-left, rect spans +w in x and -h in y before rotation about (x, y)
	let local: Array<Pt>;
	if (radius > 0) {
		const r = Math.min(radius, w / 2, h / 2);
		local = [];
		const corner = (cx: number, cy: number, a0: number) => {
			for (let k = 0; k <= 6; k++) {
				const th = ((a0 + (90 * k) / 6) * Math.PI) / 180;
				local.push({ x: cx + r * Math.cos(th), y: cy + r * Math.sin(th) });
			}
		};
		corner(w - r, -h + r, 270);
		corner(w - r, -r, 0);
		corner(r, -r, 90);
		corner(r, -h + r, 180);
	}
	else {
		local = [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: -h }, { x: 0, y: -h }];
	}
	const T = new Xform(rot, { x: 0, y: 0 }, { x, y });
	return local.map(p => T.pt(p));
}

/**
 * Convert a flat path to polylines. Returns { closed, pts } pieces.
 * CIRCLE / R produce closed rings; L/ARC sequences produce an open polyline
 * (which may happen to be closed when first == last).
 */
export function flattenFlatPath(path: FlatPath): Array<{ closed: boolean; pts: Array<Pt> }> {
	const pieces: Array<{ closed: boolean; pts: Array<Pt> }> = [];
	let cur: Array<Pt> = [];
	let mode = 'L';
	let i = 0;
	const flush = () => {
		if (cur.length > 1)
			pieces.push({ closed: false, pts: cur });
		cur = [];
	};
	while (i < path.length) {
		const tok = path[i];
		if (typeof tok === 'string') {
			mode = tok;
			i++;
			if (mode === 'CIRCLE') {
				flush();
				pieces.push({ closed: true, pts: circleRing(path[i] as number, path[i + 1] as number, path[i + 2] as number) });
				i += 3;
			}
			else if (mode === 'R') {
				flush();
				pieces.push({ closed: true, pts: rectRing(path[i] as number, path[i + 1] as number, path[i + 2] as number, path[i + 3] as number, path[i + 4] as number, path[i + 5] as number) });
				i += 6;
			}
			continue;
		}
		if (mode === 'ARC' || mode === 'CARC') {
			const p1 = { x: path[i + 1] as number, y: path[i + 2] as number };
			const p0 = cur[cur.length - 1] ?? p1;
			cur.push(...arcPoints(p0, p1, path[i] as number));
			i += 3;
		}
		else {
			cur.push({ x: path[i] as number, y: path[i + 1] as number });
			i += 2;
		}
	}
	flush();
	return pieces;
}

// ---------------------------------------------------------------------------
// Polygon utilities
// ---------------------------------------------------------------------------

export function ringArea(r: Array<Pt>): number {
	let a = 0;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j].x * r[i].y) - (r[i].x * r[j].y);
	return a / 2;
}

export function toRing(pts: Array<Pt>): Ring {
	const r: Ring = pts.map(p => [p.x, p.y]);
	if (r.length && (r[0][0] !== r[r.length - 1][0] || r[0][1] !== r[r.length - 1][1]))
		r.push([r[0][0], r[0][1]]);
	return r;
}

export function fromRing(r: Ring): Array<Pt> {
	const pts = r.map(([x, y]) => ({ x, y }));
	if (pts.length > 1 && pts[0].x === pts[pts.length - 1].x && pts[0].y === pts[pts.length - 1].y)
		pts.pop();
	return pts;
}

export interface BBox { minX: number; minY: number; maxX: number; maxY: number }

export function emptyBBox(): BBox {
	return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

export function bboxAdd(b: BBox, x: number, y: number): void {
	if (x < b.minX)
		b.minX = x;
	if (y < b.minY)
		b.minY = y;
	if (x > b.maxX)
		b.maxX = x;
	if (y > b.maxY)
		b.maxY = y;
}

export function mpBBox(mp: MultiPolygon): BBox {
	const b = emptyBBox();
	for (const poly of mp) {
		for (const [x, y] of poly[0] ?? []) bboxAdd(b, x, y);
	}
	return b;
}

export function bboxOverlap(a: BBox, b: BBox, margin = 0): boolean {
	return a.minX < b.maxX + margin && b.minX < a.maxX + margin && a.minY < b.maxY + margin && b.minY < a.maxY + margin;
}

export function transformMP(mp: MultiPolygon, T: Xform): MultiPolygon {
	return mp.map(poly => poly.map(ring => ring.map(([x, y]) => T.apply(x, y))));
}

export function pointInRing(x: number, y: number, ring: Ring): boolean {
	let inside = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const [xi, yi] = ring[i];
		const [xj, yj] = ring[j];
		if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
			inside = !inside;
	}
	return inside;
}

export function pointInMP(x: number, y: number, mp: MultiPolygon): boolean {
	for (const poly of mp) {
		if (!poly.length || !pointInRing(x, y, poly[0]))
			continue;
		let inHole = false;
		for (let k = 1; k < poly.length; k++) {
			if (pointInRing(x, y, poly[k])) {
				inHole = true;
				break;
			}
		}
		if (!inHole)
			return true;
	}
	return false;
}

/** Distance along ray (o + t*d, |d| = 1) to the first boundary crossing of mp, or Infinity. */
export function rayHit(o: Pt, d: Pt, mp: MultiPolygon, tMin = 1e-6): number {
	let best = Infinity;
	for (const poly of mp) {
		for (const ring of poly) {
			for (let i = 0; i + 1 < ring.length; i++) {
				const [x1, y1] = ring[i];
				const [x2, y2] = ring[i + 1];
				const ex = x2 - x1;
				const ey = y2 - y1;
				const den = d.x * ey - d.y * ex;
				if (Math.abs(den) < 1e-12)
					continue;
				const qx = x1 - o.x;
				const qy = y1 - o.y;
				const t = (qx * ey - qy * ex) / den;
				const u = (qx * d.y - qy * d.x) / den;
				if (t > tMin && u >= 0 && u <= 1 && t < best)
					best = t;
			}
		}
	}
	return best;
}

/** Minimum distance from point to the boundary of mp. */
export function distToBoundary(x: number, y: number, mp: MultiPolygon): number {
	let best = Infinity;
	for (const poly of mp) {
		for (const ring of poly) {
			for (let i = 0; i + 1 < ring.length; i++) {
				const d = distPointSeg(x, y, ring[i][0], ring[i][1], ring[i + 1][0], ring[i + 1][1]);
				if (d < best)
					best = d;
			}
		}
	}
	return best;
}

export function distPointSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const ex = x2 - x1;
	const ey = y2 - y1;
	const l2 = ex * ex + ey * ey;
	let t = l2 > 0 ? ((px - x1) * ex + (py - y1) * ey) / l2 : 0;
	t = Math.max(0, Math.min(1, t));
	return Math.hypot(px - (x1 + t * ex), py - (y1 + t * ey));
}

export function rectPoly(minX: number, minY: number, maxX: number, maxY: number): Polygon {
	return [[[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]]];
}

export function roundedRectPoly(minX: number, minY: number, maxX: number, maxY: number, r: number): Polygon {
	if (r <= 0)
		return rectPoly(minX, minY, maxX, maxY);
	return [toRing(rectRing(minX, maxY, maxX - minX, maxY - minY, 0, r))];
}

/** Simplify ring by removing nearly-collinear points (tolerance in mil). */
export function simplifyRing(ring: Ring, tol = 0.05): Ring {
	const pts = ring.slice(0, -1);
	if (pts.length < 4)
		return ring;
	const out: Array<[number, number]> = [];
	for (let i = 0; i < pts.length; i++) {
		const prev = out.length ? out[out.length - 1] : pts[pts.length - 1];
		const cur = pts[i];
		const next = pts[(i + 1) % pts.length];
		if (distPointSeg(cur[0], cur[1], prev[0], prev[1], next[0], next[1]) > tol)
			out.push(cur);
	}
	if (out.length < 3)
		return ring;
	out.push([out[0][0], out[0][1]]);
	return out;
}

/** Nearest point on the boundary of mp to (x, y). */
export function nearestOnBoundary(x: number, y: number, mp: MultiPolygon): { d: number; x: number; y: number } {
	let best = { d: Infinity, x, y };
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
				const px = x1 + t * ex;
				const py = y1 + t * ey;
				const d = Math.hypot(x - px, y - py);
				if (d < best.d)
					best = { d, x: px, y: py };
			}
		}
	}
	return best;
}
