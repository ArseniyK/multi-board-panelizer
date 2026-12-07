/** Canvas renderer + camera for the panel editor. Units: panel mm, y up. */
import type { Board } from '../core/board';
import { instRegion, instXform } from '../core/board';
import type { Instance, PanelLayout } from '../core/config';
import type { MultiPolygon } from '../core/geom';
import { mm, mpBBox, toMm, transformMP, Xform } from '../core/geom';
import type { PanelGeometry } from '../core/panel';

export interface Camera { scale: number; ox: number; oy: number } // screen = (x*scale+ox, -y*scale+oy)

export interface Overlay {
	selection: Set<string>;
	/** Temporary offset (mm) of selected instances while dragging. */
	drag?: { dx: number; dy: number };
	guides: Array<{ axis: 'x' | 'y'; v: number }>;
	hoverUid?: string;
	tool: 'select' | 'tab' | 'vcut' | 'railcut';
	cursor?: { x: number; y: number };
	marquee?: { x0: number; y0: number; x1: number; y1: number };
	flash?: { x: number; y: number; t: number };
	/** Selected / hovered tab (index into geo.tabs). */
	selTab?: number;
	hoverTab?: number;
	/** Tab being dragged: ghost position (mm). */
	tabGhost?: { x: number; y: number };
	tabGhostBad?: boolean;
	/** Guide being hovered / dragged (uid), or a new guide being pulled out of a ruler. */
	hoverGuide?: string;
	newGuide?: { axis: 'x' | 'y'; pos: number };
	/** Outline-gap snap indicator (mm). */
	gapMark?: { a: { x: number; y: number }; b: { x: number; y: number }; label: string; bad?: boolean };
	/** Snap target markers shown while dragging (mm). */
	snapPts?: Array<{ x: number; y: number }>;
	showRulers: boolean;
	showOrient: boolean;
	/** Dimension lines (mm) shown while dragging a tab. */
	dims?: Array<{ a: { x: number; y: number }; b: { x: number; y: number }; label: string }>;
	/** Selected / hovered rail cut segments (indices into geo.railCutSegs). */
	selRail?: Array<number>;
	hoverRail?: number;
	/** Rail cut being dragged: new position (mm) along its normal axis, and where it started. */
	railGhost?: { axis: 'v' | 'h'; pos: number; from: number };
	/** Extra extent to highlight on the rulers (mm), e.g. the selected / dragged tab. */
	band?: { minX: number; minY: number; maxX: number; maxY: number };
}

export const RULER = 22;

const C = {
	bg: '#16191d',
	grid: '#2a2f36',
	substrate: '#2e7a4d',
	substrateStroke: '#f2c94c',
	board: '#8fc7ff',
	boardSel: '#4da3ff',
	tab: '#ffa94d',
	hole: '#0b0d10',
	tooling: '#0b0d10',
	fid: '#d9a441',
	fidMask: '#55606e',
	vcut: '#ff5ca8',
	text: '#e8edf3',
	err: '#ff4d4f',
	warn: '#faad14',
	manual: '#ffd43b',
};

export class PanelView {
	cam: Camera = { scale: 4, ox: 100, oy: 500 };
	private ctx: CanvasRenderingContext2D;
	private dpr = 1;
	/** cached outlines per board in board-local mil */
	constructor(readonly canvas: HTMLCanvasElement) {
		this.ctx = canvas.getContext('2d')!;
	}

	resize(): void {
		const r = this.canvas.getBoundingClientRect();
		this.dpr = window.devicePixelRatio || 1;
		this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
		this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
	}

	toScreen(x: number, y: number): [number, number] {
		return [x * this.cam.scale + this.cam.ox, -y * this.cam.scale + this.cam.oy];
	}

	toWorld(sx: number, sy: number): { x: number; y: number } {
		return { x: (sx - this.cam.ox) / this.cam.scale, y: -(sy - this.cam.oy) / this.cam.scale };
	}

	zoomAt(sx: number, sy: number, factor: number): void {
		const w = this.toWorld(sx, sy);
		this.cam.scale = Math.min(200, Math.max(0.3, this.cam.scale * factor));
		this.cam.ox = sx - w.x * this.cam.scale;
		this.cam.oy = sy + w.y * this.cam.scale;
	}

	fit(b: { minX: number; minY: number; maxX: number; maxY: number } | undefined): void {
		const r = this.canvas.getBoundingClientRect();
		if (!b || !Number.isFinite(b.minX)) {
			this.cam = { scale: 3, ox: r.width / 2, oy: r.height / 2 };
			return;
		}
		const pad = 40;
		const w = Math.max(1, b.maxX - b.minX);
		const h = Math.max(1, b.maxY - b.minY);
		const s = Math.min((r.width - RULER - 2 * pad) / w, (r.height - RULER - 2 * pad) / h);
		this.cam.scale = Math.max(0.3, Math.min(200, s));
		this.cam.ox = RULER + (r.width - RULER) / 2 - ((b.minX + b.maxX) / 2) * this.cam.scale;
		this.cam.oy = RULER + (r.height - RULER) / 2 + ((b.minY + b.maxY) / 2) * this.cam.scale;
	}

	centerOn(x: number, y: number): void {
		const r = this.canvas.getBoundingClientRect();
		this.cam.ox = r.width / 2 - x * this.cam.scale;
		this.cam.oy = r.height / 2 + y * this.cam.scale;
	}

	private mpPath(mp: MultiPolygon, T?: Xform, dx = 0, dy = 0): Path2D {
		const p = new Path2D();
		const src = T ? transformMP(mp, T) : mp;
		for (const poly of src) {
			for (const ring of poly) {
				ring.forEach(([x, y], k) => {
					const [sx, sy] = this.toScreen(toMm(x) + dx, toMm(y) + dy);
					if (k)
						p.lineTo(sx, sy);
					else p.moveTo(sx, sy);
				});
				p.closePath();
			}
		}
		return p;
	}

	draw(layout: PanelLayout, boards: Map<string, Board>, geo: PanelGeometry | undefined, ov: Overlay): void {
		const ctx = this.ctx;
		ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
		const W = this.canvas.width / this.dpr;
		const H = this.canvas.height / this.dpr;
		ctx.fillStyle = C.bg;
		ctx.fillRect(0, 0, W, H);
		this.drawGrid(W, H);

		const dragging = !!ov.drag;
		if (geo) {
			// substrate (hide stale tabs/frame while dragging)
			const sub = this.mpPath(geo.substrate);
			ctx.fillStyle = dragging ? 'rgba(46,122,77,0.35)' : C.substrate;
			ctx.fill(sub, 'evenodd');
			ctx.strokeStyle = C.substrateStroke;
			ctx.lineWidth = 1;
			ctx.stroke(sub);
			if (!dragging) {
				ctx.lineWidth = 1;
				geo.tabs.forEach((t, k) => {
					const path = this.mpPath([t.poly]);
					const sel = ov.selTab === k;
					const hov = ov.hoverTab === k;
					if (sel || hov) {
						ctx.fillStyle = sel ? 'rgba(0,229,255,0.35)' : 'rgba(255,255,255,0.18)';
						ctx.fill(path);
					}
					ctx.strokeStyle = sel ? '#00e5ff' : t.manualUid ? C.manual : C.tab;
					ctx.lineWidth = sel ? 2 : 1;
					ctx.setLineDash(t.full ? [4, 3] : []);
					ctx.stroke(path);
					if (t.manualUid) {
						const [sx, sy] = this.toScreen(toMm(t.center.x), toMm(t.center.y));
						ctx.fillStyle = sel ? '#00e5ff' : C.manual;
						ctx.beginPath();
						ctx.moveTo(sx, sy - 4);
						ctx.lineTo(sx + 4, sy);
						ctx.lineTo(sx, sy + 4);
						ctx.lineTo(sx - 4, sy);
						ctx.closePath();
						ctx.fill();
					}
				});
				ctx.setLineDash([]);
				ctx.lineWidth = 1;
				if (ov.tabGhost && ov.selTab !== undefined && geo.tabs[ov.selTab]) {
					const t = geo.tabs[ov.selTab];
					const dx = ov.tabGhost.x - toMm(t.center.x);
					const dy = ov.tabGhost.y - toMm(t.center.y);
					ctx.strokeStyle = ov.tabGhostBad ? '#ff4d4f' : '#00e5ff';
					ctx.fillStyle = ov.tabGhostBad ? 'rgba(255,77,79,0.3)' : 'rgba(0,229,255,0.25)';
					ctx.setLineDash([4, 3]);
					const ghost = this.mpPath([t.poly], undefined, dx, dy);
					ctx.fill(ghost);
					ctx.stroke(ghost);
					ctx.setLineDash([]);
				}
				if (geo.label) {
					const [sx, sy] = this.toScreen(toMm(geo.label.x), toMm(geo.label.y));
					const px = toMm(geo.label.size) * this.cam.scale;
					if (px > 4) {
						ctx.fillStyle = '#ffffff';
						ctx.font = `${px}px sans-serif`;
						ctx.textBaseline = 'alphabetic';
						ctx.fillText(geo.label.text, sx, sy);
					}
				}
				// frame cuts (mousebite type) and V-cuts
				ctx.strokeStyle = 'rgba(255,169,77,0.8)';
				ctx.lineWidth = 1;
				ctx.setLineDash([2, 3]);
				for (const [a, b] of geo.frameCuts) {
					const [ax, ay] = this.toScreen(toMm(a.x), toMm(a.y));
					const [bx, by] = this.toScreen(toMm(b.x), toMm(b.y));
					ctx.beginPath();
					ctx.moveTo(ax, ay);
					ctx.lineTo(bx, by);
					ctx.stroke();
				}
				ctx.strokeStyle = C.vcut;
				ctx.lineWidth = 1.5;
				ctx.setLineDash([8, 5]);
				for (const v of geo.vcuts) {
					const [ax, ay] = this.toScreen(toMm(v.a.x), toMm(v.a.y));
					const [bx, by] = this.toScreen(toMm(v.b.x), toMm(v.b.y));
					ctx.beginPath();
					ctx.moveTo(ax, ay);
					ctx.lineTo(bx, by);
					ctx.stroke();
				}
				ctx.setLineDash([]);
				ctx.lineWidth = 1;
			}
		}

		// board outlines (drawn from the layout so drags are live)
		for (const inst of layout.instances) {
			const b = boards.get(inst.boardId);
			if (!b || !b.region.length)
				continue;
			const sel = ov.selection.has(inst.uid);
			const d = sel && ov.drag ? ov.drag : { dx: 0, dy: 0 };
			const T = instXform(inst, b);
			const path = this.mpPath(instRegion(b, inst), T, d.dx, d.dy);
			if (!geo || dragging) {
				ctx.fillStyle = sel ? 'rgba(77,163,255,0.25)' : 'rgba(46,122,77,0.6)';
				ctx.fill(path, 'evenodd');
			}
			ctx.lineWidth = sel ? 2 : (ov.hoverUid === inst.uid ? 1.5 : 1);
			ctx.strokeStyle = sel ? C.boardSel : (ov.hoverUid === inst.uid ? '#cfe6ff' : 'rgba(143,199,255,0.55)');
			ctx.stroke(path);
			this.instanceLabel(inst, b, T, d, sel, layout);
		}

		// holes & fiducials on top of all outlines so they stay visible at any zoom
		if (geo && !dragging) {
			for (const f of geo.fiducials) {
				if (f.layer === 2) {
					// bottom fiducial (same spot as the top one): dashed ring around it
					const [sx, sy] = this.toScreen(toMm(f.x), toMm(f.y));
					ctx.strokeStyle = '#4fc3f7';
					ctx.lineWidth = 1.5;
					ctx.setLineDash([3, 2]);
					ctx.beginPath();
					ctx.arc(sx, sy, Math.max(5, (toMm(f.opening / 2) + 0.5) * this.cam.scale), 0, Math.PI * 2);
					ctx.stroke();
					ctx.setLineDash([]);
					continue;
				}
				this.circle(toMm(f.x), toMm(f.y), toMm(f.opening / 2), C.fidMask);
				this.circle(toMm(f.x), toMm(f.y), toMm(f.d / 2), C.fid);
			}
			for (const h of geo.holes) this.hole(toMm(h.x), toMm(h.y), toMm(h.d / 2), h.kind === 'tooling');
			// selected / hovered / dragged rail cuts
			const seg = (k: number, d = 0) => {
				const sg = geo.railCutSegs[k];
				if (!sg)
					return;
				const dx = sg.axis === 'v' ? d : 0;
				const dy = sg.axis === 'h' ? d : 0;
				const [ax, ay] = this.toScreen(toMm(sg.a.x) + dx, toMm(sg.a.y) + dy);
				const [bx, by] = this.toScreen(toMm(sg.b.x) + dx, toMm(sg.b.y) + dy);
				ctx.beginPath();
				ctx.moveTo(ax, ay);
				ctx.lineTo(bx, by);
				ctx.stroke();
			};
			ctx.setLineDash([]);
			if (ov.hoverRail !== undefined && !ov.selRail?.includes(ov.hoverRail)) {
				ctx.strokeStyle = 'rgba(0,229,255,0.35)';
				ctx.lineWidth = 8;
				seg(ov.hoverRail);
			}
			if (ov.selRail?.length) {
				ctx.strokeStyle = 'rgba(0,229,255,0.55)';
				ctx.lineWidth = 8;
				for (const k of ov.selRail) seg(k);
				if (ov.railGhost) {
					const d = ov.railGhost.pos - ov.railGhost.from;
					ctx.setLineDash([6, 4]);
					ctx.strokeStyle = '#00e5ff';
					ctx.lineWidth = 2;
					for (const k of ov.selRail) seg(k, d);
					ctx.setLineDash([]);
					const sg = geo.railCutSegs[ov.selRail[0]];
					if (sg) {
						const mx = toMm((sg.a.x + sg.b.x) / 2) + (sg.axis === 'v' ? d : 0);
						const my = toMm((sg.a.y + sg.b.y) / 2) + (sg.axis === 'h' ? d : 0);
						const [lx, ly] = this.toScreen(mx, my);
						const txt = `${sg.axis === 'v' ? 'X' : 'Y'} = ${ov.railGhost.pos.toFixed(2)} mm (${d >= 0 ? '+' : ''}${d.toFixed(2)})`;
						ctx.font = '11px sans-serif';
						const tw = ctx.measureText(txt).width;
						ctx.fillStyle = 'rgba(0,0,0,0.75)';
						ctx.fillRect(lx + 8, ly - 18, tw + 8, 16);
						ctx.fillStyle = '#00e5ff';
						ctx.textBaseline = 'middle';
						ctx.fillText(txt, lx + 12, ly - 10);
					}
				}
			}
			ctx.lineWidth = 1;
		}

		// orientation marks: arrow = board's own "up", flag = its original top-left corner
		if (ov.showOrient) {
			for (const inst of layout.instances) {
				const b = boards.get(inst.boardId);
				if (!b || !b.region.length)
					continue;
				const sel = ov.selection.has(inst.uid);
				const d = sel && ov.drag ? ov.drag : { dx: 0, dy: 0 };
				this.orientMark(inst, b, d, sel);
			}
		}

		// guides
		for (const g of layout.guides) this.guideLine(g.axis, g.pos, ov.hoverGuide === g.uid ? '#7ff3ff' : 'rgba(0,229,255,0.7)', W, H);
		if (ov.newGuide)
			this.guideLine(ov.newGuide.axis, ov.newGuide.pos, '#7ff3ff', W, H);

		// snap feedback
		if (ov.snapPts) {
			ctx.strokeStyle = '#00e5ff';
			ctx.lineWidth = 1.5;
			for (const p of ov.snapPts) {
				const [sx, sy] = this.toScreen(p.x, p.y);
				ctx.beginPath();
				ctx.moveTo(sx - 5, sy - 5);
				ctx.lineTo(sx + 5, sy + 5);
				ctx.moveTo(sx + 5, sy - 5);
				ctx.lineTo(sx - 5, sy + 5);
				ctx.stroke();
			}
		}
		if (ov.gapMark) {
			const [ax, ay] = this.toScreen(ov.gapMark.a.x, ov.gapMark.a.y);
			const [bx, by] = this.toScreen(ov.gapMark.b.x, ov.gapMark.b.y);
			const gc = ov.gapMark.bad ? '#ff4d4f' : '#ff6bf0';
			ctx.strokeStyle = gc;
			ctx.fillStyle = gc;
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.moveTo(ax, ay);
			ctx.lineTo(bx, by);
			ctx.stroke();
			for (const [x, y] of [[ax, ay], [bx, by]]) {
				ctx.beginPath();
				ctx.arc(x, y, 3, 0, Math.PI * 2);
				ctx.fill();
			}
			ctx.font = '600 11px system-ui, sans-serif';
			const tw = ctx.measureText(ov.gapMark.label).width + 8;
			const mx = (ax + bx) / 2 + 8;
			const my = (ay + by) / 2 - 8;
			ctx.fillStyle = 'rgba(10,12,15,0.85)';
			ctx.fillRect(mx, my - 9, tw, 16);
			ctx.fillStyle = gc;
			ctx.textBaseline = 'middle';
			ctx.fillText(ov.gapMark.label, mx + 4, my - 1);
		}

		for (const d of ov.dims ?? []) {
			const [ax, ay] = this.toScreen(d.a.x, d.a.y);
			const [bx, by] = this.toScreen(d.b.x, d.b.y);
			const len = Math.hypot(bx - ax, by - ay);
			if (len < 2) {
				ctx.font = '600 11px system-ui, sans-serif';
				const tw = ctx.measureText(d.label).width + 8;
				ctx.fillStyle = 'rgba(120,20,20,0.9)';
				ctx.fillRect(ax - tw / 2, ay + 14, tw, 16);
				ctx.fillStyle = '#fff';
				ctx.textBaseline = 'middle';
				ctx.fillText(d.label, ax - tw / 2 + 4, ay + 22);
				continue;
			}
			ctx.strokeStyle = '#e8edf3';
			ctx.lineWidth = 1;
			ctx.beginPath();
			ctx.moveTo(ax, ay);
			ctx.lineTo(bx, by);
			// end ticks
			const ux = (bx - ax) / len;
			const uy = (by - ay) / len;
			for (const [x, y] of [[ax, ay], [bx, by]]) {
				ctx.moveTo(x - uy * 5, y + ux * 5);
				ctx.lineTo(x + uy * 5, y - ux * 5);
			}
			ctx.stroke();
			ctx.font = '600 11px system-ui, sans-serif';
			const tw = ctx.measureText(d.label).width + 8;
			const mx = (ax + bx) / 2 - tw / 2 - uy * 12;
			const my = (ay + by) / 2 + ux * 12;
			ctx.fillStyle = 'rgba(10,12,15,0.85)';
			ctx.fillRect(mx, my - 8, tw, 16);
			ctx.fillStyle = '#e8edf3';
			ctx.textBaseline = 'middle';
			ctx.fillText(d.label, mx + 4, my);
		}

		// issues
		if (geo && !dragging) {
			for (const i of geo.issues) {
				if (!i.at || i.level === 'info')
					continue;
				const [sx, sy] = this.toScreen(toMm(i.at.x), toMm(i.at.y));
				ctx.strokeStyle = i.level === 'error' ? C.err : C.warn;
				ctx.lineWidth = 2;
				ctx.beginPath();
				ctx.arc(sx, sy, 9, 0, Math.PI * 2);
				ctx.stroke();
			}
		}

		// guides
		ctx.strokeStyle = '#00e5ff';
		ctx.lineWidth = 1;
		ctx.setLineDash([3, 3]);
		for (const g of ov.guides) {
			ctx.beginPath();
			if (g.axis === 'x') {
				const [sx] = this.toScreen(g.v, 0);
				ctx.moveTo(sx, 0);
				ctx.lineTo(sx, H);
			}
			else {
				const [, sy] = this.toScreen(0, g.v);
				ctx.moveTo(0, sy);
				ctx.lineTo(W, sy);
			}
			ctx.stroke();
		}
		ctx.setLineDash([]);

		// tool cursor hints
		if (ov.cursor && ov.tool === 'vcut') {
			const [sx, sy] = this.toScreen(ov.cursor.x, ov.cursor.y);
			ctx.strokeStyle = 'rgba(255,92,168,0.6)';
			ctx.setLineDash([6, 4]);
			ctx.beginPath();
			ctx.moveTo(0, sy);
			ctx.lineTo(W, sy);
			ctx.moveTo(sx, 0);
			ctx.lineTo(sx, H);
			ctx.stroke();
			ctx.setLineDash([]);
		}
		if (ov.marquee) {
			const [x0, y0] = this.toScreen(ov.marquee.x0, ov.marquee.y0);
			const [x1, y1] = this.toScreen(ov.marquee.x1, ov.marquee.y1);
			ctx.fillStyle = 'rgba(77,163,255,0.12)';
			ctx.strokeStyle = C.boardSel;
			ctx.lineWidth = 1;
			ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
			ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
		}
		if (ov.showRulers)
			this.rulers(W, H, layout, boards, ov);
		if (ov.flash && performance.now() - ov.flash.t < 1200) {
			const [sx, sy] = this.toScreen(ov.flash.x, ov.flash.y);
			const k = (performance.now() - ov.flash.t) / 1200;
			ctx.strokeStyle = `rgba(255,255,255,${1 - k})`;
			ctx.lineWidth = 3;
			ctx.beginPath();
			ctx.arc(sx, sy, 10 + 30 * k, 0, Math.PI * 2);
			ctx.stroke();
		}
	}

	private instanceLabel(inst: Instance, b: Board, T: Xform, d: { dx: number; dy: number }, sel: boolean, layout: PanelLayout): void {
		const ctx = this.ctx;
		const [sx, sy] = this.toScreen(inst.x + d.dx, inst.y + d.dy);
		const idx = layout.instances.indexOf(inst) + 1;
		const fs = Math.max(10, Math.min(14, this.cam.scale * 3));
		if (this.cam.scale < 1)
			return;
		ctx.font = `${sel ? '600 ' : ''}${fs}px system-ui, sans-serif`;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		// pieces of a split board get a short label unless selected
		const name = inst.piece !== undefined && !sel ? `#${inst.piece + 1}` : `${b.name}${inst.piece !== undefined ? ` #${inst.piece + 1}` : ''}`;
		const txt = `P${idx} · ${name}${inst.rot ? ` · ${inst.rot}°` : ''}${inst.locked ? ' 🔒' : ''}`;
		const w = ctx.measureText(txt).width + 10;
		ctx.fillStyle = 'rgba(10,12,15,0.65)';
		ctx.fillRect(sx - w / 2, sy - fs * 0.8, w, fs * 1.6);
		ctx.fillStyle = sel ? '#ffffff' : C.text;
		ctx.fillText(txt, sx, sy);
		ctx.textAlign = 'start';
		void T;
	}

	private guideLine(axis: 'x' | 'y', pos: number, color: string, W: number, H: number): void {
		const ctx = this.ctx;
		ctx.strokeStyle = color;
		ctx.lineWidth = 1;
		ctx.setLineDash([]);
		ctx.beginPath();
		if (axis === 'x') {
			const [sx] = this.toScreen(pos, 0);
			ctx.moveTo(Math.round(sx) + 0.5, 0);
			ctx.lineTo(Math.round(sx) + 0.5, H);
		}
		else {
			const [, sy] = this.toScreen(0, pos);
			ctx.moveTo(0, Math.round(sy) + 0.5);
			ctx.lineTo(W, Math.round(sy) + 0.5);
		}
		ctx.stroke();
	}

	private orientMark(inst: Instance, b: Board, d: { dx: number; dy: number }, sel: boolean): void {
		const ctx = this.ctx;
		const T = instXform(inst, b);
		const lb = mpBBox(instRegion(b, inst));
		const col = sel ? '#ffffff' : 'rgba(255,214,102,0.95)';
		// corner flag at the board's own top-left bbox corner
		const s = Math.min(mm(4), (lb.maxX - lb.minX) / 6, (lb.maxY - lb.minY) / 6);
		const corner = [
			{ x: lb.minX, y: lb.maxY },
			{ x: lb.minX + s, y: lb.maxY },
			{ x: lb.minX, y: lb.maxY - s },
		].map((p) => {
			const q = T.pt(p);
			return this.toScreen(toMm(q.x) + d.dx, toMm(q.y) + d.dy);
		});
		ctx.fillStyle = col;
		ctx.beginPath();
		ctx.moveTo(corner[0][0], corner[0][1]);
		ctx.lineTo(corner[1][0], corner[1][1]);
		ctx.lineTo(corner[2][0], corner[2][1]);
		ctx.closePath();
		ctx.fill();
		// "up" arrow next to the centre
		if (this.cam.scale < 0.8)
			return;
		const [cx, cy] = this.toScreen(inst.x + d.dx, inst.y + d.dy);
		const a = (inst.rot * Math.PI) / 180;
		const ux = -Math.sin(a);
		const uy = -Math.cos(a); // screen y is down
		const L = 14;
		const ox = cx - uy * 0 - ux * 0;
		const oy = cy + 16;
		ctx.strokeStyle = col;
		ctx.fillStyle = col;
		ctx.lineWidth = 2;
		ctx.beginPath();
		ctx.moveTo(ox - ux * L / 2, oy - uy * L / 2);
		ctx.lineTo(ox + ux * L / 2, oy + uy * L / 2);
		ctx.stroke();
		const tx = ox + ux * L / 2;
		const ty = oy + uy * L / 2;
		ctx.beginPath();
		ctx.moveTo(tx + ux * 4, ty + uy * 4);
		ctx.lineTo(tx - uy * 4, ty + ux * 4);
		ctx.lineTo(tx + uy * 4, ty - ux * 4);
		ctx.closePath();
		ctx.fill();
		ctx.lineWidth = 1;
	}

	/** Nice tick step (mm) for a minimum on-screen spacing (px). */
	private tickStep(minPx: number): number {
		const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500];
		return steps.find(st => st * this.cam.scale >= minPx) ?? 1000;
	}

	private rulers(W: number, H: number, layout: PanelLayout, boards: Map<string, Board>, ov: Overlay): void {
		const ctx = this.ctx;
		const R = RULER;
		ctx.fillStyle = '#20252c';
		ctx.fillRect(0, 0, W, R);
		ctx.fillRect(0, 0, R, H);
		// selection extents
		const sel = layout.instances.filter(i => ov.selection.has(i.uid));
		if (sel.length) {
			let x0 = Infinity;
			let x1 = -Infinity;
			let y0 = Infinity;
			let y1 = -Infinity;
			for (const i of sel) {
				const b = boards.get(i.boardId);
				if (!b?.region.length)
					continue;
				const d = ov.drag ?? { dx: 0, dy: 0 };
				const T = instXform(i, b);
				for (const poly of transformMP(instRegion(b, i), T)) {
					for (const [x, y] of poly[0]) {
						x0 = Math.min(x0, toMm(x) + d.dx);
						x1 = Math.max(x1, toMm(x) + d.dx);
						y0 = Math.min(y0, toMm(y) + d.dy);
						y1 = Math.max(y1, toMm(y) + d.dy);
					}
				}
			}
			if (Number.isFinite(x0)) {
				ctx.fillStyle = 'rgba(77,163,255,0.35)';
				const [sx0] = this.toScreen(x0, 0);
				const [sx1] = this.toScreen(x1, 0);
				const [, sy0] = this.toScreen(0, y1);
				const [, sy1] = this.toScreen(0, y0);
				ctx.fillRect(sx0, 0, sx1 - sx0, R);
				ctx.fillRect(0, sy0, R, sy1 - sy0);
			}
		}
		if (ov.band) {
			ctx.fillStyle = 'rgba(0,229,255,0.35)';
			const [sx0] = this.toScreen(ov.band.minX, 0);
			const [sx1] = this.toScreen(ov.band.maxX, 0);
			const [, sy0] = this.toScreen(0, ov.band.maxY);
			const [, sy1] = this.toScreen(0, ov.band.minY);
			ctx.fillRect(sx0, 0, Math.max(1, sx1 - sx0), R);
			ctx.fillRect(0, sy0, R, Math.max(1, sy1 - sy0));
		}
		const major = this.tickStep(70);
		const minor = major / (String(major).startsWith('2') ? 4 : 5);
		ctx.strokeStyle = '#6b7684';
		ctx.fillStyle = '#aab4c0';
		ctx.font = '10px system-ui, sans-serif';
		ctx.textBaseline = 'top';
		ctx.lineWidth = 1;
		const a = this.toWorld(R, H);
		const b = this.toWorld(W, R);
		const fmt = (v: number) => (Math.abs(v) < 1e-9 ? '0' : major < 1 ? v.toFixed(1) : String(Math.round(v)));
		ctx.beginPath();
		for (let x = Math.floor(a.x / minor) * minor; x <= b.x; x += minor) {
			const [sx] = this.toScreen(x, 0);
			if (sx < R)
				continue;
			const isMajor = Math.abs(x / major - Math.round(x / major)) < 1e-6;
			const px = Math.round(sx) + 0.5;
			ctx.moveTo(px, R);
			ctx.lineTo(px, isMajor ? 4 : R - 5);
			if (isMajor)
				ctx.fillText(fmt(x), px + 3, 3);
		}
		for (let y = Math.floor(a.y / minor) * minor; y <= b.y; y += minor) {
			const [, sy] = this.toScreen(0, y);
			if (sy < R)
				continue;
			const isMajor = Math.abs(y / major - Math.round(y / major)) < 1e-6;
			const py = Math.round(sy) + 0.5;
			ctx.moveTo(R, py);
			ctx.lineTo(isMajor ? 4 : R - 5, py);
			if (isMajor) {
				ctx.save();
				ctx.translate(3, py - 3);
				ctx.rotate(-Math.PI / 2);
				ctx.fillText(fmt(y), 0, 0);
				ctx.restore();
			}
		}
		ctx.stroke();
		// guide handles on the rulers
		ctx.fillStyle = '#00e5ff';
		for (const g of layout.guides) {
			if (g.axis === 'x') {
				const [sx] = this.toScreen(g.pos, 0);
				if (sx > R)
					ctx.fillRect(sx - 2, R - 6, 4, 6);
			}
			else {
				const [, sy] = this.toScreen(0, g.pos);
				if (sy > R)
					ctx.fillRect(R - 6, sy - 2, 6, 4);
			}
		}
		// cursor
		if (ov.cursor) {
			const [sx, sy] = this.toScreen(ov.cursor.x, ov.cursor.y);
			ctx.strokeStyle = '#ff6b6b';
			ctx.beginPath();
			if (sx > R) {
				ctx.moveTo(sx + 0.5, 0);
				ctx.lineTo(sx + 0.5, R);
			}
			if (sy > R) {
				ctx.moveTo(0, sy + 0.5);
				ctx.lineTo(R, sy + 0.5);
			}
			ctx.stroke();
		}
		ctx.fillStyle = '#2b313a';
		ctx.fillRect(0, 0, R, R);
		ctx.strokeStyle = '#3a414b';
		ctx.beginPath();
		ctx.moveTo(R + 0.5, 0);
		ctx.lineTo(R + 0.5, H);
		ctx.moveTo(0, R + 0.5);
		ctx.lineTo(W, R + 0.5);
		ctx.stroke();
		ctx.fillStyle = '#8b95a3';
		ctx.textBaseline = 'middle';
		ctx.fillText('mm', 3, R / 2);
	}

	/** Drill hole: dark disc with a light ring, never smaller than ~2 px. */
	private hole(x: number, y: number, r: number, tooling: boolean): void {
		const ctx = this.ctx;
		const [sx, sy] = this.toScreen(x, y);
		const pr = Math.max(tooling ? 2.5 : 1.8, r * this.cam.scale);
		ctx.fillStyle = '#05070a';
		ctx.beginPath();
		ctx.arc(sx, sy, pr, 0, Math.PI * 2);
		ctx.fill();
		ctx.strokeStyle = tooling ? 'rgba(255,255,255,0.75)' : 'rgba(255,214,102,0.85)';
		ctx.lineWidth = pr < 3 ? 0.8 : 1;
		ctx.stroke();
	}

	private circle(x: number, y: number, r: number, color: string): void {
		const [sx, sy] = this.toScreen(x, y);
		this.ctx.fillStyle = color;
		this.ctx.beginPath();
		this.ctx.arc(sx, sy, Math.max(0.8, r * this.cam.scale), 0, Math.PI * 2);
		this.ctx.fill();
	}

	private drawGrid(W: number, H: number): void {
		const ctx = this.ctx;
		let step = 5;
		while (step * this.cam.scale < 14) step *= 2;
		const a = this.toWorld(0, H);
		const b = this.toWorld(W, 0);
		ctx.fillStyle = C.grid;
		const x0 = Math.floor(a.x / step) * step;
		const y0 = Math.floor(a.y / step) * step;
		for (let x = x0; x <= b.x; x += step) {
			for (let y = y0; y <= b.y; y += step) {
				const [sx, sy] = this.toScreen(x, y);
				ctx.fillRect(sx - 0.75, sy - 0.75, 1.5, 1.5);
			}
		}
		// origin cross
		const [ox, oy] = this.toScreen(0, 0);
		ctx.strokeStyle = '#3a4250';
		ctx.beginPath();
		ctx.moveTo(ox - 8, oy);
		ctx.lineTo(ox + 8, oy);
		ctx.moveTo(ox, oy - 8);
		ctx.lineTo(ox, oy + 8);
		ctx.stroke();
	}
}
