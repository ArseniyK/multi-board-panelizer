/** SVG rendering of a panel (used by the CLI / tests; the GUI draws on a canvas). */
import type { MultiPolygon } from './geom';
import type { PanelGeometry } from './panel';
import { toMm } from './geom';

function mpPath(mp: MultiPolygon, fy: (y: number) => number): string {
	let d = '';
	for (const poly of mp) {
		for (const ring of poly) {
			ring.forEach(([x, y], k) => {
				d += `${k ? 'L' : 'M'}${toMm(x).toFixed(3)} ${fy(y).toFixed(3)}`;
			});
			d += 'Z';
		}
	}
	return d;
}

export function panelToSvg(geo: PanelGeometry, opts: { scale?: number; showBoards?: boolean } = {}): string {
	const o = geo.outer;
	const pad = 5;
	const W = toMm(o.maxX - o.minX) + 2 * pad;
	const H = toMm(o.maxY - o.minY) + 2 * pad;
	const x0 = toMm(o.minX) - pad;
	const fy = (y: number) => toMm(o.maxY) + pad - toMm(y) + toMm(o.minY) - pad; // flip y (y-up -> svg y-down)
	const s = opts.scale ?? 8;
	const parts: Array<string> = [];
	parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${(W * s).toFixed(0)}" height="${(H * s).toFixed(0)}" viewBox="${x0} ${toMm(o.minY) - pad} ${W} ${H}">`);
	parts.push(`<rect x="${x0}" y="${toMm(o.minY) - pad}" width="${W}" height="${H}" fill="#1b1f24"/>`);
	parts.push(`<path d="${mpPath(geo.substrate, fy)}" fill="#2f7d4f" fill-rule="evenodd" stroke="#f2c94c" stroke-width="0.12"/>`);
	if (opts.showBoards !== false) {
		for (const p of geo.placed) {
			parts.push(`<path d="${mpPath(p.region, fy)}" fill="none" stroke="#9ad1ff" stroke-width="0.08" stroke-dasharray="0.6 0.4"/>`);
			const cx = toMm((p.bbox.minX + p.bbox.maxX) / 2);
			const cy = fy((p.bbox.minY + p.bbox.maxY) / 2);
			parts.push(`<text x="${cx}" y="${cy}" fill="#ffffff" font-size="3" text-anchor="middle" font-family="sans-serif">${p.tag} ${escapeXml(p.board.name)}</text>`);
		}
	}
	for (const t of geo.tabs) parts.push(`<path d="${mpPath([t.poly], fy)}" fill="none" stroke="#ff9f43" stroke-width="0.08"/>`);
	for (const h of geo.holes) parts.push(`<circle cx="${toMm(h.x)}" cy="${fy(h.y)}" r="${toMm(h.d / 2)}" fill="#000"/>`);
	for (const f of geo.fiducials) {
		parts.push(`<circle cx="${toMm(f.x)}" cy="${fy(f.y)}" r="${toMm(f.opening / 2)}" fill="#556"/>`);
		parts.push(`<circle cx="${toMm(f.x)}" cy="${fy(f.y)}" r="${toMm(f.d / 2)}" fill="#d9a441"/>`);
	}
	for (const v of geo.vcuts) parts.push(`<line x1="${toMm(v.a.x)}" y1="${fy(v.a.y)}" x2="${toMm(v.b.x)}" y2="${fy(v.b.y)}" stroke="#ff5ca8" stroke-width="0.15" stroke-dasharray="1 0.6"/>`);
	if (geo.label)
		parts.push(`<text x="${toMm(geo.label.x)}" y="${fy(geo.label.y)}" fill="#fff" font-size="${toMm(geo.label.size)}" font-family="sans-serif">${escapeXml(geo.label.text)}</text>`);
	for (const i of geo.issues) {
		if (i.at && i.level !== 'info')
			parts.push(`<circle cx="${toMm(i.at.x)}" cy="${fy(i.at.y)}" r="1.5" fill="none" stroke="${i.level === 'error' ? '#ff4d4f' : '#faad14'}" stroke-width="0.4"/>`);
	}
	parts.push('</svg>');
	return parts.join('\n');
}

function escapeXml(s: string): string {
	return s.replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]!));
}
