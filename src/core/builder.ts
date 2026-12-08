/**
 * Builds the merged panel PCB source from the panel geometry.
 *
 * Output = deduplicated library docs (SYMBOL / DEVICE / FOOTPRINT …) of all
 * boards, followed by one PCB doc that contains every board instance
 * (transformed, with remapped ids and optionally renamed nets / designators)
 * plus the panel features (outline, mousebites, tooling holes, fiducials,
 * label, V-cut marks).
 */
import type { PanelLayout } from './config';
import type { MultiPolygon, Pt, Ring } from './geom';
import type { PanelGeometry, PlacedBoard } from './panel';
import type { Doc, Rec } from './source';
import { assignPieces, LAYER_MULTI, LAYER_OUTLINE, LAYER_TOP_SILK } from './board';
import { flattenFlatPath, isMultiPath, mm, normAngle, round4, transformAnyPath, Xform } from './geom';
import { clip, offsetTree } from './offset';
import { currentRecs, hashId, liveRecs, serializeRecs } from './source';

/** PCB-doc records that describe the board/document rather than primitives. */
const DOC_LEVEL = new Set([
	'DOCHEAD',
	'META',
	'CANVAS',
	'LAYER',
	'LAYER_PHYS',
	'ACTIVE_LAYER',
	'RULE_TEMPLATE',
	'RULE',
	'SILK_OPTS',
	'D3_ATTRIBUTE',
	'PREFERENCE',
	'PANELIZE',
	'PRIMITIVE',
	'DELETE_DOC',
]);

/** POURED fill coordinates are in 10 mil units. */
export const POURED_SCALE = 10;

const KNOWN = new Set(['LINE', 'ARC', 'VIA', 'PAD', 'COMPONENT', 'ATTR', 'STRING', 'POLY', 'FILL', 'POUR', 'POURED', 'REGION', 'PAD_NET', 'NET', 'RULE_SELECTOR', 'GROUP', 'TEARDROP', 'DIMENSION', 'IMAGE', 'OBJ']);

export interface BuildOptions {
	/** UUID of the target PCB document (from createPcb); random if omitted. */
	docUuid?: string;
	now?: number;
	/** Include library docs (SYMBOL/DEVICE/FOOTPRINT) in the output. */
	includeLibraries?: boolean;
}

export interface BuildResult {
	source: string;
	stats: { records: number; components: number; pours: number; libraryDocs: number; unknownTypes: Array<string> };
}

interface Ctx {
	T: Xform;
	idMap: Map<string, string>;
	net: (n: string) => string;
	des: (d: string) => string;
	unknown: Set<string>;
}

function mapId(v: unknown, ctx: Ctx): unknown {
	if (typeof v === 'string')
		return ctx.idMap.get(v) ?? v;
	if (Array.isArray(v))
		return v.map(x => mapId(x, ctx));
	return v;
}

function xy(o: any, kx: string, ky: string, T: Xform): void {
	if (typeof o[kx] === 'number' && typeof o[ky] === 'number')
		[o[kx], o[ky]] = T.apply(o[kx], o[ky]);
}

function rot(o: any, k: string, T: Xform): void {
	if (typeof o[k] === 'number')
		o[k] = T.angle(o[k]);
}

function renameNetFields(o: any, ctx: Ctx): void {
	if (typeof o.netName === 'string')
		o.netName = ctx.net(o.netName);
	if (typeof o.preNet === 'string')
		o.preNet = ctx.net(o.preNet);
	if (typeof o.padNet === 'string')
		o.padNet = ctx.net(o.padNet);
	if (Array.isArray(o.networkList))
		o.networkList = o.networkList.map((n: unknown) => (typeof n === 'string' ? ctx.net(n) : n));
}

/** Rewrite one PCB primitive record for a board instance. Returns undefined to drop it. */
export function transformRecord(r: Rec, ctx: Ctx): Rec | undefined {
	const type = r.h.type;
	const T = ctx.T;
	const h = { ...r.h };
	const o = structuredClone(r.b);
	if (o && typeof o === 'object' && o.layerId === LAYER_OUTLINE)
		return undefined; // replaced by the panel outline

	// ids
	if (type === 'NET') {
		h.id = Array.isArray(r.h.id) || typeof r.h.id === 'string' ? reNetId(r.h.id, ctx) : r.h.id;
	}
	else if (type === 'RULE_SELECTOR') {
		h.id = reNetId(r.h.id, ctx);
	}
	else if (typeof r.h.id === 'string' && r.h.id.startsWith('[')) {
		try {
			const arr = JSON.parse(r.h.id);
			// ["PAD_NET", componentId, padNumber, footprintPadId] / ["POURED", pourId]:
			// only the 2nd element refers to a PCB primitive.
			if (Array.isArray(arr) && arr.length > 1)
				arr[1] = mapId(arr[1], ctx);
			h.id = JSON.stringify(arr);
		}
		catch {
			h.id = mapId(r.h.id, ctx);
		}
	}
	else {
		h.id = mapId(r.h.id, ctx);
	}

	if (o && typeof o === 'object') {
		if (typeof o.groupId === 'string' && o.groupId)
			o.groupId = mapId(o.groupId, ctx);
		if (typeof o.parentId === 'string' && o.parentId)
			o.parentId = mapId(o.parentId, ctx);
		renameNetFields(o, ctx);
	}

	switch (type) {
		case 'LINE':
			xy(o, 'startX', 'startY', T);
			xy(o, 'endX', 'endY', T);
			break;
		case 'ARC':
			xy(o, 'startX', 'startY', T);
			xy(o, 'endX', 'endY', T);
			// `angle` is the sweep: rotation invariant
			break;
		case 'VIA':
			xy(o, 'centerX', 'centerY', T);
			break;
		case 'PAD':
			xy(o, 'centerX', 'centerY', T);
			rot(o, 'padAngle', T);
			break;
		case 'COMPONENT':
			xy(o, 'x', 'y', T);
			rot(o, 'angle', T);
			if (o.pinSwapInfo && typeof o.pinSwapInfo === 'object') {
				const old = typeof r.h.id === 'string' ? r.h.id : '';
				const neu = typeof h.id === 'string' ? h.id : '';
				const psi: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(o.pinSwapInfo)) psi[old && k.startsWith(old) ? neu + k.slice(old.length) : k] = v;
				o.pinSwapInfo = psi;
			}
			break;
		case 'ATTR':
			xy(o, 'x', 'y', T);
			rot(o, 'angle', T);
			if (o.key === 'Designator' && typeof o.value === 'string')
				o.value = ctx.des(o.value);
			break;
		case 'STRING':
			xy(o, 'x', 'y', T);
			rot(o, 'angle', T);
			break;
		case 'POLY':
		case 'FILL':
		case 'POUR':
		case 'REGION':
			o.path = transformAnyPath(o.path, T);
			break;
		case 'POURED':
			// Poured copper fill geometry is stored in units of 10 mil (EasyEDA Pro
			// .epcb2: the fill of a pour spanning 0..4765 mil reads 0..476.5),
			// so the placement transform is applied at 1/10 scale.
			if (Array.isArray(o.pourFill)) {
				const T10 = new Xform(T.rot, { x: T.pivot.x / POURED_SCALE, y: T.pivot.y / POURED_SCALE }, { x: T.to.x / POURED_SCALE, y: T.to.y / POURED_SCALE });
				for (const f of o.pourFill) {
					if (f && Array.isArray(f.path))
						f.path = transformAnyPath(f.path, T10);
				}
			}
			break;
		case 'GROUP':
			if (typeof o.groupName === 'string')
				o.groupName = `${o.groupName}`;
			break;
		case 'PAD_NET':
		case 'NET':
		case 'RULE_SELECTOR':
			break;
		default:
			// Unknown / rare types (DIMENSION, IMAGE, OBJ, TEARDROP...): move the
			// common coordinate fields and hope for the best; report it.
			if (!KNOWN.has(type) || type === 'DIMENSION' || type === 'IMAGE' || type === 'OBJ' || type === 'TEARDROP') {
				if (o && typeof o === 'object') {
					for (const [kx, ky] of [['x', 'y'], ['startX', 'startY'], ['endX', 'endY'], ['centerX', 'centerY'], ['referX', 'referY']]) xy(o, kx, ky, T);
					rot(o, 'rotation', T);
					if (Array.isArray(o.path))
						o.path = transformAnyPath(o.path, T);
					if (Array.isArray(o.coordinateSet)) {
						const cs = o.coordinateSet as Array<number>;
						for (let k = 0; k + 1 < cs.length; k += 2) [cs[k], cs[k + 1]] = T.apply(cs[k], cs[k + 1]);
					}
				}
				ctx.unknown.add(type);
			}
	}
	return { h, b: o };
}

function reNetId(id: unknown, ctx: Ctx): unknown {
	// ["NET", name]  or  ["RULE_SELECTOR", ["NET", name]]  — possibly JSON-encoded strings
	const walk = (v: any): any => {
		if (Array.isArray(v)) {
			if (v[0] === 'NET' && typeof v[1] === 'string')
				return ['NET', ctx.net(v[1]), ...v.slice(2)];
			return v.map(walk);
		}
		return v;
	};
	if (typeof id === 'string' && id.startsWith('[')) {
		try {
			return JSON.stringify(walk(JSON.parse(id)));
		}
		catch {
			return id;
		}
	}
	return walk(id);
}

/**
 * New ids for one board instance. Component-owned ids (ATTR ids, pinSwapInfo keys)
 * are "<componentId><suffix>", so they keep that shape with the new component id.
 */
export function buildIdMap(pcbRecs: Array<Rec>, salt: string): Map<string, string> {
	const idMap = new Map<string, string>();
	const comps: Array<string> = [];
	for (const r of pcbRecs) {
		if (r.h.type === 'COMPONENT' && typeof r.h.id === 'string') {
			idMap.set(r.h.id, hashId(`${salt}:${r.h.id}`));
			comps.push(r.h.id);
		}
	}
	for (const r of pcbRecs) {
		if (DOC_LEVEL.has(r.h.type) || typeof r.h.id !== 'string' || r.h.id.startsWith('[') || idMap.has(r.h.id))
			continue;
		const id = r.h.id;
		const owner = id.length > 16 ? comps.find(c => id.startsWith(c)) : undefined;
		idMap.set(id, owner ? idMap.get(owner)! + id.slice(owner.length) : hashId(`${salt}:${id}`));
	}
	return idMap;
}

function rec(type: string, id: string | undefined, b: any): Rec {
	const h: any = { type, ticket: 0 };
	if (id !== undefined)
		h.id = id;
	return { h, b };
}

/** Clip a (transformed) POUR record to `area`; one record per resulting piece. */
function clipPour(t: Rec, area: MultiPolygon): Array<Rec> {
	const flats = isMultiPath(t.b.path) ? t.b.path : Array.isArray(t.b.path) ? [t.b.path] : [];
	const rings: Array<Ring> = [];
	for (const f of flats) {
		for (const pc of flattenFlatPath(f)) {
			if (pc.pts.length >= 3)
				rings.push(pc.pts.map(q => [q.x, q.y] as [number, number]));
		}
	}
	if (!rings.length || !area.length || rings.length > 1)
		return [t]; // pours with their own holes: keep as drawn
	let mp: MultiPolygon = clip('intersection', [[rings[0]]], area);
	mp = mp.filter(poly => Math.abs(ringArea(poly[0])) > 100); // drop slivers < ~0.06 mm²
	return mp.map((poly, k) => ({
		h: { ...t.h, id: k === 0 ? t.h.id : hashId(`${String(t.h.id)}:part${k}`) },
		// outer ring only: board cutouts are real outline cutouts in the panel, EasyEDA keeps copper off them
		b: { ...t.b, name: k === 0 ? t.b.name : `${t.b.name ?? 'POUR'}_${k + 1}`, path: [ringToPath(poly[0])] },
	}));
}

function ringArea(r: Ring): number {
	let a = 0;
	for (let i = 0; i < r.length; i++) {
		const [x1, y1] = r[i];
		const [x2, y2] = r[(i + 1) % r.length];
		a += x1 * y2 - x2 * y1;
	}
	return a / 2;
}

function ringToPath(r: Ring): Array<number | string> {
	const pts = r.slice();
	const path: Array<number | string> = [round4(pts[0][0]), round4(pts[0][1]), 'L'];
	for (let k = 1; k < pts.length; k++) path.push(round4(pts[k][0]), round4(pts[k][1]));
	// ensure closed
	const f = pts[0];
	const l = pts[pts.length - 1];
	if (f[0] !== l[0] || f[1] !== l[1])
		path.push(round4(f[0]), round4(f[1]));
	return path;
}

export function buildPanelSource(geo: PanelGeometry, layout: PanelLayout, opt: BuildOptions = {}): BuildResult {
	const cfg = layout.config;
	const now = opt.now ?? Date.now();
	const placed = geo.placed.filter(p => p.region.length);
	if (!placed.length)
		throw new Error('Nothing to build: no boards with a valid outline');
	const base = placed[0].board.pcb;
	const unknown = new Set<string>();

	// --- library docs (dedupe by uuid) ---------------------------------------
	const libOut: Array<Rec> = [];
	const seenLib = new Set<string>();
	let libraryDocs = 0;
	if (opt.includeLibraries !== false) {
		for (const p of placed) {
			for (const d of p.board.docs) {
				if (d.docType === 'PCB')
					continue;
				const key = `${d.docType}:${d.uuid}`;
				if (seenLib.has(key))
					continue;
				seenLib.add(key);
				libraryDocs++;
				libOut.push(...currentRecs(d.recs));
			}
		}
	}

	// --- PCB doc header --------------------------------------------------------
	const pcbOut: Array<Rec> = [];
	const headB = { ...(base.head.b ?? {}), docType: 'PCB', uuid: opt.docUuid ?? hashId(`panel:${cfg.name}:${now}`), updateTime: now, version: String(now), user: {} };
	pcbOut.push({ h: { type: 'DOCHEAD', ticket: 0 }, b: headB });
	pcbOut.push(rec('META', 'META', { title: cfg.name, parent: '', source: '', board: '', zIndex: null }));

	// document-level records from the base board, merged with the others
	const layerUse = new Map<number, boolean>();
	for (const p of placed) {
		for (const r of liveRecs(p.board.pcb)) {
			if (r.h.type === 'LAYER' && r.b.use)
				layerUse.set(r.b.layerId, true);
		}
	}
	const docLevelSeen = new Set<string>();
	for (const p of placed) {
		for (const r of liveRecs(p.board.pcb)) {
			if (!DOC_LEVEL.has(r.h.type) || r.h.type === 'META' || r.h.type === 'DELETE_DOC')
				continue;
			const key = `${r.h.type}|${JSON.stringify(r.h.id ?? '')}`;
			if (docLevelSeen.has(key))
				continue;
			docLevelSeen.add(key);
			const b = structuredClone(r.b);
			if (r.h.type === 'LAYER' && layerUse.get(b.layerId))
				b.use = true;
			if (r.h.type === 'PANELIZE')
				b.on = false;
			if (r.h.type === 'CANVAS') {
				b.originX = round4(geo.outer.minX);
				b.originY = round4(geo.outer.minY);
			}
			pcbOut.push({ h: { ...r.h }, b });
		}
	}

	// --- board instances -------------------------------------------------------
	const usedDes = new Set<string>();
	let components = 0;
	let pours = 0;
	const groupSeen = new Set<string>();
	for (const p of placed) {
		let pcbRecs = liveRecs(p.board.pcb);
		if (p.inst.piece !== undefined) {
			// split board: only what sits on this piece (nets / rules / groups are shared)
			const asg = assignPieces(p.board);
			pcbRecs = pcbRecs.filter(r => !asg.of.has(r) || asg.of.get(r) === p.inst.piece);
		}
		const idMap = buildIdMap(pcbRecs, p.inst.uid);
		const myDes = new Set<string>();
		const ctx: Ctx = {
			T: p.T,
			idMap,
			unknown,
			net: n => (!n || cfg.rename.nets === 'keep' ? n : `${n}_${p.tag}`),
			des: (d) => {
				let out = d;
				if (cfg.rename.designators === 'all-suffix')
					out = `${d}_${p.tag}`;
				else if (cfg.rename.designators === 'dup-suffix' && usedDes.has(d))
					out = `${d}_${p.tag}`;
				myDes.add(out);
				return out;
			},
		};
		// copper pours are clipped to this board's own outline (pulled back by the tab
		// copper clearance): the panel outline has no edge where tabs join, so EasyEDA
		// would otherwise pour copper into the tabs / mousebites / rails
		const pourArea = offsetTree(p.region, -mm(Math.max(cfg.tabCopperClearance ?? 0.3, 0.1)));
		for (const r of pcbRecs) {
			if (DOC_LEVEL.has(r.h.type))
				continue;
			// pour fills are a cache EasyEDA recomputes; the build rebuilds them
			if (r.h.type === 'POURED')
				continue;
			const t = transformRecord(r, ctx);
			if (!t)
				continue;
			if (t.h.type === 'POUR' && t.b) {
				const parts = clipPour(t, pourArea);
				pcbOut.push(...parts);
				pours += parts.length;
				continue;
			}
			if (t.h.type === 'COMPONENT')
				components++;
			if (t.h.type === 'NET' || t.h.type === 'RULE_SELECTOR') {
				const key = `${t.h.type}|${JSON.stringify(t.h.id)}`;
				if (groupSeen.has(key))
					continue;
				groupSeen.add(key);
			}
			if (t.h.type === 'GROUP' && t.b)
				t.b.groupName = `${t.b.groupName ?? 'Group'} ${p.tag}`;
			pcbOut.push(t);
		}
		for (const d of myDes) usedDes.add(d);
	}

	// --- panel features ---------------------------------------------------------
	const featureId = (s: string) => hashId(`panel-feature:${s}`);
	let fk = 0;
	for (const poly of geo.substrate) {
		for (const ring of poly) {
			pcbOut.push(rec('POLY', featureId(`outline${fk++}`), {
				partitionId: '',
				groupId: 0,
				netName: '',
				layerId: LAYER_OUTLINE,
				width: 3.937,
				path: ringToPath(ring),
				locked: false,
				zIndex: -1,
				polyType: 'NORMAL',
			}));
		}
	}
	// Non-plated holes (mousebites, tooling): Multi-Layer pads with plated:false and
	// pad size = hole size, exactly like EasyEDA's own stamp holes.
	for (const hole of geo.holes) {
		const d = round4(hole.d);
		pcbOut.push(rec('PAD', featureId(`hole${fk++}`), {
			groupId: 0,
			netName: '',
			layerId: LAYER_MULTI,
			num: '',
			centerX: round4(hole.x),
			centerY: round4(hole.y),
			padAngle: 0,
			hole: { holeType: 'ROUND', width: d, height: d },
			defaultPad: { padType: 'ELLIPSE', width: d, height: d, radius: 0 },
			specialPad: [],
			padOffsetX: 0,
			padOffsetY: 0,
			relativeAngle: 0,
			plated: false,
			padType: 'NORMAL',
			topSolderExpansion: hole.mask !== undefined ? round4(hole.mask) : null,
			bottomSolderExpansion: hole.mask !== undefined ? round4(hole.mask) : null,
			topPasteExpansion: null,
			bottomPasteExpansion: null,
			locked: false,
			zIndex: 0,
			connectMode: null,
			spokeSpace: null,
			spokeWidth: null,
			spokeAngle: null,
			padLen: 0,
			partitionId: '',
		}));
	}
	for (const f of geo.fiducials) {
		pcbOut.push(rec('PAD', featureId(`fid${fk++}`), {
			partitionId: '',
			groupId: 0,
			netName: '',
			layerId: f.layer,
			num: '',
			centerX: round4(f.x),
			centerY: round4(f.y),
			padAngle: 0,
			hole: null,
			defaultPad: { padType: 'ELLIPSE', width: round4(f.d), height: round4(f.d) },
			specialPad: [],
			padOffsetX: 0,
			padOffsetY: 0,
			relativeAngle: null,
			plated: true,
			padType: 'NORMAL',
			topSolderExpansion: round4((f.opening - f.d) / 2),
			bottomSolderExpansion: round4((f.opening - f.d) / 2),
			topPasteExpansion: 0,
			bottomPasteExpansion: 0,
			locked: false,
			zIndex: -1,
			connectMode: null,
			spokeSpace: null,
			spokeWidth: null,
			spokeAngle: null,
			unusedInnerLayers: [],
			padLen: 0,
			propagationDelay: 0,
			attrsMap: {},
		}));
	}
	const text = (id: string, layerId: number, x: number, y: number, t: string, size = 45, angle = 0) => rec('STRING', featureId(id), {
		partitionId: '',
		groupId: 0,
		layerId,
		x: round4(x),
		y: round4(y),
		text: t,
		fontFamily: 'default',
		fontSize: size,
		strokeWidth: Math.max(4, Math.round(size / 7.5)),
		bold: 0,
		italic: 0,
		origin: 'LEFT_BOTTOM',
		angle: normAngle(angle),
		reverse: false,
		expansion: 0,
		mirror: false,
		locked: false,
		zIndex: -1,
		specialColor: null,
	});
	if (geo.label)
		pcbOut.push(text(`label${fk++}`, LAYER_TOP_SILK, geo.label.x, geo.label.y, geo.label.text, geo.label.size));
	for (const v of geo.vcuts) {
		pcbOut.push(rec('POLY', featureId(`vcut${fk++}`), {
			partitionId: '',
			groupId: 0,
			netName: '',
			layerId: cfg.vcut.layer,
			width: 3.937,
			path: [round4(v.a.x), round4(v.a.y), 'L', round4(v.b.x), round4(v.b.y)],
			locked: false,
			zIndex: -1,
			polyType: 'NORMAL',
		}));
		const lp: Pt = v.axis === 'h' ? { x: v.b.x + 20, y: v.pos - 22 } : { x: v.pos + 22, y: v.b.y + 20 };
		pcbOut.push(text(`vcutlabel${fk++}`, cfg.vcut.layer, lp.x, lp.y, 'V-CUT', 45, v.axis === 'h' ? 0 : 90));
	}

	// --- tickets -----------------------------------------------------------------
	let ticket = 1;
	for (const r of pcbOut) r.h.ticket = ticket++;
	pcbOut[0].h.ticket = ticket;
	pcbOut[1].h.ticket = ticket;

	const all = [...libOut, ...pcbOut];
	return {
		source: serializeRecs(all),
		stats: { records: all.length, components, pours, libraryDocs, unknownTypes: [...unknown] },
	};
}

export type { Doc, PlacedBoard };
