/**
 * Illustration of a panel for the README / marketplace banner, in the logo's
 * flat style: boards, tabs, mousebites, rails, plus top-side tracks, pads and
 * silkscreen from the boards.
 *
 *   npx tsx tools/render-art.ts layout.panel.json boardsDir out.svg [--outline] [--light]
 *
 * --outline draws only the board shapes (no tracks, pads or silkscreen);
 * --light uses a light background.
 *
 * Boards are found in boardsDir by the names in the layout's boardNames.
 */
import type { Board } from '../src/core/board';
import type { MultiPolygon, Pt } from '../src/core/geom';
import type { Rec } from '../src/core/source';
import fs from 'node:fs';
import path from 'node:path';
import { loadBoard } from '../src/core/board';
import { normalizeLayout } from '../src/core/config';
import { arcPoints, flattenFlatPath, toMm, Xform } from '../src/core/geom';
import { computePanel } from '../src/core/panel';
import { liveRecs } from '../src/core/source';

const DARK = { bg: '#171b22', rail: '#26704a', board: '#2e8b57', trace: '#3fa36a', pad: '#e2b34f', silk: '#eef2ee', hole: '#171b22', fidRing: '#5b6270', fid: '#f2c94c' };
const LIGHT = { ...DARK, bg: '#f4f7f5', rail: '#2f7d50', board: '#3d9b66', trace: '#57b07c', hole: '#f4f7f5', fidRing: '#c4ccd3', fid: '#d9a32f' };

const args = process.argv.slice(2).filter(a => !a.startsWith('--'));
const outlineOnly = process.argv.includes('--outline');
const C = process.argv.includes('--light') ? LIGHT : DARK;
const [layoutFile, boardsDir, outFile] = args;
const raw = JSON.parse(fs.readFileSync(layoutFile, 'utf8'));
const layout = normalizeLayout(raw);
const boards = new Map<string, Board>();
for (const [id, name] of Object.entries(raw.boardNames as Record<string, string>)) {
	const f = path.join(boardsDir, `${name}.epcb2`);
	if (layout.instances.some(i => i.boardId === id) && fs.existsSync(f))
		boards.set(id, loadBoard(id, name, fs.readFileSync(f, 'utf8')));
}
const geo = computePanel(layout, boards);
const o = geo.outer;
const pad = 1;
const fy = (y: number) => toMm(o.maxY) - toMm(y) + toMm(o.minY);
const P = (x: number, y: number) => `${toMm(x).toFixed(3)} ${fy(y).toFixed(3)}`;

function mpPath(mp: MultiPolygon): string {
	return mp.map(poly => poly.map(r => `M${r.map(([x, y]) => P(x, y)).join('L')}Z`).join('')).join('');
}

/** Footprint docs by uuid: their PAD and silk records. */
function footprints(b: Board): Map<string, Array<Rec>> {
	const m = new Map<string, Array<Rec>>();
	for (const d of b.docs) {
		if (d.docType === 'FOOTPRINT')
			m.set(d.uuid, liveRecs(d));
	}
	return m;
}

function boardArt(b: Board, T: Xform): string {
	const recs = liveRecs(b.pcb);
	const fps = footprints(b);
	const parts: Array<string> = [];
	const line = (pts: Array<Pt>, w: number, color: string) => parts.push(`<path d="M${pts.map(p => P(...T.apply(p.x, p.y))).join('L')}" fill="none" stroke="${color}" stroke-width="${toMm(w).toFixed(3)}" stroke-linecap="round" stroke-linejoin="round"/>`);
	// top copper tracks (seen through the solder mask)
	for (const r of recs) {
		const b0 = r.b;
		if (b0.layerId !== 1)
			continue;
		if (r.h.type === 'LINE')
			line([{ x: b0.startX, y: b0.startY }, { x: b0.endX, y: b0.endY }], b0.width, C.trace);
		else if (r.h.type === 'ARC')
			line(arcPoints({ x: b0.startX, y: b0.startY }, { x: b0.endX, y: b0.endY }, b0.angle), b0.width, C.trace);
	}
	for (const r of recs) {
		if (r.h.type === 'VIA') {
			const [x, y] = T.apply(r.b.centerX, r.b.centerY);
			parts.push(`<circle cx="${toMm(x).toFixed(3)}" cy="${fy(y).toFixed(3)}" r="${toMm(r.b.viaDiameter / 2).toFixed(3)}" fill="${C.trace}"/>`);
		}
	}
	// top components: pads + silkscreen from their footprints
	const fpOf = new Map<string, string>();
	for (const r of recs) {
		if (r.h.type === 'ATTR' && r.b.key === 'Footprint')
			fpOf.set(String(r.b.parentId), String(r.b.value));
	}
	for (const r of recs) {
		if (r.h.type !== 'COMPONENT' || r.b.layerId !== 1)
			continue;
		const fp = fps.get(fpOf.get(String(r.h.id)) ?? '');
		if (!fp)
			continue;
		const CT = new Xform(r.b.angle ?? 0, { x: 0, y: 0 }, { x: r.b.x, y: r.b.y });
		const toPanel = (x: number, y: number): [number, number] => T.apply(...CT.apply(x, y));
		for (const s of fp) {
			if (s.h.type === 'POLY' && s.b.layerId === 3 && Array.isArray(s.b.path) && !Array.isArray(s.b.path[0])) {
				for (const seg of flattenFlatPath(s.b.path))
					parts.push(`<path d="M${seg.pts.map(p => P(...toPanel(p.x, p.y))).join('L')}${seg.closed ? 'Z' : ''}" fill="none" stroke="${C.silk}" stroke-width="${toMm(Math.max(s.b.width ?? 6, 5)).toFixed(3)}" stroke-linecap="round" stroke-linejoin="round" opacity=".9"/>`);
			}
		}
		for (const s of fp) {
			if (s.h.type !== 'PAD' || ![1, 12].includes(s.b.layerId))
				continue;
			const dp = s.b.defaultPad ?? {};
			const w = dp.width ?? dp.height ?? 20;
			const hgt = dp.height ?? w;
			const [cx, cy] = toPanel(s.b.centerX, s.b.centerY);
			const ang = T.angle(CT.angle(s.b.padAngle ?? 0));
			const rad = dp.padType === 'RECT' ? Math.min(w, hgt) * 0.15 : Math.min(w, hgt) / 2;
			parts.push(`<rect x="${(toMm(cx) - toMm(w) / 2).toFixed(3)}" y="${(fy(cy) - toMm(hgt) / 2).toFixed(3)}" width="${toMm(w).toFixed(3)}" height="${toMm(hgt).toFixed(3)}" rx="${toMm(rad).toFixed(3)}" fill="${C.pad}" transform="rotate(${(-ang).toFixed(2)} ${toMm(cx).toFixed(3)} ${fy(cy).toFixed(3)})"/>`);
			if (s.b.hole)
				parts.push(`<circle cx="${toMm(cx).toFixed(3)}" cy="${fy(cy).toFixed(3)}" r="${toMm((s.b.hole.width ?? 20) / 2).toFixed(3)}" fill="${C.hole}"/>`);
		}
	}
	return parts.join('');
}

const W = toMm(o.maxX - o.minX);
const H = toMm(o.maxY - o.minY);
const out: Array<string> = [];
out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${(W + 2 * pad) * 10}" height="${(H + 2 * pad) * 10}" viewBox="${toMm(o.minX) - pad} ${toMm(o.minY) - pad} ${W + 2 * pad} ${H + 2 * pad}">`);
out.push(`<rect x="${toMm(o.minX) - pad}" y="${toMm(o.minY) - pad}" width="${W + 2 * pad}" height="${H + 2 * pad}" fill="${C.bg}"/>`);
out.push(`<path d="${mpPath(geo.substrate)}" fill="${C.rail}" fill-rule="evenodd"/>`);
for (const t of geo.tabs) out.push(`<path d="${mpPath([t.poly])}" fill="${C.board}"/>`);
geo.placed.forEach((p, i) => {
	out.push(`<clipPath id="c${i}"><path d="${mpPath(p.region)}" clip-rule="evenodd"/></clipPath>`);
	out.push(`<path d="${mpPath(p.region)}" fill="${C.board}" fill-rule="evenodd"/>`);
	if (!outlineOnly)
		out.push(`<g clip-path="url(#c${i})">${boardArt(p.board, p.T)}</g>`);
});
for (const h of geo.holes) out.push(`<circle cx="${toMm(h.x)}" cy="${fy(h.y)}" r="${toMm(h.d / 2)}" fill="${C.hole}"/>`);
for (const f of geo.fiducials) {
	out.push(`<circle cx="${toMm(f.x)}" cy="${fy(f.y)}" r="${toMm(f.opening / 2)}" fill="${C.fidRing}"/>`);
	out.push(`<circle cx="${toMm(f.x)}" cy="${fy(f.y)}" r="${toMm(f.d / 2)}" fill="${C.fid}"/>`);
}
out.push('</svg>');
fs.writeFileSync(outFile, out.join('\n'));
console.log(`${outFile}: ${W.toFixed(1)} x ${H.toFixed(1)} mm, ${geo.placed.length} boards, ${geo.holes.length} holes, issues: ${geo.issues.filter(i => i.level === 'error').map(i => i.msg).join('; ') || 'none'}`);
