/**
 * Panel layout model. All user-facing lengths are millimetres.
 * Defaults follow JLCPCB recommendations (5 mm rails, 2 mm tooling holes,
 * 1 mm fiducials 3.85 mm from the panel edge, 0.6 mm mousebite holes).
 */

export type FrameType = 'none' | 'tb' | 'lr' | 'full';
export type SideMode = 'auto' | 'tabs' | 'vcut' | 'none';
export type Side = 'top' | 'bottom' | 'left' | 'right';

export interface PanelConfig {
	name: string;
	/** Gap between boards (mm). */
	spacing: number;
	frame: {
		type: FrameType;
		/** Rail width (mm). */
		width: number;
		/** Gap between boards and the frame (mm); defaults to `spacing`. */
		margin?: number;
		/** Outer corner radius (mm). */
		radius: number;
		/**
		 * Solid panel: keep all material and only route a channel of `cutWidth`
		 * around each board outline; tabs become short bridges across that channel.
		 */
		fill: boolean;
		/** Routing channel width around boards in solid mode (mm). */
		cutWidth: number;
		/**
		 * Cuts across a full frame so it can be broken apart after depaneling
		 * (KiKit `framing: frame; cuts: …`). 'v' = vertical cuts through the top /
		 * bottom rails at the frame's inner corners, 'h' = horizontal cuts through
		 * the left / right rails, 'both'.
		 */
		cuts: 'none' | 'v' | 'h' | 'both';
		cutType: 'mousebites' | 'vcut';
		/** Extra cuts across the rails every N mm so they break into short pieces (0 = off). */
		cutSpacing: number;
		/** Minimum panel size (mm, 0 = off); rails grow to reach it. JLCPCB assembly needs 70 x 70. */
		minWidth: number;
		minHeight: number;
	};
	tabs: {
		auto: boolean;
		/** Tab width along the board edge (mm). */
		width: number;
		/** Target distance between tabs along one side (mm). */
		spacing: number;
		minPerSide: number;
		maxPerSide: number;
		/** Tabs longer than this are not created (mm). */
		maxLength: number;
		/** How far a tab reaches into the neighbouring substrate (mm). */
		overlap: number;
		/** Keep tabs this far from board bbox corners (mm). */
		cornerClearance: number;
		/** Max board-edge depth change across a tab, as a fraction of tab width. */
		maxEdgeSlope: number;
		/** Slide auto tabs away from copper near the board edge. */
		avoidCopper: boolean;
		/** 'axis': tabs run along the panel X/Y axes; 'perpendicular': tabs meet the board edge at 90° (KiKit style). */
		direction: 'axis' | 'perpendicular';
	};
	mousebites: {
		enabled: boolean;
		drill: number;
		/** Centre-to-centre pitch (mm). */
		pitch: number;
		/** Positive moves the holes into the board (mm). */
		offset: number;
		/** Extend the hole row this far past each side of the tab (mm), like KiKit `prolong`. */
		prolong: number;
	};
	fiducials: {
		enabled: boolean;
		diameter: number;
		/** Solder mask opening diameter (mm). */
		opening: number;
		/** Distance from panel edge to fiducial centre across the rail (mm). */
		edgeOffset: number;
		/** Distance from the rail end (mm). */
		endOffset: number;
		/** Copper sides: 'auto' = top, plus bottom when a board has parts on the bottom. */
		sides: 'auto' | 'top' | 'both';
		/** 3 (L pattern) or 4 (JLCPCB asks for 4; the 4th is shifted by `asymOffset` so the pattern stays asymmetric). */
		count: 3 | 4;
		/** Extra end offset of the 4th fiducial (mm). */
		asymOffset: number;
	};
	tooling: {
		enabled: boolean;
		/** Hole diameter (mm). JLCPCB's SMT line looks for 1.152 mm non-plated holes. */
		diameter: number;
		/** Solder mask expansion around the hole (mm); JLCPCB asks for 0.148. */
		maskExpansion: number;
		edgeOffset: number;
		endOffset: number;
	};
	label: {
		enabled: boolean;
		text: string;
	};
	vcut: {
		/** Layer id for V-cut lines; 13 = Document (EasyEDA default), 11 = Board Outline. */
		layer: number;
		/** Copper closer than this to a V-cut line is reported (mm). */
		copperClearance: number;
	};
	/** Copper closer than this to a tab cut / mousebite is reported (mm). */
	tabCopperClearance: number;
	/**
	 * Router bit radius (mm), like KiKit `--post 'millradius: 1mm'`: inner corners
	 * where tabs meet boards / frame get fillets of this radius. 0 = sharp corners.
	 */
	millRadius: number;
	rename: {
		nets: 'instance' | 'keep';
		designators: 'keep' | 'dup-suffix' | 'all-suffix';
	};
	fab: FabProfile;
}

export interface FabProfile {
	name: string;
	minPanel: [number, number];
	maxPanel: [number, number];
	minVcutPanel: [number, number];
	maxVcutPanel: [number, number];
	minSpacing: number;
	minVcutSpacing: number;
	minTabWidth: number;
	/** Minimum edge-to-edge distance between drilled holes (mm); closer mousebites are dropped. */
	minHoleGap: number;
}

export const JLCPCB_PROFILE: FabProfile = {
	name: 'JLCPCB',
	// 0 = not checked. JLC's general panel limits depend on thickness / layer count.
	minPanel: [0, 0],
	maxPanel: [0, 0],
	minVcutPanel: [70, 70],
	maxVcutPanel: [475, 475],
	minSpacing: 1.6,
	minVcutSpacing: 2,
	minTabWidth: 5,
	minHoleGap: 0.3,
};

export interface Instance {
	uid: string;
	boardId: string;
	/** Board bbox centre position in panel coordinates (mm). */
	x: number;
	y: number;
	/** Rotation (degrees, CCW). */
	rot: number;
	/** Per-side separation override, sides in panel orientation. */
	sides?: Partial<Record<Side, SideMode>>;
	/** 'manual': no auto tabs for this board, only its manual tabs (set when an auto tab is edited). */
	tabs?: 'auto' | 'manual';
	/**
	 * Split boards: this instance is only piece `piece` (index into the board's
	 * outline polygons) and rotates about that piece's centre; `group` links the
	 * pieces of one split so they can be merged back.
	 */
	piece?: number;
	group?: string;
	locked?: boolean;
}

export interface ManualTab {
	uid: string;
	/**
	 * Owning instance uid. When set, (x, y) and (nx, ny) are in the board's own
	 * coordinates (mm / unit vector) so the tab moves and rotates with the board.
	 * Without it (old layouts), (x, y) is an absolute panel position (mm).
	 */
	inst?: string;
	x: number;
	y: number;
	/** Outward edge normal; picked from the nearest side when missing. */
	nx?: number;
	ny?: number;
	/** Width override (mm). */
	width?: number;
	/**
	 * Direction override; follows config.tabs.direction when missing.
	 * 'fixed' = use (nx, ny) exactly (custom angle).
	 */
	direction?: 'axis' | 'perpendicular' | 'fixed';
	/** Per-tab mousebite override (merged over config.mousebites). */
	mb?: Partial<PanelConfig['mousebites']>;
}

export interface VCutLine {
	axis: 'h' | 'v';
	/** y for horizontal, x for vertical (mm). */
	pos: number;
}

/** A cut across the rails: axis 'v' = vertical cut line at x = pos through the top/bottom rails, 'h' = horizontal at y = pos through the left/right rails (mm). */
export interface RailCut { uid: string; axis: 'v' | 'h'; pos: number; /** only this rail (all rails crossed by the line when missing) */ rail?: 'top' | 'bottom' | 'left' | 'right'; /** solid panels: a point on the line (mm, along it) selecting which scrap stretch to cut */ at?: number }

/** Editor guide line: axis 'x' = vertical line at x = pos, 'y' = horizontal line at y = pos (mm). */
export interface Guide { uid: string; axis: 'x' | 'y'; pos: number }

export interface PanelLayout {
	version: 1;
	config: PanelConfig;
	instances: Array<Instance>;
	manualTabs: Array<ManualTab>;
	vcuts: Array<VCutLine>;
	guides: Array<Guide>;
	railCuts: Array<RailCut>;
}

export function defaultConfig(name = 'Panel'): PanelConfig {
	return {
		name,
		spacing: 2,
		frame: { type: 'tb', width: 5, radius: 1, fill: false, cutWidth: 2, cuts: 'none', cutType: 'mousebites', cutSpacing: 0, minWidth: 70, minHeight: 70 },
		tabs: { auto: true, width: 5, spacing: 40, minPerSide: 1, maxPerSide: 6, maxLength: 12, overlap: 0.5, cornerClearance: 2, maxEdgeSlope: 0.35, avoidCopper: true, direction: 'axis' },
		mousebites: { enabled: true, drill: 0.6, pitch: 0.95, offset: 0.25, prolong: 0.5 },
		fiducials: { enabled: true, diameter: 1, opening: 2, edgeOffset: 3.85, endOffset: 10, sides: 'auto', count: 4, asymOffset: 5 },
		tooling: { enabled: true, diameter: 1.152, maskExpansion: 0.148, edgeOffset: 2.5, endOffset: 5 },
		label: { enabled: true, text: '' },
		vcut: { layer: 13, copperClearance: 0.4 },
		tabCopperClearance: 0.3,
		millRadius: 1,
		rename: { nets: 'instance', designators: 'dup-suffix' },
		fab: { ...JLCPCB_PROFILE },
	};
}

export function emptyLayout(name = 'Panel'): PanelLayout {
	return { version: 1, config: defaultConfig(name), instances: [], manualTabs: [], vcuts: [], guides: [], railCuts: [] };
}

/** Fill in any config keys missing from an older saved layout. */
export function normalizeLayout(raw: any): PanelLayout {
	const base = emptyLayout(raw?.config?.name ?? 'Panel');
	const merge = (d: any, s: any): any => {
		if (s === undefined || s === null)
			return d;
		if (typeof d !== 'object' || d === null || Array.isArray(d))
			return s;
		const o: any = { ...d };
		for (const k of Object.keys(s)) o[k] = merge(d[k], s[k]);
		return o;
	};
	return {
		version: 1,
		config: fixConfig(merge(base.config, raw?.config), raw?.config),
		instances: cleanInstances(Array.isArray(raw?.instances) ? raw.instances : []),
		manualTabs: Array.isArray(raw?.manualTabs) ? raw.manualTabs : [],
		vcuts: Array.isArray(raw?.vcuts) ? raw.vcuts : [],
		guides: Array.isArray(raw?.guides) ? raw.guides : [],
		railCuts: Array.isArray(raw?.railCuts) ? raw.railCuts : [],
	};
}

/**
 * Repair instance lists (old files, hand edits, earlier bugs): unique uids, and
 * pieces of one split board that occur twice (copies) moved into their own group,
 * so "Merge pieces back" never swallows a copy.
 */
function cleanInstances(list: Array<Instance>): Array<Instance> {
	const uids = new Set<string>();
	const groups = new Map<string, Array<Set<number>>>();
	const rnd = () => Math.random().toString(36).slice(2, 10);
	return list.filter(i => i && typeof i === 'object' && typeof i.boardId === 'string').map((inst) => {
		const i: Instance = { ...inst };
		while (!i.uid || uids.has(i.uid)) i.uid = rnd();
		uids.add(i.uid);
		if (i.piece === undefined || i.piece === null || !Number.isInteger(i.piece) || i.piece < 0) {
			delete i.piece;
			delete i.group;
			return i;
		}
		const g = i.group ?? `g${i.boardId}`;
		const sets = groups.get(g) ?? [];
		groups.set(g, sets);
		let n = sets.findIndex(set => !set.has(i.piece!));
		if (n < 0) {
			sets.push(new Set());
			n = sets.length - 1;
		}
		sets[n].add(i.piece);
		i.group = n === 0 ? g : `${g}~${n}`;
		return i;
	});
}

/** Migrate older config fields. */
function fixConfig(c: PanelConfig, raw: any): PanelConfig {
	const f: any = c.fiducials;
	if (raw?.fiducials?.sides === undefined && typeof raw?.fiducials?.bothSides === 'boolean')
		f.sides = raw.fiducials.bothSides ? 'both' : 'top';
	if (f.count !== 3 && f.count !== 4)
		f.count = 4;
	if (!['auto', 'top', 'both'].includes(f.sides))
		f.sides = 'auto';
	// layouts from before 0.1.5 used 2 mm tooling holes, which JLCPCB's SMT check does not
	// recognise; move the old default to JLCPCB's 1.152 mm SMT tooling hole
	if (raw?.tooling && raw.tooling.maskExpansion === undefined && raw.tooling.diameter === 2)
		c.tooling.diameter = 1.152;
	delete f.bothSides;
	return c;
}
