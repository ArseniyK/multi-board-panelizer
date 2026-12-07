/**
 * Extension host entry. Exposes the menu commands declared in extension.json.
 */
import extensionConfig from '../extension.json' with { type: 'json' };

// eslint-disable-next-line unused-imports/no-unused-vars
export function activate(status?: 'onStartupFinished', arg?: string): void {}

export async function openPanelizer(): Promise<void> {
	const ok = await eda.sys_IFrame.openIFrame('/iframe/index.html', 1280, 800, 'panelizer-main', {
		title: 'Panelizer',
		maximizeButton: true,
		minimizeButton: true,
		grayscaleMask: false,
	});
	if (!ok)
		eda.sys_Dialog.showInformationMessage('Could not open the Panelizer window.', 'Panelizer');
}

export function about(): void {
	eda.sys_Dialog.showInformationMessage(
		`Panelizer v${extensionConfig.version}\n\nMulti-board panelization with tabs, mousebites, V-cuts, rails, fiducials and tooling holes. Builds a native PCB document in this project.\n\nSource and bug reports: ${extensionConfig.homepage}`,
		'About Panelizer',
	);
}
