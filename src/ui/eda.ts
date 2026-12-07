/**
 * Thin wrapper around the EasyEDA Pro extension API (the global `eda` object,
 * available both in the extension host and inside its IFrame windows).
 * Everything that talks to EasyEDA lives here so the rest of the UI stays testable.
 */

/* eslint-disable ts/no-explicit-any */
function api(): any {
	const g = globalThis as any;
	if (g.eda)
		return g.eda;
	try {
		if (g.parent?.eda)
			return g.parent.eda;
	}
	catch {}
	throw new Error('EasyEDA API (eda) is not available in this window');
}

export function hasEda(): boolean {
	try {
		api();
		return true;
	}
	catch {
		return false;
	}
}

export interface PcbInfo { uuid: string; name: string; board?: string }

export async function listPcbs(): Promise<Array<PcbInfo>> {
	const eda = api();
	const list = (await eda.dmt_Pcb.getAllPcbsInfo()) ?? [];
	return list.map((p: any) => ({ uuid: p.uuid, name: p.name, board: p.parentBoardName }));
}

export async function projectKey(): Promise<string> {
	try {
		const p = await api().dmt_Project.getCurrentProjectInfo();
		return p?.uuid ?? 'default';
	}
	catch {
		return 'default';
	}
}

async function openTabIds(): Promise<Set<string>> {
	const ids = new Set<string>();
	try {
		const tree = await api().dmt_EditorControl.getSplitScreenTree();
		const walk = (n: any) => {
			if (!n)
				return;
			for (const t of n.tabs ?? []) ids.add(t.tabId);
			for (const c of n.children ?? []) walk(c);
		};
		walk(tree);
	}
	catch {}
	return ids;
}

/** Open a PCB (if needed), read its source, close it again if we opened it. */
export async function readPcbSource(uuid: string): Promise<string> {
	const eda = api();
	const before = await openTabIds();
	const tabId: string | undefined = await eda.dmt_EditorControl.openDocument(uuid);
	if (!tabId)
		throw new Error('Could not open the PCB document');
	try {
		if (eda.dmt_EditorControl.waitForDocumentReady)
			await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
		else await sleep(1500);
		const src: string | undefined = await eda.sys_FileManager.getDocumentSource();
		if (!src)
			throw new Error('getDocumentSource() returned nothing');
		return src;
	}
	finally {
		if (!before.has(tabId)) {
			try {
				await eda.dmt_EditorControl.closeDocument(tabId);
			}
			catch {}
		}
	}
}

/**
 * Create (or overwrite) a PCB called `name` and write `makeSource(docUuid)` into it.
 * Returns the PCB uuid.
 */
/** Result of the copper pour rebuild of the last build: number of filled pours, or why not. */
export let lastPourRebuild: { filled: number } | { error: string } | undefined;

async function rebuildPours(eda: any): Promise<{ filled: number } | { error: string }> {
	const P = eda.pcb_PrimitivePour;
	const fn = P?.rebuildAllCopperRegions ?? P?.rebuildCopperRegions;
	if (typeof fn !== 'function')
		return { error: 'not supported by this EasyEDA version' };
	try {
		const res = await fn.call(P);
		return { filled: Array.isArray(res) ? res.length : 0 };
	}
	catch (e: any) {
		return { error: String(e?.message ?? e) };
	}
}

export async function writePanelPcb(name: string, makeSource: (docUuid: string) => string, overwrite: boolean): Promise<string> {
	const eda = api();
	const existing = (await listPcbs()).find(p => p.name === name);
	let uuid: string | undefined;
	if (existing) {
		if (!overwrite)
			throw new Error(`A PCB called "${name}" already exists`);
		uuid = existing.uuid;
	}
	else {
		uuid = await eda.dmt_Pcb.createPcb();
		if (!uuid)
			throw new Error('createPcb() failed');
		if (eda.dmt_Project.waitForReady)
			await eda.dmt_Project.waitForReady(undefined, 10000);
		await eda.dmt_Pcb.modifyPcbName(uuid, name);
	}
	const tabId: string | undefined = await eda.dmt_EditorControl.openDocument(uuid);
	if (!tabId)
		throw new Error('Could not open the panel PCB');
	if (eda.dmt_EditorControl.waitForDocumentReady)
		await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
	else await sleep(1500);
	const ok: boolean = await eda.sys_FileManager.setDocumentSource(makeSource(uuid));
	if (!ok)
		throw new Error('EasyEDA rejected the generated document (setDocumentSource returned false)');
	// Copper pour fills copied from the boards are only a cache: EasyEDA re-derives
	// them on redraw (e.g. toggling layers). Rebuild them against the panel now so
	// what is saved is what EasyEDA computes.
	lastPourRebuild = await rebuildPours(eda);
	try {
		await eda.pcb_Document.save();
	}
	catch {}
	try {
		await eda.pcb_Document.zoomToBoardOutline();
	}
	catch {}
	return uuid;
}

export function loadStored(key: string): any {
	try {
		const v = api().sys_Storage.getExtensionUserConfig(key);
		return typeof v === 'string' ? JSON.parse(v) : v;
	}
	catch {
		try {
			const v = localStorage.getItem(`panelizer:${key}`);
			return v ? JSON.parse(v) : undefined;
		}
		catch {
			return undefined;
		}
	}
}

export async function saveStored(key: string, value: unknown): Promise<void> {
	const s = JSON.stringify(value);
	try {
		await api().sys_Storage.setExtensionUserConfig(key, s);
	}
	catch {
		try {
			localStorage.setItem(`panelizer:${key}`, s);
		}
		catch {}
	}
}

export async function saveFile(blob: Blob, name: string): Promise<void> {
	try {
		await api().sys_FileSystem.saveFile(blob, name);
	}
	catch {
		const a = document.createElement('a');
		a.href = URL.createObjectURL(blob);
		a.download = name;
		a.click();
		setTimeout(() => URL.revokeObjectURL(a.href), 5000);
	}
}

export function toast(msg: string, type: 'info' | 'success' | 'warn' | 'error' = 'info'): void {
	try {
		api().sys_Message.showToastMessage(msg, type, 4);
	}
	catch {
		console.log(`[${type}] ${msg}`);
	}
}

export function sleep(ms: number): Promise<void> {
	return new Promise(r => setTimeout(r, ms));
}
