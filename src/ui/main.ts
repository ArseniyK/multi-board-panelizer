import { _debugInstances, _debugRailCuts, _debugTabs, _injectBoards, boot } from './app';

(globalThis as any).panelizer = { _injectBoards, _debugTabs, _debugInstances, _debugRailCuts };
window.addEventListener('DOMContentLoaded', () => {
	boot().catch((e) => {
		console.error(e);
		const el = document.getElementById('status-msg');
		if (el)
			el.textContent = `Startup failed: ${e?.message ?? e}`;
	});
});
