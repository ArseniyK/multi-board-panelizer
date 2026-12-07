/**
 * Thin wrapper around the EasyEDA Pro extension API (the global `eda` object,
 * available both in the extension host and inside its IFrame windows).
 * Everything that talks to EasyEDA lives here so the rest of the UI stays testable.
 */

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

/** Wait until an opened document is ready; throws when EasyEDA reports a timeout. */
async function waitReady(eda: any, tabId: string, what: string): Promise<void> {
	if (eda.dmt_EditorControl.waitForDocumentReady) {
		const ready = await eda.dmt_EditorControl.waitForDocumentReady(tabId, 60000);
		if (ready === false)
			throw new Error(`${what} did not finish loading in EasyEDA (timed out)`);
	}
	else {
		await sleep(1500);
	}
}

/**
 * getDocumentSource / setDocumentSource / save act on the document that has the
 * focus, not on a document chosen by id. Make sure that is the one we opened:
 * if the user switched tabs meanwhile, bring it back once, and refuse otherwise.
 * Returns silently when this EasyEDA version cannot report the focused document.
 */
async function ensureFocused(eda: any, uuid: string, tabId: string, what: string): Promise<void> {
	const current = async (): Promise<{ uuid?: string; tabId?: string } | undefined | null> => {
		try {
			return await eda.dmt_SelectControl.getCurrentDocumentInfo();
		}
		catch {
			return null; // not supported: cannot check
		}
	};
	const isOurs = (d: { uuid?: string; tabId?: string }) => (d.tabId ? d.tabId === tabId : d.uuid === uuid);
	let doc = await current();
	if (doc === null || (doc && isOurs(doc)))
		return;
	// focus moved to another document: re-activate ours and check again
	await eda.dmt_EditorControl.openDocument(uuid);
	await waitReady(eda, tabId, what);
	doc = await current();
	if (doc === null || (doc && isOurs(doc)))
		return;
	throw new Error(`${what} is not the active document in EasyEDA (another tab has the focus). Nothing was changed; please try again without switching tabs.`);
}

/** Open a PCB (if needed), read its source, close it again if we opened it. */
export async function readPcbSource(uuid: string, name = 'The board'): Promise<string> {
	const eda = api();
	const before = await openTabIds();
	const tabId: string | undefined = await eda.dmt_EditorControl.openDocument(uuid);
	if (!tabId)
		throw new Error('Could not open the PCB document');
	try {
		await waitReady(eda, tabId, name);
		await ensureFocused(eda, uuid, tabId, name);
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

/** Details of the last build: copper pour rebuild result (number of filled pours, or why not). */
export const buildInfo: { lastPourRebuild?: { filled: number } | { error: string }; saveError?: string } = {};

async function rebuildPours(eda: any): Promise<{ filled: number } | { error: string }> {
	const P = eda.pcb_PrimitivePour;
	const fn = P?.rebuildAllCopperRegions;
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

/**
 * Write the panel into the PCB `target` (its uuid; the caller has made sure it is
 * the panel and not one of the boards), or into a new PCB called `name` when
 * `target` is undefined. Returns the PCB uuid.
 */
export async function writePanelPcb(name: string, makeSource: (docUuid: string) => string, target?: string): Promise<string> {
	const eda = api();
	buildInfo.lastPourRebuild = undefined;
	buildInfo.saveError = undefined;
	let uuid: string | undefined;
	if (target) {
		if (!(await listPcbs()).some(p => p.uuid === target))
			throw new Error('The panel PCB to rebuild no longer exists in this project');
		uuid = target;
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
	const what = `The panel PCB "${name}"`;
	await waitReady(eda, tabId, what);
	const source = makeSource(uuid);
	// last check right before writing: setDocumentSource replaces the focused document
	await ensureFocused(eda, uuid, tabId, what);
	const ok: boolean = await eda.sys_FileManager.setDocumentSource(source);
	if (!ok)
		throw new Error('EasyEDA rejected the generated document (setDocumentSource returned false)');
	// Copper pour fills copied from the boards are only a cache: EasyEDA re-derives
	// them on redraw (e.g. toggling layers). Rebuild them against the panel now so
	// what is saved is what EasyEDA computes.
	await ensureFocused(eda, uuid, tabId, what);
	buildInfo.lastPourRebuild = await rebuildPours(eda);
	try {
		await ensureFocused(eda, uuid, tabId, what);
		await eda.pcb_Document.save();
	}
	catch (e: any) {
		buildInfo.saveError = String(e?.message ?? e);
	}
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
