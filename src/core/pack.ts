/**
 * Auto-pack: MaxRects (best short side fit) on board bounding boxes, trying
 * several bin widths and keeping the most compact, squarest result.
 * Works on rectangles in mm; locked boards are kept as obstacles.
 */

export interface PackItem { id: string; w: number; h: number; allowRotate: boolean }
export interface PackFixed { x: number; y: number; w: number; h: number }
export interface PackResult { id: string; x: number; y: number; rotated: boolean }

interface Rect { x: number; y: number; w: number; h: number }

const EPS = 1e-6;

function contains(a: Rect, b: Rect): boolean {
	return b.x >= a.x - EPS && b.y >= a.y - EPS && b.x + b.w <= a.x + a.w + EPS && b.y + b.h <= a.y + a.h + EPS;
}

class MaxRects {
	free: Array<Rect>;
	constructor(w: number, h: number) {
		this.free = [{ x: 0, y: 0, w, h }];
	}

	occupy(r: Rect): void {
		const next: Array<Rect> = [];
		for (const f of this.free) {
			if (r.x >= f.x + f.w - EPS || r.x + r.w <= f.x + EPS || r.y >= f.y + f.h - EPS || r.y + r.h <= f.y + EPS) {
				next.push(f);
				continue;
			}
			if (r.x > f.x + EPS)
				next.push({ x: f.x, y: f.y, w: r.x - f.x, h: f.h });
			if (r.x + r.w < f.x + f.w - EPS)
				next.push({ x: r.x + r.w, y: f.y, w: f.x + f.w - (r.x + r.w), h: f.h });
			if (r.y > f.y + EPS)
				next.push({ x: f.x, y: f.y, w: f.w, h: r.y - f.y });
			if (r.y + r.h < f.y + f.h - EPS)
				next.push({ x: f.x, y: r.y + r.h, w: f.w, h: f.y + f.h - (r.y + r.h) });
		}
		this.free = next.filter((a, i) => !next.some((b, j) => j !== i && contains(b, a) && (!contains(a, b) || j < i)));
	}

	find(w: number, h: number, rotate: boolean): { r: Rect; rotated: boolean } | undefined {
		let best: { r: Rect; rotated: boolean; score: number; y: number } | undefined;
		for (const f of this.free) {
			for (const [ww, hh, rot] of rotate ? [[w, h, false], [h, w, true]] as const : [[w, h, false]] as const) {
				if (ww <= f.w + EPS && hh <= f.h + EPS) {
					// bottom-left preference, then best short side fit
					const score = Math.min(f.w - ww, f.h - hh);
					if (!best || f.y < best.y - EPS || (Math.abs(f.y - best.y) < EPS && score < best.score))
						best = { r: { x: f.x, y: f.y, w: ww, h: hh }, rotated: rot, score, y: f.y };
				}
			}
		}
		return best && { r: best.r, rotated: best.rotated };
	}
}

function packInto(width: number, items: Array<PackItem>, fixed: Array<PackFixed>): { res: Array<PackResult>; height: number; width: number } | undefined {
	const tall = items.reduce((s, i) => s + Math.max(i.w, i.h), 0) + fixed.reduce((s, f) => s + f.y + f.h, 0) + 1;
	const mr = new MaxRects(width, tall);
	let maxY = 0;
	let maxX = 0;
	for (const f of fixed) {
		mr.occupy(f);
		maxY = Math.max(maxY, f.y + f.h);
		maxX = Math.max(maxX, f.x + f.w);
	}
	const res: Array<PackResult> = [];
	const order = [...items].sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.w * b.h - a.w * a.h);
	for (const it of order) {
		const spot = mr.find(it.w, it.h, it.allowRotate);
		if (!spot)
			return undefined;
		mr.occupy(spot.r);
		res.push({ id: it.id, x: spot.r.x, y: spot.r.y, rotated: spot.rotated });
		maxY = Math.max(maxY, spot.r.y + spot.r.h);
		maxX = Math.max(maxX, spot.r.x + spot.r.w);
	}
	return { res, height: maxY, width: maxX };
}

/**
 * Pack items (sizes already include the spacing margin). Returns positions of the
 * lower-left corner of each (possibly rotated) rectangle.
 */
export function pack(items: Array<PackItem>, fixed: Array<PackFixed> = [], maxWidth = Infinity): Array<PackResult> {
	if (!items.length)
		return [];
	const minW = Math.max(...items.map(i => (i.allowRotate ? Math.min(i.w, i.h) : i.w)), ...fixed.map(f => f.x + f.w));
	const sumW = items.reduce((s, i) => s + i.w, 0) + fixed.reduce((s, f) => s + f.w, 0);
	const area = items.reduce((s, i) => s + i.w * i.h, 0);
	const hi = Math.min(maxWidth, sumW);
	let best: { res: Array<PackResult>; cost: number } | undefined;
	const steps = 40;
	for (let k = 0; k <= steps; k++) {
		const w = minW + ((hi - minW) * k) / steps;
		const r = packInto(w, items, fixed);
		if (!r)
			continue;
		const used = r.width * r.height;
		const aspect = Math.max(r.width, r.height) / Math.max(1e-6, Math.min(r.width, r.height));
		const cost = used * (1 + 0.15 * (aspect - 1)) + (used < area ? Infinity : 0);
		if (!best || cost < best.cost)
			best = { res: r.res, cost };
	}
	return best?.res ?? [];
}
