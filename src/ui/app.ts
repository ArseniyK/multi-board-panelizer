/**
 * Panelizer editor (runs inside the extension IFrame).
 */
import type { Board } from '../core/board';
import type { Instance, PanelLayout, Side, SideMode } from '../core/config';
import type { BBox, MultiPolygon } from '../core/geom';
import type { PanelGeometry } from '../core/panel';
import type { PcbInfo } from './eda';
import type { Overlay } from './view';
import { instRegion, instXform, loadBoard } from '../core/board';
import { buildPanelSource } from '../core/builder';
import { checkCopperClearance } from '../core/checks';
import { emptyLayout, normalizeLayout } from '../core/config';
import { mm, mpBBox, nearestOnBoundary, pointInMP, rayHit, toMm, transformMP, Xform } from '../core/geom';
import { addInstance, addTabAt, autoPack, deleteRailCut, deleteTab, detachTabs, duplicateTab, ensureManual, gridArray, hitRailCut, hitTab, instanceBBox, layoutBBox, mergePieces, moveRailCut, moveTab, resetTabs, setTabAngle, splitInstance, suggestVcuts, uid } from '../core/ops';
import { computePanel, scrapIntervalAt } from '../core/panel';
import * as edaApi from './eda';
import { PanelView, RULER } from './view';

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
/** `missing`: a board the layout uses that is not a PCB of this project (never read). */
interface BoardSlot { info: PcbInfo; board?: Board; loading?: boolean; error?: string; missing?: boolean }

const S = {
	project: 'default',
	layout: emptyLayout('Panel') as PanelLayout,
	slots: new Map<string, BoardSlot>(),
	geo: undefined as PanelGeometry | undefined,
	ov: { selection: new Set<string>(), guides: [], tool: 'select', showRulers: true, showOrient: true } as Overlay,
	prefs: { snapGrid: true, gridStep: 0.5, snapGuides: true, snapEdges: true, snapGap: true, showRulers: true, showOrient: true },
	undo: [] as Array<string>,
	redo: [] as Array<string>,
	inspectorTab: 'panel' as 'panel' | 'selection' | 'issues',
	/** uid of the selected manual tab (auto tabs are selected by index only). */
	selTabUid: undefined as string | undefined,
	/** selected rail cut: manual by uid, automatic (evenly spaced) by axis + position (mil). */
	selRail: undefined as { uid?: string; axis: 'v' | 'h'; pos: number } | undefined,
	copperChecked: false,
};

function boardsMap(): Map<string, Board> {
	const m = new Map<string, Board>();
	for (const [id, s] of S.slots) {
		if (s.board)
			m.set(id, s.board);
	}
	return m;
}

/** Board name and loading state for "board missing" issues. */
function boardInfo(id: string): { name?: string; reason?: string } | undefined {
	const s = S.slots.get(id);
	if (!s)
		return undefined;
	const reason = s.loading ? 'is still loading' : s.error ? `could not be loaded (${s.error})` : undefined;
	return { name: s.info.name, reason };
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector(sel) as T;
function h(tag: string, attrs: Record<string, any> = {}, ...kids: Array<Node | string | undefined | false>): HTMLElement {
	const el = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (k.startsWith('on'))
			el.addEventListener(k.slice(2), v);
		else if (k === 'class')
			el.className = v;
		else if (v === true)
			el.setAttribute(k, '');
		else if (v !== false && v !== undefined)
			el.setAttribute(k, String(v));
	}
	for (const c of kids) {
		if (c !== undefined && c !== false)
			el.append(c);
	}
	return el;
}

let view: PanelView;

// ---------------------------------------------------------------------------
// undo / persistence / recompute
// ---------------------------------------------------------------------------
function snapshot(): string {
	return JSON.stringify(S.layout);
}

let lastSnap = '';

/** Uuid of the PCB this project's panel was last built into (only that one is rebuilt without a warning). */
function panelPcbUuid(): string | undefined {
	const v = edaApi.loadStored(`panelPcb:${S.project}`);
	return typeof v === 'string' ? v : undefined;
}

function commit(): void {
	if (S.ov.selTab !== undefined && !S.selTabUid)
		S.ov.selTab = undefined;
	S.undo.push(lastSnap);
	if (S.undo.length > 200)
		S.undo.shift();
	S.redo = [];
	lastSnap = snapshot();
	changed();
}

function undo(): void {
	const s = S.undo.pop();
	if (!s)
		return;
	S.redo.push(snapshot());
	S.layout = normalizeLayout(JSON.parse(s));
	lastSnap = s;
	if (!S.selTabUid)
		S.ov.selTab = undefined;
	pruneSelection();
	changed();
}

function redo(): void {
	const s = S.redo.pop();
	if (!s)
		return;
	S.undo.push(snapshot());
	S.layout = normalizeLayout(JSON.parse(s));
	lastSnap = s;
	pruneSelection();
	changed();
}

function clearTabSel(): void {
	S.ov.selTab = undefined;
	S.selTabUid = undefined;
	S.ov.tabGhost = undefined;
	S.selRail = undefined;
	S.ov.selRail = undefined;
	S.ov.railGhost = undefined;
}

/** Re-find the selected rail cut's segments in the current geometry. */
function resolveRail(): void {
	const r = S.selRail;
	if (!r || !S.geo) {
		S.ov.selRail = undefined;
		return;
	}
	const ks: Array<number> = [];
	S.geo.railCutSegs.forEach((sg, k) => {
		if (r.uid ? sg.uid === r.uid : sg.auto && sg.axis === r.axis && Math.abs(sg.pos - r.pos) < 0.5)
			ks.push(k);
	});
	if (!ks.length) {
		S.selRail = undefined;
		S.ov.selRail = undefined;
		return;
	}
	S.ov.selRail = ks;
}

function selectRailSeg(k: number): void {
	const sg = S.geo?.railCutSegs[k];
	clearTabSel();
	if (!sg)
		return;
	S.ov.selection.clear();
	S.selRail = { uid: sg.uid, axis: sg.axis, pos: sg.pos };
	resolveRail();
	S.inspectorTab = 'selection';
	renderInspector();
}

/** Move / delete the selected rail cut (first matching segment). */
function railEdit(f: (k: number) => string | boolean | undefined): void {
	if (!S.geo || !S.ov.selRail?.length)
		return;
	const k = S.ov.selRail[0];
	const sg = S.geo.railCutSegs[k];
	const r = f(k);
	if (typeof r === 'string')
		S.selRail = { uid: r, axis: sg.axis, pos: sg.pos };
	else if (r)
		clearTabSel();
	commit();
}

function snapRailPos(axis: 'v' | 'h', pos: number, free: boolean): number {
	if (!free && S.prefs.snapGuides) {
		const thr = 7 / view.cam.scale;
		const g = S.layout.guides.filter(q => q.axis === (axis === 'v' ? 'x' : 'y')).sort((a, b) => Math.abs(a.pos - pos) - Math.abs(b.pos - pos))[0];
		if (g && Math.abs(g.pos - pos) < thr)
			return g.pos;
	}
	return snapGuidePos(axis === 'v' ? 'x' : 'y', pos, free);
}

function pruneSelection(): void {
	if (S.selTabUid && !S.layout.manualTabs.some(m => m.uid === S.selTabUid))
		clearTabSel();
	for (const u of [...S.ov.selection]) {
		if (!S.layout.instances.some(i => i.uid === u))
			S.ov.selection.delete(u);
	}
}

let saveTimer: any;
let recomputeTimer: any;
/** Store the layout now if a save is pending (also used when the window closes). */
function flushSave(): void {
	if (saveTimer === undefined)
		return;
	clearTimeout(saveTimer);
	saveTimer = undefined;
	void edaApi.saveStored(`layout:${S.project}`, { layout: S.layout, names: Object.fromEntries([...S.slots].map(([k, v]) => [k, v.info.name])) });
}
function changed(opts: { inspector?: boolean } = {}): void {
	S.copperChecked = false;
	clearTimeout(recomputeTimer);
	recomputeTimer = setTimeout(recompute, 15);
	clearTimeout(saveTimer);
	saveTimer = setTimeout(flushSave, 250);
	if (opts.inspector !== false)
		renderInspector();
	renderLibrary();
}

let pendingFit = false;
/** Fit the view once the next recompute has finished. */
function refit(): void {
	pendingFit = true;
}

function recompute(): void {
	try {
		S.geo = computePanel(S.layout, boardsMap(), boardInfo);
	}
	catch (e: any) {
		S.geo = undefined;
		console.error(e);
		setStatus(`Geometry error: ${e?.message ?? e}`);
	}
	if (S.selTabUid && S.geo) {
		const k = S.geo.tabs.findIndex(t => t.manualUid === S.selTabUid);
		S.ov.selTab = k >= 0 ? k : undefined;
	}
	resolveRail();
	if (pendingFit) {
		pendingFit = false;
		view.fit(panelBBoxMm());
	}
	redraw();
	renderStatus();
	if (S.inspectorTab === 'issues' || (S.inspectorTab === 'selection' && (S.ov.selTab !== undefined || S.selTabUid || S.selRail)))
		renderInspector();
	else renderIssueBadge();
}

let raf = 0;
function redraw(): void {
	if (raf)
		return;
	raf = requestAnimationFrame(() => {
		raf = 0;
		if (!S.ov.tabGhost) {
			const t = S.ov.selTab !== undefined ? S.geo?.tabs[S.ov.selTab] : undefined;
			if (t) {
				const b = mpBBox([t.poly]);
				S.ov.band = { minX: toMm(b.minX), maxX: toMm(b.maxX), minY: toMm(b.minY), maxY: toMm(b.maxY) };
			}
			else {
				S.ov.band = undefined;
			}
		}
		view.draw(S.layout, boardsMap(), S.geo, S.ov);
		if (S.ov.flash && performance.now() - S.ov.flash.t < 1200)
			redraw();
	});
}

// ---------------------------------------------------------------------------
// boards library
// ---------------------------------------------------------------------------
async function refreshPcbList(): Promise<void> {
	if (!edaApi.hasEda()) {
		setStatus('EasyEDA API not available (preview mode)');
		return;
	}
	const list = await edaApi.listPcbs();
	for (const p of list) {
		const s = S.slots.get(p.uuid);
		if (s?.missing)
			S.slots.set(p.uuid, { info: p });
		else if (s)
			s.info = p;
		else S.slots.set(p.uuid, { info: p });
	}
	for (const [id, s] of S.slots) {
		if (!list.some(p => p.uuid === id) && !S.layout.instances.some(i => i.boardId === id))
			S.slots.delete(id);
		else if (s.board)
			s.board.name = s.info.name;
	}
	renderLibrary();
}

async function ensureLoaded(id: string, force = false): Promise<Board | undefined> {
	const slot = S.slots.get(id);
	if (!slot || slot.missing)
		return undefined;
	if (slot.board && !force)
		return slot.board;
	slot.loading = true;
	slot.error = undefined;
	renderLibrary();
	try {
		const src = await edaApi.readPcbSource(id, `Board "${slot.info.name}"`);
		slot.board = loadBoard(id, slot.info.name, src);
		if (!slot.board.region.length)
			slot.error = 'no closed board outline';
	}
	catch (e: any) {
		slot.error = e?.message ?? String(e);
		edaApi.toast(`${slot.info.name}: ${slot.error}`, 'error');
	}
	finally {
		slot.loading = false;
		renderLibrary();
	}
	return slot.board;
}

async function loadAllUsed(force = false): Promise<void> {
	const ids = [...new Set(S.layout.instances.map(i => i.boardId))];
	for (const [k, id] of ids.entries()) {
		setStatus(`Loading boards ${k + 1}/${ids.length}…`);
		await ensureLoaded(id, force);
	}
	setStatus('');
	changed({ inspector: true });
}

function renderLibrary(): void {
	const box = $('#library-list');
	box.replaceChildren();
	const slots = [...S.slots.entries()].filter(([, s]) => s.info.name !== S.layout.config.name);
	if (!slots.length) {
		box.append(h('div', { class: 'empty' }, edaApi.hasEda() ? 'No PCBs in this project.' : 'Open from EasyEDA to list PCBs.'));
		return;
	}
	for (const [id, s] of slots) {
		const used = S.layout.instances.filter(i => i.boardId === id).length;
		const b = s.board;
		const size = b && b.region.length ? `${toMm(b.bbox.maxX - b.bbox.minX).toFixed(1)} × ${toMm(b.bbox.maxY - b.bbox.minY).toFixed(1)} mm` : '';
		const meta = s.loading ? 'loading…' : s.error ? `⚠ ${s.error}` : b ? `${size} · ${b.componentCount} parts${b.region.length > 1 ? ` · ${b.region.length} pieces` : ''} · ${b.copperLayers.length}L` : 'not loaded';
		box.append(h('div', { class: `lib-item${used ? ' used' : ''}${s.error ? ' bad' : ''}` }, h('div', { class: 'lib-main' }, h('div', { class: 'lib-name', title: s.info.name }, s.info.name), h('div', { class: 'lib-meta' }, meta)), used ? h('span', { class: 'badge' }, `×${used}`) : undefined, h('button', { class: 'icon', title: 'Reload source from EasyEDA', onclick: async () => {
			await ensureLoaded(id, true);
			changed();
		} }, '⟳'), h('button', { class: 'icon primary', title: 'Add to panel', disabled: s.loading, onclick: async () => {
			const bd = await ensureLoaded(id);
			if (!bd?.region.length)
				return;
			const inst = addInstance(S.layout, boardsMap(), id);
			S.ov.selection = new Set([inst.uid]);
			commit();
			refit();
		} }, '+')));
	}
}

// ---------------------------------------------------------------------------
// status / inspector
// ---------------------------------------------------------------------------
function setStatus(msg: string): void {
	$('#status-msg').textContent = msg;
}

function renderStatus(): void {
	const g = S.geo;
	const el = $('#status-geo');
	if (!g || !g.placed.length || !Number.isFinite(g.outer.minX)) {
		el.textContent = 'Add boards from the list on the left.';
		return;
	}
	const w = toMm(g.outer.maxX - g.outer.minX);
	const hh = toMm(g.outer.maxY - g.outer.minY);
	let boardArea = 0;
	for (const p of g.placed) {
		for (const poly of p.region) {
			poly.forEach((ring, k) => {
				let a = 0;
				for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
				boardArea += (k === 0 ? 1 : -1) * Math.abs(a / 2);
			});
		}
	}
	const util = (boardArea / mm(1) / mm(1)) / (w * hh) * 100;
	el.textContent = `${w.toFixed(1)} × ${hh.toFixed(1)} mm · ${g.placed.length} boards · ${g.tabs.length} tabs · ${g.holes.filter(x => x.kind === 'mousebite').length} holes · ${g.vcuts.length} V-cuts · ${util.toFixed(0)}% used`;
}

function renderIssueBadge(): void {
	const g = S.geo;
	const n = g ? g.issues.filter(i => i.level !== 'info').length : 0;
	const errs = g ? g.issues.filter(i => i.level === 'error').length : 0;
	const b = $('#issues-badge');
	b.textContent = n ? String(n) : '';
	b.className = `badge ${errs ? 'err' : n ? 'warn' : ''}`;
}

type Field
	= | { k: string; label: string; type: 'num'; step?: number; min?: number; unit?: string }
		| { k: string; label: string; type: 'bool' }
		| { k: string; label: string; type: 'text' }
		| { k: string; label: string; type: 'select'; options: Array<[string | number, string]> };

const PANEL_FIELDS: Array<[string, Array<Field>]> = [
	['Panel', [
		{ k: 'name', label: 'PCB name', type: 'text' },
		{ k: 'spacing', label: 'Board spacing', type: 'num', step: 0.1, min: 0, unit: 'mm' },
	]],
	['Frame', [
		{ k: 'frame.fill', label: 'Solid panel (cut board outlines only)', type: 'bool' },
		{ k: 'frame.cutWidth', label: 'Cut width around boards', type: 'num', step: 0.1, min: 0.8, unit: 'mm' },
		{ k: 'frame.type', label: 'Frame / rails', type: 'select', options: [['none', 'None'], ['tb', 'Rails top + bottom'], ['lr', 'Rails left + right'], ['full', 'Full frame']] },
		{ k: 'frame.width', label: 'Rail width', type: 'num', step: 0.5, min: 0, unit: 'mm' },
		{ k: 'frame.margin', label: 'Gap to frame', type: 'num', step: 0.1, min: 0, unit: 'mm' },
		{ k: 'frame.radius', label: 'Corner radius', type: 'num', step: 0.5, min: 0, unit: 'mm' },
		{ k: 'frame.minWidth', label: 'Min panel width (0 = off)', type: 'num', step: 5, min: 0, unit: 'mm' },
		{ k: 'frame.minHeight', label: 'Min panel height (0 = off)', type: 'num', step: 5, min: 0, unit: 'mm' },
		{ k: 'frame.cuts', label: 'Corner cuts', type: 'select', options: [['none', 'None'], ['v', 'Vertical'], ['h', 'Horizontal'], ['both', 'Both']] },
		{ k: 'frame.cutSpacing', label: 'Cut rails every (0 = off)', type: 'num', step: 5, min: 0, unit: 'mm' },
		{ k: 'frame.cutType', label: 'Rail / frame cut type', type: 'select', options: [['mousebites', 'Mousebites'], ['vcut', 'V-cut']] },
	]],
	['Tabs', [
		{ k: 'tabs.auto', label: 'Auto tabs', type: 'bool' },
		{ k: 'tabs.direction', label: 'Tab direction', type: 'select', options: [['axis', 'Panel axis (X / Y)'], ['perpendicular', 'Perpendicular to edge']] },
		{ k: 'tabs.width', label: 'Tab width', type: 'num', step: 0.5, min: 1, unit: 'mm' },
		{ k: 'tabs.spacing', label: 'Tab spacing', type: 'num', step: 5, min: 5, unit: 'mm' },
		{ k: 'tabs.minPerSide', label: 'Min per side', type: 'num', step: 1, min: 0 },
		{ k: 'tabs.maxPerSide', label: 'Max per side', type: 'num', step: 1, min: 1 },
		{ k: 'tabs.maxLength', label: 'Max tab length', type: 'num', step: 1, min: 1, unit: 'mm' },
		{ k: 'tabs.avoidCopper', label: 'Avoid copper', type: 'bool' },
		{ k: 'millRadius', label: 'Mill radius (inner fillets)', type: 'num', step: 0.1, min: 0, unit: 'mm' },
	]],
	['Mousebites', [
		{ k: 'mousebites.enabled', label: 'Mousebites', type: 'bool' },
		{ k: 'mousebites.drill', label: 'Drill', type: 'num', step: 0.05, min: 0.2, unit: 'mm' },
		{ k: 'mousebites.pitch', label: 'Pitch', type: 'num', step: 0.05, min: 0.3, unit: 'mm' },
		{ k: 'mousebites.offset', label: 'Offset into board', type: 'num', step: 0.05, unit: 'mm' },
		{ k: 'mousebites.prolong', label: 'Prolong past tab', type: 'num', step: 0.1, min: 0, unit: 'mm' },
	]],
	['Rail features', [
		{ k: 'tooling.enabled', label: 'Tooling holes', type: 'bool' },
		{ k: 'tooling.diameter', label: 'Hole Ø', type: 'num', step: 0.001, min: 0.5, unit: 'mm' },
		{ k: 'tooling.maskExpansion', label: 'Hole mask expansion', type: 'num', step: 0.001, min: 0, unit: 'mm' },
		{ k: 'fiducials.enabled', label: 'Fiducials', type: 'bool' },
		{ k: 'fiducials.diameter', label: 'Fiducial Ø', type: 'num', step: 0.1, min: 0.5, unit: 'mm' },
		{ k: 'fiducials.opening', label: 'Mask opening Ø', type: 'num', step: 0.1, min: 0.5, unit: 'mm' },
		{ k: 'fiducials.count', label: 'Fiducials per side', type: 'select', options: [[4, '4 (JLCPCB)'], [3, '3 (L pattern)']] },
		{ k: 'fiducials.sides', label: 'Fiducial sides', type: 'select', options: [['auto', 'Auto (bottom if parts there)'], ['top', 'Top only'], ['both', 'Top + bottom']] },
		{ k: 'label.enabled', label: 'Rail label', type: 'bool' },
		{ k: 'label.text', label: 'Label text', type: 'text' },
	]],
	['V-cut & checks', [
		{ k: 'vcut.layer', label: 'V-cut layer', type: 'select', options: [[13, 'Document (EasyEDA default)'], [14, 'Mechanical'], [11, 'Board Outline']] },
		{ k: 'vcut.copperClearance', label: 'Copper ↔ V-cut', type: 'num', step: 0.05, min: 0, unit: 'mm' },
		{ k: 'tabCopperClearance', label: 'Copper ↔ mousebite', type: 'num', step: 0.05, min: 0, unit: 'mm' },
	]],
	['Naming', [
		{ k: 'rename.nets', label: 'Nets', type: 'select', options: [['instance', 'Suffix per board (GND_P1)'], ['keep', 'Keep names']] },
		{ k: 'rename.designators', label: 'Designators', type: 'select', options: [['dup-suffix', 'Suffix duplicates only'], ['all-suffix', 'Suffix all'], ['keep', 'Keep']] },
	]],
];

function getPath(o: any, path: string): any {
	return path.split('.').reduce((a, k) => a?.[k], o);
}
function setPath(o: any, path: string, v: any): void {
	const ks = path.split('.');
	let cur = o;
	for (const k of ks.slice(0, -1)) cur = cur[k] ??= {};
	cur[ks[ks.length - 1]] = v;
}

function fieldRow(f: Field, get: () => any, set: (v: any) => void): HTMLElement {
	let input: HTMLElement;
	const v = get();
	if (f.type === 'bool') {
		input = h('input', { type: 'checkbox', checked: !!v, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) });
	}
	else if (f.type === 'select') {
		input = h('select', { onchange: (e: Event) => {
			const raw = (e.target as HTMLSelectElement).value;
			set(typeof f.options[0][0] === 'number' ? Number(raw) : raw);
		} }, ...f.options.map(([val, lab]) => h('option', { value: val, selected: String(val) === String(v) }, lab)));
	}
	else if (f.type === 'num') {
		input = h('input', { type: 'number', step: f.step ?? 0.1, min: f.min, value: v ?? '', onchange: (e: Event) => {
			const raw = (e.target as HTMLInputElement).value;
			set(raw === '' ? undefined : Number(raw));
		} });
	}
	else {
		input = h('input', { type: 'text', value: v ?? '', onchange: (e: Event) => set((e.target as HTMLInputElement).value) });
	}
	return h('label', { class: `row${f.type === 'bool' ? ' bool' : ''}` }, h('span', {}, f.label), h('span', { class: 'ctl' }, input, 'unit' in f && f.unit ? h('em', {}, f.unit) : undefined));
}

function renderInspector(): void {
	for (const t of ['panel', 'selection', 'issues'] as const) $(`#tab-${t}`).classList.toggle('active', S.inspectorTab === t);
	const body = $('#inspector-body');
	body.replaceChildren();
	renderIssueBadge();
	if (S.inspectorTab === 'panel') {
		for (const [title, fields] of PANEL_FIELDS) {
			body.append(h('h4', {}, title));
			for (const f of fields) {
				const solid = !!S.layout.config.frame.fill;
				if ((solid && f.k === 'frame.margin') || (!solid && f.k === 'frame.cutWidth'))
					continue;
				const fType = S.layout.config.frame.type;
				const fullFrame = fType === 'full' && !solid;
				const hasRails = fType !== 'none' || solid;
				if (!fullFrame && f.k === 'frame.cuts')
					continue;
				if (!hasRails && (f.k === 'frame.cutSpacing' || f.k === 'frame.cutType'))
					continue;
				body.append(fieldRow(f, () => {
					const v = getPath(S.layout.config, f.k);
					return f.k === 'frame.margin' && v === undefined ? S.layout.config.spacing : v;
				}, (v) => {
					setPath(S.layout.config, f.k, v);
					commit();
				}));
			}
		}
		body.append(h('p', { class: 'hint' }, `Fab profile: ${S.layout.config.fab.name}. V-cut panels must be ${S.layout.config.fab.minVcutPanel.join('×')}–${S.layout.config.fab.maxVcutPanel.join('×')} mm.`));
		return;
	}
	if (S.inspectorTab === 'selection' && S.ov.selTab !== undefined && S.geo?.tabs[S.ov.selTab]) {
		renderTabInspector(body, S.ov.selTab);
		return;
	}
	if (S.inspectorTab === 'selection' && S.selRail && S.ov.selRail?.length && S.geo) {
		renderRailInspector(body);
		return;
	}
	if (S.inspectorTab === 'selection') {
		const sel = S.layout.instances.filter(i => S.ov.selection.has(i.uid));
		if (!sel.length) {
			body.append(h('p', { class: 'hint' }, 'Select a board on the canvas. Drag to move, R to rotate, Del to delete, Ctrl+D to duplicate. Shift-click to multi-select.'));
			return;
		}
		if (sel.length > 1) {
			body.append(h('h4', {}, `${sel.length} boards selected`));
			const groups = [...new Set(sel.map(i => i.group).filter(Boolean))] as Array<string>;
			if (groups.length === 1 && sel.every(i => i.group === groups[0])) {
				body.append(h('div', { class: 'btn-row' }, h('button', { onclick: () => {
					const m = mergePieces(S.layout, boardsMap(), groups[0]);
					if (m) {
						S.ov.selection = new Set([m.uid]);
						commit();
					}
				} }, 'Merge pieces back')));
			}
			body.append(selectionButtons());
			return;
		}
		const inst = sel[0];
		const slot = S.slots.get(inst.boardId);
		const nPieces = slot?.board?.region.length ?? 0;
		body.append(h('h4', {}, `P${S.layout.instances.indexOf(inst) + 1} · ${slot?.info.name ?? inst.boardId}${inst.piece !== undefined ? ` · piece ${inst.piece + 1} of ${nPieces}` : ''}`));
		if (inst.piece === undefined && nPieces > 1) {
			body.append(h('div', { class: 'row' }, h('span', { class: 'hint' }, `This board has ${nPieces} separate pieces.`), h('button', { title: 'Turn every outline piece into its own item you can move and rotate separately', onclick: () => {
				const r = splitInstance(S.layout, boardsMap(), inst.uid);
				if (!r)
					return;
					// nothing selected: the next click picks a single piece
				S.ov.selection.clear();
				commit();
				edaApi.toast(r.spanning
					? `Split into ${r.pieces.length} pieces. ${r.spanning} item(s) (tracks, pours…) span several pieces and go with the piece holding most of them; check them before moving pieces apart.`
					: `Split into ${r.pieces.length} pieces. Drag them anywhere; "Merge pieces back" restores the board.`, r.spanning ? 'warn' : 'success');
			} }, 'Split into pieces')));
		}
		if (inst.piece !== undefined && inst.group) {
			const group = inst.group;
			body.append(h('div', { class: 'btn-row' }, h('button', { title: 'Select every piece of this board', onclick: () => {
				S.ov.selection = new Set(S.layout.instances.filter(i => i.group === group).map(i => i.uid));
				renderInspector();
				redraw();
			} }, 'Select all pieces'), h('button', { title: 'Put the pieces back into one board, as designed (relative to this piece)', onclick: () => {
				// merge relative to the selected piece
				const m = mergePieces(S.layout, boardsMap(), group, inst.uid);
				if (m) {
					S.ov.selection = new Set([m.uid]);
					commit();
				}
			} }, 'Merge pieces back')));
		}
		const numField = (k: 'x' | 'y', label: string) => fieldRow({ k, label, type: 'num', step: 0.1, unit: 'mm' }, () => +inst[k].toFixed(3), (v) => {
			inst[k] = v;
			commit();
		});
		body.append(numField('x', 'Center X'), numField('y', 'Center Y'));
		body.append(fieldRow({ k: 'rot', label: 'Rotation', type: 'num', step: 90, unit: '°' }, () => inst.rot, (v) => {
			inst.rot = ((Number(v) % 360) + 360) % 360;
			commit();
		}));
		body.append(fieldRow({ k: 'locked', label: 'Locked (auto-pack keeps it)', type: 'bool' }, () => !!inst.locked, (v) => {
			inst.locked = v;
			commit();
		}));
		const pIdx = S.geo?.placed.findIndex(p => p.inst.uid === inst.uid) ?? -1;
		const nTabs = S.geo ? S.geo.tabs.filter(t => t.board === pIdx && !t.full).length : 0;
		body.append(h('h4', {}, 'Tabs'));
		body.append(h('div', { class: 'row' }, h('span', {}, inst.tabs === 'manual' ? `Manual · ${nTabs} tab(s)` : `Automatic · ${nTabs} tab(s)`), inst.tabs === 'manual'
			? h('button', { title: 'Drop this board\'s manual tabs and generate them automatically again', onclick: () => {
					resetTabs(S.layout, inst.uid);
					clearTabSel();
					commit();
				} }, 'Reset to auto')
			: h('button', { title: 'Freeze the current auto tabs so you can move or delete them one by one', disabled: !S.geo, onclick: () => {
					if (!S.geo)
						return;
					detachTabs(S.layout, boardsMap(), S.geo, inst.uid);
					commit();
				} }, 'Edit manually')));
		body.append(h('p', { class: 'hint' }, 'Click a tab to select it, drag it along the edge, Del to remove it. Tab tool (T) adds tabs.'));
		body.append(h('h4', {}, 'Separation per side'));
		for (const side of ['top', 'bottom', 'left', 'right'] as Array<Side>) {
			body.append(fieldRow({ k: side, label: side[0].toUpperCase() + side.slice(1), type: 'select', options: [['auto', 'Auto tabs'], ['tabs', 'Tabs'], ['vcut', 'V-cut'], ['none', 'None']] }, () => inst.sides?.[side] ?? 'auto', (v: SideMode) => {
				inst.sides = { ...inst.sides, [side]: v };
				commit();
			}));
		}
		body.append(selectionButtons());
		const b = slot?.board;
		if (b?.warnings.length)
			body.append(h('p', { class: 'hint warn' }, b.warnings.join(' · ')));
		return;
	}
	// issues
	const issues = [...(S.geo?.issues ?? [])].sort((a, b) => order(a.level) - order(b.level));
	if (!S.copperChecked)
		body.append(h('button', { class: 'wide', onclick: () => validateCopper() }, 'Run copper clearance check'));
	if (!issues.length)
		body.append(h('p', { class: 'hint' }, 'No issues.'));
	for (const i of issues) {
		body.append(h('div', { class: `issue ${i.level}${i.at ? ' link' : ''}`, onclick: () => {
			if (!i.at)
				return;
			view.centerOn(toMm(i.at.x), toMm(i.at.y));
			S.ov.flash = { x: toMm(i.at.x), y: toMm(i.at.y), t: performance.now() };
			redraw();
		} }, h('b', {}, i.level === 'error' ? '✖' : i.level === 'warning' ? '▲' : 'ℹ'), ' ', i.msg));
	}
}
function order(l: string): number {
	return l === 'error' ? 0 : l === 'warning' ? 1 : 2;
}

function selectionButtons(): HTMLElement {
	return h('div', { class: 'btn-row' }, h('button', { onclick: () => rotateSel(90) }, '⟲ 90°'), h('button', { onclick: () => rotateSel(-90) }, '⟳ 90°'), h('button', { onclick: () => duplicateSel() }, 'Duplicate'), h('button', { class: 'danger', onclick: () => deleteSel() }, 'Delete'));
}

function renderRailInspector(body: HTMLElement): void {
	const geo = S.geo!;
	const segs = S.ov.selRail!.map(k => geo.railCutSegs[k]);
	const sg = segs[0];
	const cfg = S.layout.config;
	const vc = cfg.frame.cutType === 'vcut';
	body.append(h('h4', {}, `Rail cut · ${sg.axis === 'v' ? 'vertical' : 'horizontal'} (${vc ? 'V-cut' : 'mousebites'})`));
	body.append(h('p', { class: 'hint' }, sg.auto
		? 'One of the evenly spaced cuts (Panel → Frame → rail cut spacing). Moving or deleting it turns all of them into individual cuts.'
		: 'Drag it on the canvas (snaps to grid, guides and board edges; Alt = free), use the arrow keys (Shift = 0.1 mm), or type a position.'));
	body.append(fieldRow({ k: 'pos', label: sg.axis === 'v' ? 'Position X' : 'Position Y', type: 'num', step: 0.1, unit: 'mm' }, () => +toMm(sg.pos).toFixed(3), v => railEdit(k => moveRailCut(S.layout, geo, k, v))));
	if (!vc)
		body.append(h('div', { class: 'row' }, h('span', {}, 'Holes'), h('span', {}, `${segs.length} row${segs.length > 1 ? 's' : ''}`)));
	body.append(h('div', { class: 'btn-row' }, h('button', { class: 'danger', onclick: () => railEdit(k => deleteRailCut(S.layout, geo, k)) }, 'Delete cut')));
}

function renderTabInspector(body: HTMLElement, k: number): void {
	const geo = S.geo!;
	const t = geo.tabs[k];
	const p = geo.placed[t.board];
	const mt = t.manualUid ? S.layout.manualTabs.find(m => m.uid === t.manualUid) : undefined;
	const cfg = S.layout.config;
	body.append(h('h4', {}, `Tab on ${p ? `${p.tag} · ${p.board.name}` : 'board'}`));
	body.append(h('p', { class: 'hint' }, t.full
		? 'V-cut bridge: controlled by the side\'s separation mode.'
		: mt
			? 'Manual tab: follows its board when the board moves or rotates.'
			: 'Automatic tab. Editing it switches this board to manual tabs (its other tabs stay where they are).'));
	if (t.full)
		return;
	/** Apply an edit to the (manual) tab; rolls back if it cannot be placed. */
	const edit = (what: string, f: (m: NonNullable<typeof mt>) => void) => tryTabEdit(() => {
		const m = ensureManual(S.layout, boardsMap(), geo, k);
		if (m)
			f(m);
		return m;
	}, what);
	const linkNames = t.links.map(l => (l < 0
		? 'frame'
		: (() => {
				const pc = geo.pieces[l];
				return pc ? geo.placed[pc.board].tag : '?';
			})()));
	body.append(h('div', { class: 'row' }, h('span', {}, 'Connects to'), h('span', {}, linkNames.join(', ') || '—')));

	// position & size
	body.append(h('h4', {}, 'Position & size'));
	const cx = +toMm(t.center.x).toFixed(3);
	const cy = +toMm(t.center.y).toFixed(3);
	body.append(fieldRow({ k: 'x', label: 'Centre X', type: 'num', step: 0.1, unit: 'mm' }, () => cx, v => tryTabEdit(() => moveTab(S.layout, boardsMap(), geo, k, v, cy), 'move the tab there')));
	body.append(fieldRow({ k: 'y', label: 'Centre Y', type: 'num', step: 0.1, unit: 'mm' }, () => cy, v => tryTabEdit(() => moveTab(S.layout, boardsMap(), geo, k, cx, v), 'move the tab there')));
	body.append(fieldRow({ k: 'width', label: 'Width', type: 'num', step: 0.5, min: 1, unit: 'mm' }, () => +(toMm(t.width)).toFixed(2), v => edit('make the tab that wide', (m) => {
		m.width = v;
	})));

	// direction
	body.append(h('h4', {}, 'Direction'));
	const dirNow = mt?.direction ?? 'default';
	body.append(fieldRow({ k: 'direction', label: 'Direction', type: 'select', options: [['default', `Panel default (${cfg.tabs.direction === 'perpendicular' ? 'perpendicular' : 'axis'})`], ['axis', 'Panel axis (X / Y)'], ['perpendicular', 'Perpendicular to edge'], ['fixed', 'Custom angle']] }, () => dirNow, (v) => {
		if (v === 'fixed') {
			edit('turn the tab that way', (m) => {
				m.direction = 'fixed';
			});
			return;
		}
		edit('turn the tab that way', (m) => {
			if (v === 'default')
				delete m.direction;
			else m.direction = v;
		});
	}));
	const angle = +((Math.atan2(t.n.y, t.n.x) * 180) / Math.PI).toFixed(1);
	body.append(fieldRow({ k: 'angle', label: 'Angle (0° = right, 90° = up)', type: 'num', step: 5, unit: '°' }, () => angle, v => tryTabEdit(() => setTabAngle(S.layout, boardsMap(), geo, k, v), 'turn the tab to that angle')));

	// mousebites
	body.append(h('h4', {}, 'Mousebites'));
	const mbMode = mt?.mb ? (mt.mb.enabled === false ? 'off' : 'custom') : 'default';
	body.append(fieldRow({ k: 'mbmode', label: 'Mousebites', type: 'select', options: [['default', 'Panel default'], ['custom', 'Custom for this tab'], ['off', 'Off (solid tab)']] }, () => mbMode, v => edit('change the mousebites', (m) => {
		if (v === 'default')
			delete m.mb;
		else if (v === 'off')
			m.mb = { enabled: false };
		else m.mb = { enabled: true, drill: cfg.mousebites.drill, pitch: cfg.mousebites.pitch, offset: cfg.mousebites.offset, prolong: cfg.mousebites.prolong };
	})));
	if (mbMode === 'custom' && mt?.mb) {
		const mb = mt.mb;
		const num = (key: 'drill' | 'pitch' | 'offset' | 'prolong', label: string, step: number) => fieldRow({ k: key, label, type: 'num', step, unit: 'mm' }, () => mb[key] ?? cfg.mousebites[key], v => edit('change the mousebites', (m) => {
			m.mb = { ...m.mb, [key]: v };
		}));
		body.append(num('drill', 'Drill', 0.05), num('pitch', 'Pitch', 0.05), num('offset', 'Offset into board', 0.05), num('prolong', 'Prolong past tab', 0.1));
	}

	body.append(h('div', { class: 'btn-row' }, h('button', { title: 'Copy this tab further along the same edge', onclick: () => {
		const before = snapshot();
		const cands = duplicateTab(S.layout, boardsMap(), geo, k);
		if (!cands)
			return;
		const ok = cands.some(c => tryTabEdit(() => {
			// the original may have been frozen from an auto tab: make sure the board is manual
			ensureManual(S.layout, boardsMap(), geo, k);
			S.layout.manualTabs.push(c);
			return c;
		}, 'duplicate the tab', true));
		if (!ok) {
			S.layout = normalizeLayout(JSON.parse(before));
			edaApi.toast('No room for another tab next to this one on this edge', 'warn');
		}
	} }, 'Duplicate'), h('button', { class: 'danger', onclick: () => deleteSelectedTab() }, 'Delete'), p && p.inst.tabs === 'manual'
		? h('button', { onclick: () => {
				resetTabs(S.layout, p.inst.uid);
				clearTabSel();
				commit();
			} }, 'Reset board to auto')
		: undefined, p
		? h('button', { onclick: () => {
				clearTabSel();
				S.ov.selection = new Set([p.inst.uid]);
				renderInspector();
				redraw();
			} }, 'Select board')
		: undefined));
	body.append(h('p', { class: 'hint' }, 'Drag the tab along the edge or nudge it with the arrow keys (Shift = 0.1 mm). Del removes it.'));
}

/**
 * Apply a tab edit; if the resulting manual tab cannot be placed (nothing to
 * connect to, overlaps another tab…) roll back and explain instead of losing it.
 */
function tryTabEdit(edit: () => { uid: string } | undefined, what: string, quiet = false): boolean {
	const before = snapshot();
	const mt = edit();
	if (!mt) {
		S.layout = normalizeLayout(JSON.parse(before));
		return false;
	}
	const geo = computePanel(S.layout, boardsMap(), boardInfo);
	if (!geo.tabs.some(t => t.manualUid === mt.uid)) {
		S.layout = normalizeLayout(JSON.parse(before));
		if (!quiet) {
			edaApi.toast(`Can't ${what}: no board, rail or scrap within the max tab length (${S.layout.config.tabs.maxLength} mm), or it overlaps another tab`, 'warn');
			setStatus(`Can't ${what}.`);
		}
		redraw();
		return false;
	}
	S.geo = geo;
	S.selTabUid = mt.uid;
	S.ov.selTab = geo.tabs.findIndex(t => t.manualUid === mt.uid);
	S.inspectorTab = 'selection';
	commit();
	return true;
}

function deleteSelectedTab(): void {
	const k = S.ov.selTab;
	if (k === undefined || !S.geo)
		return;
	if (S.geo.tabs[k]?.full) {
		edaApi.toast('V-cut bridges are set by the side mode (Selection → Separation per side)', 'info');
		return;
	}
	if (deleteTab(S.layout, boardsMap(), S.geo, k)) {
		clearTabSel();
		commit();
	}
}

function validateCopper(): void {
	if (!S.geo)
		return;
	setStatus('Checking copper clearance…');
	setTimeout(() => {
		const found = checkCopperClearance(S.geo!, S.layout);
		S.copperChecked = true;
		setStatus(found.length ? `${found.length} copper clearance issue(s)` : 'Copper clearance OK');
		S.inspectorTab = 'issues';
		renderInspector();
		redraw();
	}, 10);
}

// ---------------------------------------------------------------------------
// selection ops
// ---------------------------------------------------------------------------
function selected(): Array<Instance> {
	return S.layout.instances.filter(i => S.ov.selection.has(i.uid));
}

function rotateSel(deg: number): void {
	const sel = selected();
	if (!sel.length)
		return;
	if (sel.length === 1) {
		sel[0].rot = ((sel[0].rot + deg) % 360 + 360) % 360;
	}
	else {
		// rotate the group about its center
		const cx = sel.reduce((s, i) => s + i.x, 0) / sel.length;
		const cy = sel.reduce((s, i) => s + i.y, 0) / sel.length;
		const T = new Xform(deg, { x: cx, y: cy }, { x: cx, y: cy });
		for (const i of sel) {
			const p = T.pt({ x: i.x, y: i.y });
			i.x = p.x;
			i.y = p.y;
			i.rot = ((i.rot + deg) % 360 + 360) % 360;
		}
	}
	commit();
}

function duplicateSel(): void {
	const sel = selected();
	if (!sel.length)
		return;
	const bb = layoutBBox({ ...S.layout, instances: sel }, boardsMap());
	const dx = bb ? bb.maxX - bb.minX + S.layout.config.spacing : 10;
	// copies of split pieces form their own group (merging one set never takes the other)
	const newGroup = new Map<string, string>();
	const copies = sel.map((i) => {
		const c = { ...structuredClone(i), uid: uid(), x: i.x + dx, locked: false };
		if (c.group) {
			if (!newGroup.has(c.group))
				newGroup.set(c.group, uid());
			c.group = newGroup.get(c.group);
		}
		return c;
	});
	sel.forEach((orig, n) => {
		for (const mt of S.layout.manualTabs.filter(m => m.inst === orig.uid)) S.layout.manualTabs.push({ ...mt, uid: uid(), inst: copies[n].uid });
	});
	S.layout.instances.push(...copies);
	S.ov.selection = new Set(copies.map(c => c.uid));
	commit();
}

function deleteSel(): void {
	if (!S.ov.selection.size)
		return;
	S.layout.instances = S.layout.instances.filter(i => !S.ov.selection.has(i.uid));
	S.layout.manualTabs = S.layout.manualTabs.filter(m => !m.inst || !S.ov.selection.has(m.inst));
	S.ov.selection.clear();
	clearTabSel();
	commit();
}

function panelBBoxMm(): { minX: number; minY: number; maxX: number; maxY: number } | undefined {
	if (S.geo && Number.isFinite(S.geo.outer.minX))
		return { minX: toMm(S.geo.outer.minX), minY: toMm(S.geo.outer.minY), maxX: toMm(S.geo.outer.maxX), maxY: toMm(S.geo.outer.maxY) };
	return layoutBBox(S.layout, boardsMap());
}

// ---------------------------------------------------------------------------
// canvas interaction
// ---------------------------------------------------------------------------
function hitInstance(x: number, y: number): Instance | undefined {
	const bm = boardsMap();
	for (let k = S.layout.instances.length - 1; k >= 0; k--) {
		const inst = S.layout.instances[k];
		const b = bm.get(inst.boardId);
		if (!b?.region.length)
			continue;
		const region = transformMP(instRegion(b, inst), instXform(inst, b));
		if (pointInMP(mm(x), mm(y), region))
			return inst;
	}
	for (let k = S.layout.instances.length - 1; k >= 0; k--) {
		const inst = S.layout.instances[k];
		const b = bm.get(inst.boardId);
		if (!b?.region.length)
			continue;
		const bb = instanceBBox(inst, b);
		if (x >= bb.minX && x <= bb.maxX && y >= bb.minY && y <= bb.maxY)
			return inst;
	}
	return undefined;
}

interface DragState { guide?: string; kind: 'move' | 'pan' | 'marquee' | 'tab' | 'guide' | 'newGuide' | 'rail'; rail?: number; sx: number; sy: number; wx: number; wy: number; moved: boolean; add?: boolean }
let drag: DragState | undefined;
let spaceDown = false;

interface SnapCache {
	gb: { minX: number; minY: number; maxX: number; maxY: number };
	/** moving outline (mil, at drag start) + subsampled vertices (mm) */
	movMP: MultiPolygon;
	movPts: Array<[number, number]>;
	others: Array<{ mp: MultiPolygon; bb: { minX: number; minY: number; maxX: number; maxY: number }; pts: Array<[number, number]> }>;
}

function subsample(mp: MultiPolygon, max = 300): Array<[number, number]> {
	const all: Array<[number, number]> = [];
	for (const poly of mp) {
		for (const [x, y] of poly[0]) all.push([toMm(x), toMm(y)]);
	}
	const step = Math.max(1, Math.ceil(all.length / max));
	return all.filter((_, k) => k % step === 0);
}

function buildSnapCache(): SnapCache | undefined {
	const bm = boardsMap();
	const sel = selected();
	const gb = layoutBBox({ ...S.layout, instances: sel }, bm);
	if (!gb)
		return undefined;
	const regionOf = (i: Instance) => {
		const b = bm.get(i.boardId)!;
		return transformMP(instRegion(b, i), instXform(i, b));
	};
	const movMP: MultiPolygon = sel.filter(i => bm.get(i.boardId)?.region.length).flatMap(regionOf);
	const others = S.layout.instances
		.filter(i => !S.ov.selection.has(i.uid) && bm.get(i.boardId)?.region.length)
		.map((i) => {
			const mp = regionOf(i);
			const b = mpBBox(mp);
			return { mp, bb: { minX: toMm(b.minX), minY: toMm(b.minY), maxX: toMm(b.maxX), maxY: toMm(b.maxY) }, pts: subsample(mp) };
		});
	return { gb, movMP, movPts: subsample(movMP), others };
}

/** Closest outline-to-outline distance (mm) between the moving selection (offset dx, dy) and other boards. */
function closestGap(c: SnapCache, dx: number, dy: number, within: number): { d: number; overlap?: boolean; a: { x: number; y: number }; b: { x: number; y: number } } | undefined {
	let best: { d: number; overlap?: boolean; a: { x: number; y: number }; b: { x: number; y: number } } | undefined;
	const mine = { minX: c.gb.minX + dx, minY: c.gb.minY + dy, maxX: c.gb.maxX + dx, maxY: c.gb.maxY + dy };
	for (const o of c.others) {
		if (o.bb.minX > mine.maxX + within || o.bb.maxX < mine.minX - within || o.bb.minY > mine.maxY + within || o.bb.maxY < mine.minY - within)
			continue;
		for (const [x, y] of c.movPts) {
			if (pointInMP(mm(x + dx), mm(y + dy), o.mp))
				return { d: 0, overlap: true, a: { x: x + dx, y: y + dy }, b: { x: x + dx, y: y + dy } };
		}
		for (const [x, y] of o.pts) {
			if (pointInMP(mm(x - dx), mm(y - dy), c.movMP))
				return { d: 0, overlap: true, a: { x, y }, b: { x, y } };
		}
		for (const [x, y] of c.movPts) {
			const n = nearestOnBoundary(mm(x + dx), mm(y + dy), o.mp);
			const d = toMm(n.d);
			if (!best || d < best.d)
				best = { d, a: { x: x + dx, y: y + dy }, b: { x: toMm(n.x), y: toMm(n.y) } };
		}
		for (const [x, y] of o.pts) {
			const n = nearestOnBoundary(mm(x - dx), mm(y - dy), c.movMP);
			const d = toMm(n.d);
			if (!best || d < best.d)
				best = { d, a: { x: toMm(n.x) + dx, y: toMm(n.y) + dy }, b: { x, y } };
		}
	}
	return best;
}

/** Candidate snap lines (mm) for one axis. */
function axisTargets(axis: 'x' | 'y', c: SnapCache): { align: Array<number>; before: Array<number>; after: Array<number> } {
	const P = S.prefs;
	const sp = S.layout.config.spacing;
	const align: Array<number> = [];
	const before: Array<number> = []; // my max edge goes here
	const after: Array<number> = []; // my min edge goes here
	if (P.snapGuides) {
		for (const g of S.layout.guides) {
			if (g.axis === axis)
				align.push(g.pos);
		}
	}
	if (P.snapEdges) {
		align.push(0);
		for (const o of c.others) {
			const lo = axis === 'x' ? o.bb.minX : o.bb.minY;
			const hi = axis === 'x' ? o.bb.maxX : o.bb.maxY;
			align.push(lo, hi, (lo + hi) / 2);
			before.push(lo - sp);
			after.push(hi + sp);
		}
	}
	return { align, before, after };
}

let snapCache: SnapCache | undefined;

function snapDrag(dx: number, dy: number, noSnap: boolean): { dx: number; dy: number } {
	S.ov.guides = [];
	S.ov.gapMark = undefined;
	S.ov.snapPts = undefined;
	const c = snapCache;
	if (noSnap || !c)
		return { dx, dy };
	const P = S.prefs;
	const thr = 7 / view.cam.scale;
	const sp = S.layout.config.spacing;

	// 1) outline gap: pull the real outlines to exactly the board spacing
	if (P.snapGap) {
		const g = closestGap(c, dx, dy, sp + 10);
		if (g?.overlap) {
			S.ov.gapMark = { a: g.a, b: g.b, label: 'overlap', bad: true };
		}
		else if (g && g.d > 1e-3) {
			if (Math.abs(g.d - sp) < thr) {
				const ux = (g.a.x - g.b.x) / g.d;
				const uy = (g.a.y - g.b.y) / g.d;
				const k = sp - g.d;
				const ndx = dx + ux * k;
				const ndy = dy + uy * k;
				S.ov.gapMark = { a: g.b, b: { x: g.a.x + ux * k, y: g.a.y + uy * k }, label: `${sp.toFixed(2)} mm ✓` };
				return { dx: ndx, dy: ndy };
			}
			if (g.d < sp + 10)
				S.ov.gapMark = { a: g.b, b: g.a, label: `${g.d.toFixed(2)} mm`, bad: g.d < S.layout.config.fab.minSpacing };
		}
	}

	// 2) edges / centres / guides, 3) grid
	const solve = (axis: 'x' | 'y', delta: number): number => {
		const lo = (axis === 'x' ? c.gb.minX : c.gb.minY) + delta;
		const hi = (axis === 'x' ? c.gb.maxX : c.gb.maxY) + delta;
		const mid = (lo + hi) / 2;
		const t = axisTargets(axis, c);
		let best: { d: number; v: number } | undefined;
		const tryT = (cur: number, v: number) => {
			const d = v - cur;
			if (Math.abs(d) < thr && (!best || Math.abs(d) < Math.abs(best.d)))
				best = { d, v };
		};
		for (const v of t.align) {
			tryT(lo, v);
			tryT(hi, v);
			tryT(mid, v);
		}
		for (const v of t.before) tryT(hi, v);
		for (const v of t.after) tryT(lo, v);
		if (best) {
			S.ov.guides.push({ axis, v: best.v });
			return delta + best.d;
		}
		if (P.snapGrid && P.gridStep > 0)
			return Math.round(lo / P.gridStep) * P.gridStep - (axis === 'x' ? c.gb.minX : c.gb.minY);
		return delta;
	};
	const ndx = solve('x', dx);
	const ndy = solve('y', dy);
	if (S.ov.gapMark) {
		const g = closestGap(c, ndx, ndy, sp + 10);
		S.ov.gapMark = g?.overlap ? { a: g.a, b: g.b, label: 'overlap', bad: true } : g && g.d < sp + 10 ? { a: g.b, b: g.a, label: `${g.d.toFixed(2)} mm`, bad: g.d < S.layout.config.fab.minSpacing } : undefined;
	}
	return { dx: ndx, dy: ndy };
}

/** Snap a guide position to board edges / centres. */
function snapGuidePos(axis: 'x' | 'y', pos: number, free: boolean): number {
	if (free)
		return +pos.toFixed(2);
	const thr = 7 / view.cam.scale;
	const bm = boardsMap();
	let best: { d: number; v: number } | undefined;
	const cands: Array<number> = [0];
	for (const i of S.layout.instances) {
		const b = bm.get(i.boardId);
		if (!b?.region.length)
			continue;
		const bb = instanceBBox(i, b);
		const lo = axis === 'x' ? bb.minX : bb.minY;
		const hi = axis === 'x' ? bb.maxX : bb.maxY;
		cands.push(lo, hi, (lo + hi) / 2);
	}
	if (S.geo && Number.isFinite(S.geo.outer.minX)) {
		const o = S.geo.outer;
		cands.push(...(axis === 'x' ? [toMm(o.minX), toMm(o.maxX), toMm((o.minX + o.maxX) / 2)] : [toMm(o.minY), toMm(o.maxY), toMm((o.minY + o.maxY) / 2)]));
	}
	for (const v of cands) {
		const d = Math.abs(v - pos);
		if (d < thr && (!best || d < best.d))
			best = { d, v };
	}
	if (best)
		return +best.v.toFixed(4);
	const st = S.prefs.snapGrid ? S.prefs.gridStep : 0.01;
	return +(Math.round(pos / st) * st).toFixed(4);
}

// ---------------------------------------------------------------------------
// tab drag snapping: slide along the board edge, snap to guides / other tabs /
// edge centre / corners / mirror position / grid, show dimensions
// ---------------------------------------------------------------------------
interface TabSnapCache {
	k: number;
	n: { x: number; y: number };
	tv: { x: number; y: number };
	c0: { x: number; y: number }; // mm
	region: MultiPolygon; // mil
	halfW: number; // mm
	uMin: number;
	uMax: number;
	uc: number;
	others: Array<{ x: number; y: number }>;
	sameEdge: Array<{ u: number; halfW: number }>;
	poly: Array<[number, number]>; // tab ring (mm)
	/** how far the tab reaches outward from c0 along n (mm) */
	vFar: number;
}
let tabSnap: TabSnapCache | undefined;

function buildTabSnap(k: number): TabSnapCache | undefined {
	const geo = S.geo;
	const t = geo?.tabs[k];
	if (!geo || !t || t.full)
		return undefined;
	const piece = geo.pieces[t.owner] ?? geo.pieces.find(pc => pc.board === t.board);
	if (!piece)
		return undefined;
	const n = t.n;
	const tv = { x: -n.y, y: n.x };
	const c0 = { x: toMm(t.center.x), y: toMm(t.center.y) };
	let uMin = Infinity;
	let uMax = -Infinity;
	for (const poly of piece.region) {
		for (const [x, y] of poly[0]) {
			const u = (toMm(x) - c0.x) * tv.x + (toMm(y) - c0.y) * tv.y;
			uMin = Math.min(uMin, u);
			uMax = Math.max(uMax, u);
		}
	}
	const sameEdge: Array<{ u: number; halfW: number }> = [];
	const others: Array<{ x: number; y: number }> = [];
	geo.tabs.forEach((o, j) => {
		if (j === k || o.full)
			return;
		const oc = { x: toMm(o.center.x), y: toMm(o.center.y) };
		if (o.owner === t.owner && o.n.x * n.x + o.n.y * n.y > 0.99)
			sameEdge.push({ u: (oc.x - c0.x) * tv.x + (oc.y - c0.y) * tv.y, halfW: toMm(o.width) / 2 });
		else others.push(oc); // align with tabs elsewhere (not on this same edge: that would overlap)
	});
	return {
		k,
		n,
		tv,
		c0,
		region: piece.region,
		halfW: toMm(t.width) / 2,
		uMin,
		uMax,
		uc: (uMin + uMax) / 2,
		others,
		sameEdge,
		poly: t.poly[0].map(([x, y]) => [toMm(x), toMm(y)] as [number, number]),
		vFar: Math.max(...t.poly[0].map(([x, y]) => (toMm(x) - c0.x) * n.x + (toMm(y) - c0.y) * n.y)) - S.layout.config.tabs.overlap,
	};
}

/** Board-edge point (mm) at along-edge coordinate u, or undefined past the piece. */
function tabEdgePoint(c: TabSnapCache, u: number): { x: number; y: number } | undefined {
	const P = { x: mm(c.c0.x + c.tv.x * u), y: mm(c.c0.y + c.tv.y * u) };
	let sup = -Infinity;
	for (const poly of c.region) {
		for (const [x, y] of poly[0]) sup = Math.max(sup, (x - P.x) * c.n.x + (y - P.y) * c.n.y);
	}
	const start = { x: P.x + c.n.x * (sup + mm(0.5)), y: P.y + c.n.y * (sup + mm(0.5)) };
	const tt = rayHit(start, { x: -c.n.x, y: -c.n.y }, c.region);
	if (!Number.isFinite(tt))
		return undefined;
	return { x: toMm(start.x - c.n.x * tt), y: toMm(start.y - c.n.y * tt) };
}

function snapTab(w: { x: number; y: number }, free: boolean): { x: number; y: number } {
	S.ov.guides = [];
	S.ov.dims = undefined;
	const c = tabSnap;
	if (!c)
		return w;
	const v = (w.x - c.c0.x) * c.n.x + (w.y - c.c0.y) * c.n.y;
	let u = (w.x - c.c0.x) * c.tv.x + (w.y - c.c0.y) * c.tv.y;
	// pulled well away from the edge: move freely (e.g. onto another side)
	if (Math.abs(v) > 8 || u < c.uMin - 3 || u > c.uMax + 3) {
		S.ov.tabGhostBad = false;
		setBand(c, w);
		return w;
	}
	const ax = Math.abs(c.tv.x) > 0.99 ? 'x' : Math.abs(c.tv.y) > 0.99 ? 'y' : undefined;
	const abs = (uu: number) => (ax === 'x' ? c.c0.x + c.tv.x * uu : c.c0.y + c.tv.y * uu);
	if (!free) {
		const thr = 7 / view.cam.scale;
		const targets: Array<number> = [];
		if (S.prefs.snapGuides && ax) {
			for (const g of S.layout.guides) {
				if (g.axis === ax)
					targets.push((g.pos - (ax === 'x' ? c.c0.x : c.c0.y)) / (ax === 'x' ? c.tv.x : c.tv.y));
			}
		}
		if (S.prefs.snapEdges) {
			for (const o of c.others) targets.push((o.x - c.c0.x) * c.tv.x + (o.y - c.c0.y) * c.tv.y);
			targets.push(c.uc, c.uMin + c.halfW, c.uMax - c.halfW);
			for (const se of c.sameEdge) targets.push(2 * c.uc - se.u);
		}
		let best: number | undefined;
		const clashes = (tg: number) => c.sameEdge.some(se => Math.abs(se.u - tg) < se.halfW + c.halfW);
		for (const tg of targets) {
			if (clashes(tg))
				continue;
			if (Math.abs(tg - u) < thr && (best === undefined || Math.abs(tg - u) < Math.abs(best - u)))
				best = tg;
		}
		if (best !== undefined) {
			u = best;
			if (ax)
				S.ov.guides.push({ axis: ax, v: abs(u) });
		}
		else if (S.prefs.snapGrid && ax) {
			const st = S.prefs.gridStep;
			const a = Math.round(abs(u) / st) * st;
			u = (a - (ax === 'x' ? c.c0.x : c.c0.y)) / (ax === 'x' ? c.tv.x : c.tv.y);
		}
	}
	u = Math.max(c.uMin + c.halfW * 0.5, Math.min(c.uMax - c.halfW * 0.5, u));
	const E = tabEdgePoint(c, u) ?? w;
	// dimensions to the neighbours (or the board ends) on the same edge
	const leftN = c.sameEdge.filter(se => se.u < u).sort((a, b) => b.u - a.u)[0];
	const rightN = c.sameEdge.filter(se => se.u > u).sort((a, b) => a.u - b.u)[0];
	const lLim = leftN ? leftN.u + leftN.halfW : c.uMin;
	const rLim = rightN ? rightN.u - rightN.halfW : c.uMax;
	const off = 2.5;
	const base = { x: E.x - c.tv.x * u + c.n.x * off, y: E.y - c.tv.y * u + c.n.y * off };
	const at = (uu: number) => ({ x: base.x + c.tv.x * uu, y: base.y + c.tv.y * uu });
	const dims: Array<{ a: { x: number; y: number }; b: { x: number; y: number }; label: string }> = [];
	if (u - c.halfW - lLim > 0.05)
		dims.push({ a: at(lLim), b: at(u - c.halfW), label: `${(u - c.halfW - lLim).toFixed(2)} mm${leftN ? '' : ' to end'}` });
	if (rLim - (u + c.halfW) > 0.05)
		dims.push({ a: at(u + c.halfW), b: at(rLim), label: `${(rLim - u - c.halfW).toFixed(2)} mm${rightN ? '' : ' to end'}` });
	S.ov.dims = dims;
	// hint: red ghost when the tab could not reach across or overlaps a neighbour
	const vE = (E.x - c.c0.x) * c.n.x + (E.y - c.c0.y) * c.n.y;
	const tooLong = c.vFar - vE > S.layout.config.tabs.maxLength;
	const overlaps = c.sameEdge.some(se => Math.abs(se.u - u) < se.halfW + c.halfW);
	S.ov.tabGhostBad = tooLong || overlaps;
	if (S.ov.tabGhostBad)
		S.ov.dims = [...dims, { a: E, b: E, label: tooLong ? 'too far from anything to connect' : 'overlaps a tab' }];
	setBand(c, E);
	return E;
}

function setBand(c: TabSnapCache, p: { x: number; y: number }): void {
	const dx = p.x - c.c0.x;
	const dy = p.y - c.c0.y;
	const xs = c.poly.map(q => q[0] + dx);
	const ys = c.poly.map(q => q[1] + dy);
	S.ov.band = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

function hitGuide(sx: number, sy: number): string | undefined {
	for (const g of S.layout.guides) {
		const [gx, gy] = view.toScreen(g.axis === 'x' ? g.pos : 0, g.axis === 'y' ? g.pos : 0);
		if (g.axis === 'x' ? Math.abs(sx - gx) < 4 : Math.abs(sy - gy) < 4)
			return g.uid;
	}
	return undefined;
}

function setupCanvas(canvas: HTMLCanvasElement): void {
	canvas.addEventListener('contextmenu', e => e.preventDefault());
	canvas.addEventListener('dblclick', (e) => {
		const r = canvas.getBoundingClientRect();
		const g = hitGuide(e.clientX - r.left, e.clientY - r.top);
		if (g) {
			S.layout.guides = S.layout.guides.filter(q => q.uid !== g);
			commit();
		}
	});
	canvas.addEventListener('wheel', (e) => {
		e.preventDefault();
		const r = canvas.getBoundingClientRect();
		if (e.ctrlKey || !e.shiftKey)
			view.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
		else view.cam.ox -= e.deltaY;
		redraw();
	}, { passive: false });

	canvas.addEventListener('pointerdown', (e) => {
		canvas.setPointerCapture(e.pointerId);
		const r = canvas.getBoundingClientRect();
		const sx = e.clientX - r.left;
		const sy = e.clientY - r.top;
		const w = view.toWorld(sx, sy);
		if (e.button === 1 || e.button === 2 || spaceDown) {
			drag = { kind: 'pan', sx, sy, wx: w.x, wy: w.y, moved: false };
			return;
		}
		if (S.prefs.showRulers && (sx < RULER || sy < RULER)) {
			if (sx < RULER && sy < RULER)
				return;
			// pull a guide out of a ruler: top ruler -> horizontal, left ruler -> vertical
			const axis = sy < RULER ? 'y' : 'x';
			S.ov.newGuide = { axis, pos: axis === 'x' ? w.x : w.y };
			drag = { kind: 'newGuide', sx, sy, wx: w.x, wy: w.y, moved: false };
			redraw();
			return;
		}
		const gHit = S.ov.tool === 'select' ? hitGuide(sx, sy) : undefined;
		if (gHit && !(S.geo && hitTab(S.geo, w.x, w.y, 3 / view.cam.scale) >= 0)) {
			drag = { kind: 'guide', guide: gHit, sx, sy, wx: w.x, wy: w.y, moved: false };
			return;
		}
		if ((S.ov.tool === 'select' || S.ov.tool === 'railcut') && S.geo) {
			const tabFirst = S.ov.tool === 'select' && hitTab(S.geo, w.x, w.y, 3 / view.cam.scale) >= 0;
			const rk = tabFirst ? -1 : hitRailCut(S.geo, w.x, w.y, 4 / view.cam.scale);
			if (rk >= 0) {
				selectRailSeg(rk);
				drag = { kind: 'rail', rail: rk, sx, sy, wx: w.x, wy: w.y, moved: false };
				redraw();
				return;
			}
		}
		if (S.ov.tool === 'tab') {
			if (!S.geo)
				return;
			const k = hitTab(S.geo, w.x, w.y, 4 / view.cam.scale);
			if (k >= 0) {
				if (deleteTab(S.layout, boardsMap(), S.geo, k)) {
					clearTabSel();
					commit();
				}
				return;
			}
			const geo0 = S.geo;
			let missed = false;
			tryTabEdit(() => {
				const mt = addTabAt(S.layout, boardsMap(), geo0, w.x, w.y);
				missed = !mt;
				return mt;
			}, 'add a tab there');
			if (missed)
				edaApi.toast('Click next to a board edge to add a tab', 'info');
			return;
		}
		if (S.ov.tool === 'railcut') {
			const g = S.geo;
			if (!g || !Number.isFinite(g.outer.minX))
				return;
			const cfg = S.layout.config;
			const wR = cfg.frame.width;
			const o = { minX: toMm(g.outer.minX), minY: toMm(g.outer.minY), maxX: toMm(g.outer.maxX), maxY: toMm(g.outer.maxY) };
			if (cfg.frame.fill) {
				// solid panel: cut across the scrap where clicked (shorter direction; Shift = the other one)
				if (!pointInMP(mm(w.x), mm(w.y), g.frame)) {
					edaApi.toast('Click on the scrap material (not a board or a routing channel)', 'info');
					return;
				}
				const near = S.layout.railCuts.findIndex((rc) => {
					if (rc.at === undefined)
						return false;
					const iv = scrapIntervalAt(g, rc.axis, mm(rc.pos), mm(rc.at));
					const along = rc.axis === 'v' ? mm(w.y) : mm(w.x);
					const d = Math.abs((rc.axis === 'v' ? w.x : w.y) - rc.pos);
					return d < 6 / view.cam.scale + 0.5 && !!iv && along >= iv[0] && along <= iv[1];
				});
				if (near >= 0) {
					S.layout.railCuts.splice(near, 1);
					commit();
					return;
				}
				const st = S.prefs.snapGrid ? S.prefs.gridStep : 0.01;
				const snapPos = (v: number) => +(e.altKey ? v : Math.round(v / st) * st).toFixed(3);
				const ivV = scrapIntervalAt(g, 'v', mm(snapPos(w.x)), mm(w.y));
				const ivH = scrapIntervalAt(g, 'h', mm(snapPos(w.y)), mm(w.x));
				const lenV = ivV ? ivV[1] - ivV[0] : Infinity;
				const lenH = ivH ? ivH[1] - ivH[0] : Infinity;
				let axis: 'v' | 'h' = lenV <= lenH ? 'v' : 'h';
				if (e.shiftKey)
					axis = axis === 'v' ? 'h' : 'v';
				if ((axis === 'v' && !ivV) || (axis === 'h' && !ivH)) {
					edaApi.toast('No scrap to cut in that direction here', 'info');
					return;
				}
				S.layout.railCuts.push(axis === 'v'
					? { uid: uid(), axis, pos: snapPos(w.x), at: +w.y.toFixed(3) }
					: { uid: uid(), axis, pos: snapPos(w.y), at: +w.x.toFixed(3) });
				commit();
				return;
			}
			const hasH = cfg.frame.type === 'tb' || cfg.frame.type === 'full';
			const hasV = cfg.frame.type === 'lr' || cfg.frame.type === 'full';
			const inH = w.x >= o.minX && w.x <= o.maxX && (w.y >= o.maxY - wR || w.y <= o.minY + wR);
			const inV = w.y >= o.minY && w.y <= o.maxY && (w.x <= o.minX + wR || w.x >= o.maxX - wR);
			let axis: 'v' | 'h' | undefined;
			if (inH && hasH)
				axis = 'v';
			else if (inV && hasV)
				axis = 'h';
			if (!axis) {
				edaApi.toast(cfg.frame.type === 'none' ? 'Rail cuts need rails, a frame or a solid panel (Panel → Frame)' : 'Click on a rail to cut it', 'info');
				return;
			}
			const raw = axis === 'v' ? w.x : w.y;
			const rail = axis === 'v' ? (w.y >= (o.minY + o.maxY) / 2 ? 'top' : 'bottom') : (w.x <= (o.minX + o.maxX) / 2 ? 'left' : 'right');
			const near = S.layout.railCuts.findIndex(rc => rc.axis === axis && (!rc.rail || rc.rail === rail) && Math.abs(rc.pos - raw) < 6 / view.cam.scale + 0.5);
			if (near >= 0) {
				S.layout.railCuts.splice(near, 1);
			}
			else {
				const st = S.prefs.snapGrid ? S.prefs.gridStep : 0.01;
				S.layout.railCuts.push({ uid: uid(), axis, rail, pos: +(e.altKey ? raw : Math.round(raw / st) * st).toFixed(3) });
			}
			commit();
			return;
		}
		if (S.ov.tool === 'vcut') {
			const axis = e.shiftKey ? 'v' : 'h';
			const pos = +(axis === 'h' ? w.y : w.x).toFixed(2);
			const near = S.layout.vcuts.findIndex(v => v.axis === axis && Math.abs(v.pos - pos) < 6 / view.cam.scale + 0.5);
			if (near >= 0)
				S.layout.vcuts.splice(near, 1);
			else S.layout.vcuts.push({ axis, pos });
			commit();
			return;
		}
		if (S.geo && !e.shiftKey) {
			const k = hitTab(S.geo, w.x, w.y, 3 / view.cam.scale);
			if (k >= 0) {
				S.ov.selTab = k;
				S.selTabUid = S.geo.tabs[k].manualUid;
				S.ov.selection.clear();
				S.inspectorTab = 'selection';
				renderInspector();
				drag = { kind: 'tab', sx, sy, wx: w.x, wy: w.y, moved: false };
				tabSnap = buildTabSnap(k);
				redraw();
				return;
			}
		}
		clearTabSel();
		const hit = hitInstance(w.x, w.y);
		if (hit) {
			if (e.shiftKey || e.ctrlKey || e.metaKey) {
				if (S.ov.selection.has(hit.uid))
					S.ov.selection.delete(hit.uid);
				else S.ov.selection.add(hit.uid);
			}
			else if (!S.ov.selection.has(hit.uid)) {
				S.ov.selection = new Set([hit.uid]);
			}
			S.inspectorTab = 'selection';
			renderInspector();
			const lockedSel = selected().some(i => i.locked);
			drag = { kind: lockedSel ? 'marquee' : 'move', sx, sy, wx: w.x, wy: w.y, moved: false };
			snapCache = lockedSel ? undefined : buildSnapCache();
			if (lockedSel)
				drag = undefined;
		}
		else {
			if (!e.shiftKey)
				S.ov.selection.clear();
			drag = { kind: 'marquee', sx, sy, wx: w.x, wy: w.y, moved: false, add: e.shiftKey };
			renderInspector();
		}
		redraw();
	});

	canvas.addEventListener('pointermove', (e) => {
		const r = canvas.getBoundingClientRect();
		const sx = e.clientX - r.left;
		const sy = e.clientY - r.top;
		const w = view.toWorld(sx, sy);
		S.ov.cursor = w;
		$('#status-cursor').textContent = `${w.x.toFixed(2)}, ${w.y.toFixed(2)} mm`;
		if (!drag) {
			const ht = S.geo && S.ov.tool !== 'vcut' ? hitTab(S.geo, w.x, w.y, 3 / view.cam.scale) : -1;
			const hoverTab = ht >= 0 ? ht : undefined;
			const hr = S.geo && hoverTab === undefined && (S.ov.tool === 'select' || S.ov.tool === 'railcut') ? hitRailCut(S.geo, w.x, w.y, 4 / view.cam.scale) : -1;
			const hoverRail = hr >= 0 ? hr : undefined;
			if (hoverRail !== S.ov.hoverRail) {
				S.ov.hoverRail = hoverRail;
				redraw();
			}
			if (hoverRail !== undefined) {
				canvas.style.cursor = S.geo!.railCutSegs[hoverRail].axis === 'v' ? 'col-resize' : 'row-resize';
				return;
			}
			const hov = S.ov.tool === 'select' && hoverTab === undefined ? hitInstance(w.x, w.y)?.uid : undefined;
			const hg = S.ov.tool === 'select' && hoverTab === undefined ? hitGuide(sx, sy) : undefined;
			if (hg !== S.ov.hoverGuide) {
				S.ov.hoverGuide = hg;
				redraw();
			}
			const gAxis = hg ? S.layout.guides.find(g => g.uid === hg)?.axis : undefined;
			canvas.style.cursor = hoverTab !== undefined
				? (S.ov.tool === 'tab' ? 'not-allowed' : 'grab')
				: gAxis
					? (gAxis === 'x' ? 'col-resize' : 'row-resize')
					: S.prefs.showRulers && (sx < RULER || sy < RULER)
						? (sy < RULER ? 'row-resize' : 'col-resize')
						: S.ov.tool === 'select' ? 'default' : 'crosshair';
			if (S.prefs.showRulers)
				redraw();
			if (hov !== S.ov.hoverUid || hoverTab !== S.ov.hoverTab || S.ov.tool !== 'select') {
				S.ov.hoverUid = hov;
				S.ov.hoverTab = hoverTab;
				redraw();
			}
			return;
		}
		if (Math.hypot(sx - drag.sx, sy - drag.sy) > 3)
			drag.moved = true;
		if (drag.kind === 'pan') {
			view.cam.ox += sx - drag.sx;
			view.cam.oy += sy - drag.sy;
			drag.sx = sx;
			drag.sy = sy;
		}
		else if (drag.kind === 'move' && drag.moved) {
			S.ov.drag = snapDrag(w.x - drag.wx, w.y - drag.wy, e.altKey);
		}
		else if (drag.kind === 'newGuide' && S.ov.newGuide) {
			S.ov.newGuide.pos = snapGuidePos(S.ov.newGuide.axis, S.ov.newGuide.axis === 'x' ? w.x : w.y, e.altKey);
		}
		else if (drag.kind === 'guide' && drag.guide) {
			const g = S.layout.guides.find(q => q.uid === drag!.guide);
			if (g)
				g.pos = snapGuidePos(g.axis, g.axis === 'x' ? w.x : w.y, e.altKey);
		}
		else if (drag.kind === 'tab' && drag.moved) {
			// keep the grab offset: the tab centre follows the pointer
			const c0 = tabSnap?.c0 ?? w;
			S.ov.tabGhost = snapTab({ x: c0.x + (w.x - drag.wx), y: c0.y + (w.y - drag.wy) }, e.altKey);
			canvas.style.cursor = 'grabbing';
		}
		else if (drag.kind === 'marquee' && drag.moved) {
			S.ov.marquee = { x0: drag.wx, y0: drag.wy, x1: w.x, y1: w.y };
		}
		else if (drag.kind === 'rail' && drag.moved && S.geo && drag.rail !== undefined) {
			const sg = S.geo.railCutSegs[drag.rail];
			if (sg) {
				const d = sg.axis === 'v' ? w.x - drag.wx : w.y - drag.wy;
				const pos = snapRailPos(sg.axis, toMm(sg.pos) + d, e.altKey);
				S.ov.railGhost = { axis: sg.axis, pos, from: toMm(sg.pos) };
			}
		}
		redraw();
	});

	const end = (e?: PointerEvent) => {
		if (!drag)
			return;
		const r = canvas.getBoundingClientRect();
		const inRuler = !!e && S.prefs.showRulers && (e.clientX - r.left < RULER || e.clientY - r.top < RULER);
		if (drag.kind === 'newGuide') {
			if (S.ov.newGuide && drag.moved && !inRuler) {
				S.layout.guides.push({ uid: uid(), axis: S.ov.newGuide.axis, pos: S.ov.newGuide.pos });
				commit();
			}
			S.ov.newGuide = undefined;
			drag = undefined;
			redraw();
			return;
		}
		if (drag.kind === 'guide') {
			if (inRuler)
				S.layout.guides = S.layout.guides.filter(g => g.uid !== drag!.guide);
			if (drag.moved || inRuler)
				commit();
			drag = undefined;
			redraw();
			return;
		}
		if (drag.kind === 'rail') {
			const k = drag.rail!;
			if (drag.moved && S.ov.railGhost && S.geo) {
				const g = S.ov.railGhost;
				const along = e
					? (() => {
							const w = view.toWorld(e.clientX - r.left, e.clientY - r.top);
							return g.axis === 'v' ? w.y - drag!.wy : w.x - drag!.wx;
						})()
					: 0;
				const sg = S.geo.railCutSegs[k];
				const id = moveRailCut(S.layout, S.geo, k, g.pos, along);
				if (id)
					S.selRail = { uid: id, axis: sg.axis, pos: sg.pos };
				S.ov.railGhost = undefined;
				commit();
			}
			else if (!drag.moved && S.ov.tool === 'railcut' && S.geo) {
				deleteRailCut(S.layout, S.geo, k);
				clearTabSel();
				commit();
				renderInspector();
			}
			S.ov.railGhost = undefined;
			drag = undefined;
			redraw();
			return;
		}
		if (drag.kind === 'tab' && drag.moved && S.ov.tabGhost && S.geo && S.ov.selTab !== undefined) {
			if (S.geo.tabs[S.ov.selTab]?.full) {
				edaApi.toast('V-cut bridges are set by the side mode', 'info');
			}
			else {
				const k = S.ov.selTab;
				const g = S.ov.tabGhost;
				tryTabEdit(() => moveTab(S.layout, boardsMap(), S.geo!, k, g.x, g.y), 'move the tab there');
			}
			S.ov.tabGhost = undefined;
		}
		else if (drag.kind === 'move' && S.ov.drag && drag.moved) {
			for (const i of selected()) {
				i.x = +(i.x + S.ov.drag.dx).toFixed(4);
				i.y = +(i.y + S.ov.drag.dy).toFixed(4);
			}
			S.ov.drag = undefined;
			S.ov.guides = [];
			commit();
		}
		else if (drag.kind === 'marquee' && S.ov.marquee) {
			const m = S.ov.marquee;
			const box = { minX: Math.min(m.x0, m.x1), maxX: Math.max(m.x0, m.x1), minY: Math.min(m.y0, m.y1), maxY: Math.max(m.y0, m.y1) };
			const bm = boardsMap();
			for (const i of S.layout.instances) {
				const b = bm.get(i.boardId);
				if (!b?.region.length)
					continue;
				const bb = instanceBBox(i, b);
				if (bb.minX >= box.minX && bb.maxX <= box.maxX && bb.minY >= box.minY && bb.maxY <= box.maxY)
					S.ov.selection.add(i.uid);
			}
			S.ov.marquee = undefined;
			if (S.ov.selection.size)
				S.inspectorTab = 'selection';
			renderInspector();
		}
		S.ov.drag = undefined;
		S.ov.guides = [];
		S.ov.gapMark = undefined;
		S.ov.snapPts = undefined;
		S.ov.dims = undefined;
		snapCache = undefined;
		tabSnap = undefined;
		drag = undefined;
		redraw();
	};
	canvas.addEventListener('pointerup', e => end(e));
	canvas.addEventListener('pointercancel', () => end());
	canvas.addEventListener('pointerleave', () => {
		S.ov.cursor = undefined;
		redraw();
	});
}

function applyPrefs(): void {
	S.ov.showRulers = S.prefs.showRulers;
	S.ov.showOrient = S.prefs.showOrient;
	void edaApi.saveStored('prefs', S.prefs);
	redraw();
}

function renderSnapMenu(): void {
	const m = $('#snap-menu');
	m.replaceChildren();
	const P = S.prefs as any;
	const b = (k: string, label: string) => fieldRow({ k, label, type: 'bool' }, () => !!P[k], (v) => {
		P[k] = v;
		applyPrefs();
	});
	m.append(h('h5', {}, 'Snap while dragging'), b('snapGap', 'Outline gap = board spacing'), b('snapEdges', 'Board edges & centres'), b('snapGuides', 'Guides'), b('snapGrid', 'Grid'), fieldRow({ k: 'gridStep', label: 'Grid step', type: 'select', options: [[0.1, '0.1 mm'], [0.25, '0.25 mm'], [0.5, '0.5 mm'], [1, '1 mm'], [2.5, '2.5 mm'], [5, '5 mm']] }, () => P.gridStep, (v) => {
		P.gridStep = v;
		applyPrefs();
	}), h('p', { class: 'hint' }, 'Hold Alt while dragging for no snapping.'), h('h5', {}, 'View'), b('showRulers', 'Rulers'), b('showOrient', 'Orientation marks (▲ = board up, ◤ = its top-left)'), h('h5', {}, `Guides (${S.layout.guides.length})`), h('div', { class: 'btn-row' }, h('button', { onclick: () => addCenterGuides() }, 'Add panel centre lines'), h('button', { class: 'danger', disabled: !S.layout.guides.length, onclick: () => {
		S.layout.guides = [];
		commit();
		renderSnapMenu();
	} }, 'Clear guides')));
}

function addCenterGuides(): void {
	const bb = panelBBoxMm();
	if (!bb)
		return;
	S.layout.guides.push({ uid: uid(), axis: 'x', pos: +((bb.minX + bb.maxX) / 2).toFixed(3) }, { uid: uid(), axis: 'y', pos: +((bb.minY + bb.maxY) / 2).toFixed(3) });
	commit();
	renderSnapMenu();
}

function setTool(t: Overlay['tool']): void {
	S.ov.tool = t;
	for (const b of document.querySelectorAll('[data-tool]')) b.classList.toggle('active', (b as HTMLElement).dataset.tool === t);
	$('#canvas').style.cursor = t === 'select' ? 'default' : 'crosshair';
	setStatus(t === 'tab' ? 'Tab tool: click next to a board edge to add a tab, click a tab to remove it.' : t === 'vcut' ? 'V-cut tool: click = horizontal, Shift+click = vertical; click an existing cut to remove it.' : t === 'railcut' ? (S.layout.config.frame.fill ? 'Rail cut tool (solid panel): click the scrap to cut across it up to the routing channels (Shift = other direction); drag a cut to move it, click it to remove it.' : 'Rail cut tool: click a rail to cut across it, drag a cut to move it, click a cut to remove it (type: Panel → Frame → Rail / frame cut type; a V-cut always spans the whole panel).') : '');
	redraw();
}

function setupKeys(): void {
	window.addEventListener('keydown', (e) => {
		const tag = (e.target as HTMLElement).tagName;
		if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA')
			return;
		const mod = e.ctrlKey || e.metaKey;
		if (e.key === ' ') {
			spaceDown = true;
			e.preventDefault();
			return;
		}
		if (mod && e.key.toLowerCase() === 'z') {
			e.preventDefault();
			if (e.shiftKey)
				redo();
			else undo();
			return;
		}
		if (mod && e.key.toLowerCase() === 'y') {
			e.preventDefault();
			redo();
			return;
		}
		if (mod && e.key.toLowerCase() === 'd') {
			e.preventDefault();
			duplicateSel();
			return;
		}
		if (mod && e.key.toLowerCase() === 'a') {
			e.preventDefault();
			S.ov.selection = new Set(S.layout.instances.map(i => i.uid));
			renderInspector();
			redraw();
			return;
		}
		switch (e.key) {
			case 'r':
			case 'R':
				rotateSel(e.shiftKey ? -90 : 90);
				break;
			case 'Delete':
			case 'Backspace':
				if (S.ov.selTab !== undefined)
					deleteSelectedTab();
				else if (S.selRail && S.geo)
					railEdit(k => deleteRailCut(S.layout, S.geo!, k));
				else deleteSel();
				break;
			case 'Escape':
				clearTabSel();
				setTool('select');
				S.ov.selection.clear();
				renderInspector();
				redraw();
				break;
			case 't':
			case 'T':
				setTool(S.ov.tool === 'tab' ? 'select' : 'tab');
				break;
			case 'v':
			case 'V':
				setTool(S.ov.tool === 'vcut' ? 'select' : 'vcut');
				break;
			case 'f':
			case 'F':
				view.fit(panelBBoxMm());
				redraw();
				break;
			case 'c':
			case 'C':
				if (!mod)
					setTool(S.ov.tool === 'railcut' ? 'select' : 'railcut');
				break;
			case 'g':
			case 'G':
				S.prefs.snapGrid = !S.prefs.snapGrid;
				applyPrefs();
				setStatus(`Grid snap ${S.prefs.snapGrid ? 'on' : 'off'}`);
				break;
			case 'l':
			case 'L':
				for (const i of selected()) i.locked = !i.locked;
				commit();
				break;
			case 'ArrowLeft':
			case 'ArrowRight':
			case 'ArrowUp':
			case 'ArrowDown': {
				if (S.selRail && S.ov.selRail?.length && S.geo) {
					e.preventDefault();
					const sg = S.geo.railCutSegs[S.ov.selRail[0]];
					const st = e.shiftKey ? 0.1 : 1;
					const d = sg.axis === 'v'
						? (e.key === 'ArrowLeft' ? -st : e.key === 'ArrowRight' ? st : 0)
						: (e.key === 'ArrowDown' ? -st : e.key === 'ArrowUp' ? st : 0);
					if (d)
						railEdit(k => moveRailCut(S.layout, S.geo!, k, toMm(sg.pos) + d));
					return;
				}
				if (S.ov.selTab !== undefined && S.geo?.tabs[S.ov.selTab] && !S.geo.tabs[S.ov.selTab].full) {
					e.preventDefault();
					const t = S.geo.tabs[S.ov.selTab];
					const st = e.shiftKey ? 0.1 : 1;
					const d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, st], ArrowDown: [0, -st] }[e.key]!;
					const k = S.ov.selTab;
					tryTabEdit(() => moveTab(S.layout, boardsMap(), S.geo!, k, toMm(t.center.x) + d[0], toMm(t.center.y) + d[1]), 'move the tab');
					return;
				}
				const sel = selected();
				if (!sel.length)
					return;
				e.preventDefault();
				const st = e.shiftKey ? 0.1 : 1;
				const d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, st], ArrowDown: [0, -st] }[e.key]!;
				for (const i of sel) {
					i.x = +(i.x + d[0]).toFixed(4);
					i.y = +(i.y + d[1]).toFixed(4);
				}
				commit();
				break;
			}
		}
	});
	window.addEventListener('keyup', (e) => {
		if (e.key === ' ')
			spaceDown = false;
	});
}

// ---------------------------------------------------------------------------
// dialogs
// ---------------------------------------------------------------------------
function modal(title: string, content: HTMLElement, buttons: Array<{ label: string; primary?: boolean; danger?: boolean; onclick?: () => void | boolean | Promise<void | boolean> }>): void {
	// eslint-disable-next-line ts/no-use-before-define -- called only after `back` exists
	const close = () => back.remove();
	const back = h('div', { class: 'modal-back', onclick: (e: Event) => {
		if (e.target === back)
			close();
	} }, h('div', { class: 'modal' }, h('h3', {}, title), content, h('div', { class: 'btn-row right' }, ...buttons.map(b => h('button', { class: b.primary ? 'primary' : b.danger ? 'danger' : '', onclick: async () => {
		const r = await b.onclick?.();
		if (r !== false)
			close();
	} }, b.label)))));
	document.body.append(back);
	(back.querySelector('input,select,button') as HTMLElement | null)?.focus();
}

function gridDialog(): void {
	const loaded = [...S.slots.entries()].filter(([, s]) => s.info.name !== S.layout.config.name);
	if (!loaded.length) {
		edaApi.toast('No boards available', 'warn');
		return;
	}
	const firstSel = selected()[0]?.boardId;
	const st = { board: firstSel ?? loaded[0][0], rows: 2, cols: 2, rot: 0, alternate: 'none', gapX: S.layout.config.spacing, gapY: S.layout.config.spacing };
	const bind = <K extends keyof typeof st>(k: K): [() => any, (v: any) => void] => [() => st[k], (v) => {
		st[k] = v;
	}];
	const form = h('div', { class: 'form' }, fieldRow({ k: 'board', label: 'Board', type: 'select', options: loaded.map(([id, s]) => [id, s.info.name]) }, ...bind('board')), fieldRow({ k: 'rows', label: 'Rows', type: 'num', step: 1, min: 1 }, ...bind('rows')), fieldRow({ k: 'cols', label: 'Columns', type: 'num', step: 1, min: 1 }, ...bind('cols')), fieldRow({ k: 'gapX', label: 'Gap X', type: 'num', step: 0.1, min: 0, unit: 'mm' }, ...bind('gapX')), fieldRow({ k: 'gapY', label: 'Gap Y', type: 'num', step: 0.1, min: 0, unit: 'mm' }, ...bind('gapY')), fieldRow({ k: 'rot', label: 'Rotation', type: 'select', options: [[0, '0°'], [90, '90°'], [180, '180°'], [270, '270°']] }, ...bind('rot')), fieldRow({ k: 'alternate', label: 'Flip 180°', type: 'select', options: [['none', 'No'], ['rows', 'Every other row'], ['cols', 'Every other column']] }, ...bind('alternate')), h('p', { class: 'hint' }, 'Gap 0 + "V-cut" sides gives a classic V-scored array.'));
	modal('Grid / array', form, [
		{ label: 'Cancel' },
		{ label: 'Add array', primary: true, onclick: async () => {
			const b = await ensureLoaded(st.board);
			if (!b?.region.length)
				return false;
			const out = gridArray(S.layout, boardsMap(), st.board, Math.max(1, Math.round(st.rows)), Math.max(1, Math.round(st.cols)), { gapX: st.gapX, gapY: st.gapY, rot: st.rot, alternate: st.alternate as any });
			S.ov.selection = new Set(out.map(o => o.uid));
			commit();
			refit();
		} },
	]);
}

function packDialog(): void {
	if (!S.layout.instances.length)
		return;
	const st = { rotate: true };
	const rotateRow = fieldRow({ k: 'rotate', label: 'Allow 90° rotation', type: 'bool' }, () => st.rotate, (v) => {
		st.rotate = v;
	});
	modal('Auto-pack', h('div', { class: 'form' }, rotateRow, h('p', { class: 'hint' }, 'Packs bounding boxes with the board spacing. Locked boards (L) stay where they are.')), [
		{ label: 'Cancel' },
		{ label: 'Pack', primary: true, onclick: () => {
			autoPack(S.layout, boardsMap(), st.rotate);
			commit();
			refit();
		} },
	]);
}

async function buildPanel(): Promise<void> {
	if (!S.layout.instances.length) {
		edaApi.toast('Add some boards first', 'warn');
		return;
	}
	recompute();
	const geo = S.geo;
	if (!geo)
		return;
	checkCopperClearance(geo, S.layout);
	S.copperChecked = true;
	const errors = geo.issues.filter(i => i.level === 'error');
	const go = async () => {
		const name = S.layout.config.name.trim() || 'Panel';
		const pcbs = edaApi.hasEda() ? await edaApi.listPcbs() : [];
		const sameName = pcbs.filter(p => p.name === name);
		// never overwrite a board that is part of this panel
		const usedBoards = new Set(S.layout.instances.map(i => i.boardId));
		const clash = sameName.find(p => usedBoards.has(p.uuid));
		if (clash) {
			modal('Name belongs to a board', h('div', {}, h('p', {}, `"${name}" is one of the boards in this panel. Building would replace that board with the panel.`), h('p', { class: 'hint' }, 'Choose another PCB name in the Panel tab.')), [
				{ label: 'OK', primary: true, onclick: () => {
					S.inspectorTab = 'panel';
					renderInspector();
				} },
			]);
			return;
		}
		const built = panelPcbUuid();
		const known = built ? pcbs.find(p => p.uuid === built) : undefined;
		// the PCB this panel was built into before (kept even if renamed), else one with the same name
		const target = known && known.name === name ? known : sameName[0];
		const run = async () => {
			showBusy(`Building "${name}"…`);
			try {
				let stats: any;
				const uuid = await edaApi.writePanelPcb(name, (docUuid) => {
					const res = buildPanelSource(geo, S.layout, { docUuid });
					stats = res.stats;
					return res.source;
				}, target?.uuid);
				void edaApi.saveStored(`panelPcb:${S.project}`, uuid);
				edaApi.toast(`Panel "${name}" built: ${stats.components} components${stats.unknownTypes.length ? `, check: ${stats.unknownTypes.join(', ')}` : ''}`, 'success');
				const pr = edaApi.buildInfo.lastPourRebuild;
				const pours = stats.pours ?? 0;
				const pourMsg = !pours
					? ''
					: pr && 'filled' in pr
						? ` Copper pours rebuilt (${pr.filled} of ${pours} filled).`
						: ` Copper pours could not be rebuilt automatically (${pr && 'error' in pr ? pr.error : 'unknown'}): use Rebuild All Copper Pours in the PCB editor.`;
				if (pours && pr && 'filled' in pr && pr.filled < pours)
					edaApi.toast(`${pours - pr.filled} copper pour(s) came out empty after the rebuild: check their net is connected on the panel`, 'warn');
				else if (pours && pr && 'error' in pr)
					edaApi.toast(`Copper pours: ${pr.error}. Use Rebuild All Copper Pours in the PCB editor.`, 'warn');
				if (edaApi.buildInfo.saveError)
					edaApi.toast(`The panel was written but could not be saved: ${edaApi.buildInfo.saveError}. Save it in the PCB editor.`, 'warn');
				setStatus(`Built "${name}".${pourMsg} Run DRC in the PCB editor before ordering.`);
				await refreshPcbList();
			}
			catch (e: any) {
				edaApi.toast(`Build failed: ${e?.message ?? e}`, 'error');
				setStatus(`Build failed: ${e?.message ?? e}`);
				hideBusy();
				modal('Build failed', h('div', {}, h('p', {}, String(e?.message ?? e)), h('p', { class: 'hint' }, 'You can download the generated panel source (.epcb2) to inspect it or report the problem.')), [
					{ label: 'Close' },
					{ label: 'Download .epcb2', primary: true, onclick: async () => {
						const res = buildPanelSource(geo, S.layout, {});
						await edaApi.saveFile(new Blob([res.source], { type: 'text/plain' }), `${name}.epcb2`);
					} },
				]);
			}
			finally {
				hideBusy();
			}
		};
		if (target && target.uuid === built) {
			modal('Rebuild panel?', h('p', {}, `Rebuild replaces the contents of "${name}", the PCB this panel was built into before.`), [
				{ label: 'Cancel' },
				{ label: 'Rebuild', primary: true, onclick: () => { void run(); } },
			]);
		}
		else if (target) {
			// same name, but not a PCB this panel built: could be anything the user made
			modal('Overwrite an existing PCB?', h('div', {}, h('p', {}, `A PCB called "${name}" already exists, and it was not built by this panel. Building replaces everything in it.`), h('p', { class: 'hint' }, 'Cancel and choose another PCB name in the Panel tab if that PCB holds anything you need.')), [
				{ label: 'Cancel', primary: true },
				{ label: 'Overwrite', danger: true, onclick: () => { void run(); } },
			]);
		}
		else {
			await run();
		}
	};
	if (errors.length) {
		S.inspectorTab = 'issues';
		renderInspector();
		modal(`${errors.length} error(s)`, h('div', {}, ...errors.slice(0, 6).map(e => h('p', { class: 'issue error' }, e.msg)), errors.length > 6 ? h('p', {}, `…and ${errors.length - 6} more`) : undefined), [
			{ label: 'Fix first' },
			{ label: 'Build anyway', danger: true, onclick: () => { void go(); } },
		]);
	}
	else {
		await go();
	}
}

function showBusy(msg: string): void {
	hideBusy();
	document.body.append(h('div', { id: 'busy', class: 'modal-back' }, h('div', { class: 'modal busy' }, h('div', { class: 'spinner' }), msg)));
}
function hideBusy(): void {
	document.getElementById('busy')?.remove();
}

async function exportLayout(): Promise<void> {
	const data = { ...S.layout, boardNames: Object.fromEntries([...S.slots].map(([k, v]) => [k, v.info.name])) };
	await edaApi.saveFile(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `${S.layout.config.name || 'panel'}.panel.json`);
}

function importLayout(): void {
	const inp = h('input', { type: 'file', accept: '.json,application/json' }) as HTMLInputElement;
	inp.onchange = async () => {
		const f = inp.files?.[0];
		if (!f)
			return;
		try {
			const raw = JSON.parse(await f.text());
			const lay = normalizeLayout(raw);
			// remap boards by name when uuids differ (layout from another project)
			const names: Record<string, string> = raw.boardNames ?? {};
			for (const inst of lay.instances) {
				if (!S.slots.has(inst.boardId) && names[inst.boardId]) {
					const m = [...S.slots.entries()].find(([, s]) => s.info.name === names[inst.boardId]);
					if (m)
						inst.boardId = m[0];
				}
			}
			// boards the layout uses that this project doesn't have: keep them visible by name
			const missing = new Map<string, string>();
			for (const inst of lay.instances) {
				if (!S.slots.has(inst.boardId))
					missing.set(inst.boardId, names[inst.boardId] ?? `unknown board ${inst.boardId.slice(0, 8)}…`);
			}
			for (const [id, name] of missing)
				S.slots.set(id, { info: { uuid: id, name }, error: 'PCB not found in project', missing: true });
			S.layout = lay;
			S.ov.selection.clear();
			commit();
			await loadAllUsed();
			refit();
			if (missing.size) {
				const list = [...missing.values()].map(n => `"${n}"`).join(', ');
				edaApi.toast(`Imported, but ${missing.size === 1 ? 'this board is' : 'these boards are'} not in the project: ${list}. ${missing.size === 1 ? 'Its' : 'Their'} copies are left out; see the Issues tab.`, 'warn');
			}
		}
		catch (e: any) {
			edaApi.toast(`Import failed: ${e?.message ?? e}`, 'error');
		}
	};
	inp.click();
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
export async function boot(): Promise<void> {
	const canvas = $<HTMLCanvasElement>('#canvas');
	view = new PanelView(canvas);
	// don't lose the last edit when the panelizer window is closed right after it
	window.addEventListener('pagehide', flushSave);
	window.addEventListener('beforeunload', flushSave);
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'hidden')
			flushSave();
	});
	const ro = new ResizeObserver(() => {
		view.resize();
		redraw();
	});
	ro.observe(canvas);
	view.resize();
	setupCanvas(canvas);
	setupKeys();

	const on = (id: string, fn: () => void) => $(id).addEventListener('click', fn);
	on('#btn-grid', gridDialog);
	on('#btn-pack', packDialog);
	on('#btn-vcuts', () => {
		const n = suggestVcuts(S.layout, boardsMap());
		edaApi.toast(n ? `Set ${n} side(s) to V-cut` : 'No straight sides where a full-length V-cut fits', n ? 'success' : 'info');
		if (n)
			commit();
	});
	on('#btn-undo', undo);
	on('#btn-redo', redo);
	on('#btn-fit', () => {
		view.fit(panelBBoxMm());
		redraw();
	});
	on('#btn-check', validateCopper);
	on('#btn-snap', () => {
		const m = $('#snap-menu');
		if (m.hidden)
			renderSnapMenu();
		m.hidden = !m.hidden;
		if (!m.hidden) {
			// keep the menu on screen however the toolbar wraps
			const r = $('#btn-snap').getBoundingClientRect();
			const w = m.offsetWidth || 270;
			m.style.left = `${Math.max(6, Math.min(r.left, window.innerWidth - w - 6))}px`;
			m.style.top = `${r.bottom + 4}px`;
			m.style.maxHeight = `${window.innerHeight - r.bottom - 14}px`;
		}
	});
	document.addEventListener('pointerdown', (e) => {
		const m = $('#snap-menu');
		if (!m.hidden && !(e.target as HTMLElement).closest('.drop'))
			m.hidden = true;
	});
	on('#btn-export', () => void exportLayout());
	on('#btn-import', importLayout);
	on('#btn-reload', () => void loadAllUsed(true));
	on('#btn-refresh', () => void refreshPcbList());
	on('#btn-build', () => void buildPanel());
	on('#btn-clear', () => {
		modal('Clear panel?', h('p', {}, 'Removes all boards, manual tabs and V-cuts from the layout (settings are kept).'), [
			{ label: 'Cancel' },
			{ label: 'Clear', danger: true, onclick: () => {
				S.layout.instances = [];
				S.layout.manualTabs = [];
				S.layout.vcuts = [];
				S.layout.railCuts = [];
				S.ov.selection.clear();
				commit();
			} },
		]);
	});
	for (const b of document.querySelectorAll('[data-tool]')) b.addEventListener('click', () => setTool((b as HTMLElement).dataset.tool as Overlay['tool']));
	for (const t of ['panel', 'selection', 'issues'] as const) {
		$(`#tab-${t}`).addEventListener('click', () => {
			S.inspectorTab = t;
			renderInspector();
		});
	}

	const storedPrefs = edaApi.loadStored('prefs');
	if (storedPrefs && typeof storedPrefs === 'object')
		Object.assign(S.prefs, storedPrefs);
	applyPrefs();
	if (edaApi.hasEda()) {
		S.project = await edaApi.projectKey();
		const stored = edaApi.loadStored(`layout:${S.project}`);
		if (stored?.layout)
			S.layout = normalizeLayout(stored.layout);
		await refreshPcbList();
		// keep names of boards referenced by the saved layout even if renamed/deleted
		for (const [id, name] of Object.entries((stored?.names ?? {}) as Record<string, string>)) {
			if (!S.slots.has(id) && S.layout.instances.some(i => i.boardId === id))
				S.slots.set(id, { info: { uuid: id, name }, error: 'PCB not found in project', missing: true });
		}
		lastSnap = snapshot();
		renderInspector();
		await loadAllUsed();
	}
	else {
		lastSnap = snapshot();
		renderInspector();
		renderLibrary();
		setStatus('Preview mode: EasyEDA API not available.');
	}
	refit();
	recompute();
}

// test hook for preview pages
export function _injectBoards(list: Array<{ id: string; name: string; source: string }>, layout?: unknown): void {
	for (const b of list) S.slots.set(b.id, { info: { uuid: b.id, name: b.name }, board: loadBoard(b.id, b.name, b.source) });
	if (layout)
		S.layout = normalizeLayout(layout);
	lastSnap = snapshot();
	renderLibrary();
	renderInspector();
	refit();
	recompute();
}

// test hook: tab centres in canvas-page coordinates
export function _debugTabs(): Array<{ k: number; board: number; nx: number; ny: number; sx: number; sy: number; manual: boolean }> {
	const r = $('#canvas').getBoundingClientRect();
	return (S.geo?.tabs ?? []).map((t, k) => {
		// a point inside the tab, just outside the board edge
		const [sx, sy] = view.toScreen(toMm(t.center.x + t.n.x * mm(0.8)), toMm(t.center.y + t.n.y * mm(0.8)));
		return { k, board: t.board, nx: t.n.x, ny: t.n.y, sx: sx + r.left, sy: sy + r.top, manual: !!t.manualUid };
	});
}

// test hook: instance centres in page coordinates
export function _debugInstances(): Array<{ uid: string; piece?: number; boardId: string; sx: number; sy: number; rot: number }> {
	const r = $('#canvas').getBoundingClientRect();
	const bm = boardsMap();
	return S.layout.instances.map((i) => {
		// a point that is on the board material (centre may be a hole)
		let px = i.x;
		let py = i.y;
		const b = bm.get(i.boardId);
		if (b) {
			const reg = transformMP(instRegion(b, i), instXform(i, b));
			const p = materialPoint(reg, mpBBox(reg));
			if (p) {
				px = toMm(p.x);
				py = toMm(p.y);
			}
		}
		const [sx, sy] = view.toScreen(px, py);
		return { uid: i.uid, piece: i.piece, boardId: i.boardId, sx: sx + r.left, sy: sy + r.top, rot: i.rot };
	});
}

/** Test hook: rail cut segments with screen midpoints. */
export function _debugRailCuts(): Array<{ k: number; uid?: string; auto?: boolean; axis: string; pos: number; sx: number; sy: number }> {
	const r = $('#canvas').getBoundingClientRect();
	return (S.geo?.railCutSegs ?? []).map((s, k) => {
		const [sx, sy] = view.toScreen(toMm((s.a.x + s.b.x) / 2), toMm((s.a.y + s.b.y) / 2));
		return { k, uid: s.uid, auto: s.auto, axis: s.axis, pos: +toMm(s.pos).toFixed(3), sx: sx + r.left, sy: sy + r.top };
	});
}

/** A point on the board material near the bbox centre (the centre itself may be a hole). */
function materialPoint(reg: MultiPolygon, bb: BBox): { x: number; y: number } | undefined {
	for (let fy = 0.5; fy < 1; fy += 0.07) {
		for (let fx = 0.5; fx < 1; fx += 0.05) {
			for (const [ax, ay] of [[fx, fy], [1 - fx, fy], [fx, 1 - fy], [1 - fx, 1 - fy]]) {
				const x = bb.minX + (bb.maxX - bb.minX) * ax;
				const y = bb.minY + (bb.maxY - bb.minY) * ay;
				if (pointInMP(x, y, reg))
					return { x, y };
			}
		}
	}
	return undefined;
}
