import type { MultiPolygon, Ring } from './geom';
/** Polygon offsetting (buffer) via Clipper. Coordinates in mil. */
import ClipperLib from 'clipper-lib';
import polygonClipping from 'polygon-clipping';

const SCALE = 100; // 0.01 mil resolution

function ringSignedArea(r: Ring): number {
	let a = 0;
	for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1];
	return a / 2;
}

/** Grow (delta > 0) or shrink (delta < 0) a multipolygon with round joins. */
export function offsetMP(mp: MultiPolygon, delta: number, arcTolerance = 0.5): MultiPolygon {
	const co = new ClipperLib.ClipperOffset(2, arcTolerance * SCALE);
	const paths: Array<Array<{ X: number; Y: number }>> = [];
	for (const poly of mp) {
		poly.forEach((ring, k) => {
			let r = ring.slice(0, -1);
			const a = ringSignedArea(ring);
			// outer rings positive, holes negative
			if ((k === 0 && a < 0) || (k > 0 && a > 0))
				r = r.reverse();
			paths.push(r.map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) })));
		});
	}
	co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
	const out: Array<Array<{ X: number; Y: number }>> = [];
	co.Execute(out, delta * SCALE);
	if (!out.length)
		return [];
	// Clipper returns outers and holes as separate paths: combine even-odd.
	const polys = out
		.filter(p => p.length >= 3)
		.map(p => [[...p.map(q => [q.X / SCALE, q.Y / SCALE] as [number, number]), [p[0].X / SCALE, p[0].Y / SCALE] as [number, number]]]);
	if (!polys.length)
		return [];
	return polygonClipping.xor(polys[0] as any, ...(polys.slice(1) as any));
}

type CPath = Array<{ X: number; Y: number }>;

function toPaths(mp: MultiPolygon): Array<CPath> {
	const out: Array<CPath> = [];
	for (const poly of mp) {
		poly.forEach((ring, k) => {
			let r = ring.slice(0, -1);
			const a = ringSignedArea(ring);
			if ((k === 0 && a < 0) || (k > 0 && a > 0))
				r = r.reverse();
			if (r.length >= 3)
				out.push(r.map(([x, y]) => ({ X: Math.round(x * SCALE), Y: Math.round(y * SCALE) })));
		});
	}
	return out;
}

function fromTree(tree: any): MultiPolygon {
	const out: MultiPolygon = [];
	const ring = (c: CPath): Ring => {
		const r: Ring = c.map(p => [p.X / SCALE, p.Y / SCALE] as [number, number]);
		r.push([r[0][0], r[0][1]]);
		return r;
	};
	const walk = (node: any) => {
		for (const outer of node.Childs()) {
			// outer polygon with its holes; islands inside holes recurse
			const poly: Array<Ring> = [ring(outer.Contour())];
			for (const hole of outer.Childs()) {
				poly.push(ring(hole.Contour()));
				walk(hole);
			}
			out.push(poly);
		}
	};
	walk(tree);
	return out;
}

/** Robust boolean op on multipolygons (Clipper, integer coordinates). */
export function clip(op: 'union' | 'difference' | 'intersection', a: MultiPolygon, b: MultiPolygon): MultiPolygon {
	const c = new ClipperLib.Clipper();
	c.AddPaths(toPaths(a), ClipperLib.PolyType.ptSubject, true);
	c.AddPaths(toPaths(b), ClipperLib.PolyType.ptClip, true);
	const type = op === 'union' ? ClipperLib.ClipType.ctUnion : op === 'difference' ? ClipperLib.ClipType.ctDifference : ClipperLib.ClipType.ctIntersection;
	const tree = new ClipperLib.PolyTree();
	c.Execute(type, tree, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
	return fromTree(tree);
}

/** Offset returning a proper polygon tree (Clipper only). */
export function offsetTree(mp: MultiPolygon, delta: number, arcTolerance = 0.5): MultiPolygon {
	const co = new ClipperLib.ClipperOffset(2, arcTolerance * SCALE);
	co.AddPaths(toPaths(mp), ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
	const tree = new ClipperLib.PolyTree();
	co.Execute(tree, delta * SCALE);
	return fromTree(tree);
}
