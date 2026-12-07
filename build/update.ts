import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const GITHUB_OWNER = 'easyeda';
const GITHUB_REPO = 'easyeda-api-sdk';
const GITHUB_BRANCH = 'master';

const GITEE_OWNER = 'jlceda';
const GITEE_REPO = 'easyeda-api-sdk';
const GITEE_BRANCH = 'master';

const GITHUB_BASE_URL = `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${GITHUB_BRANCH}`;
const GITEE_BASE_URL = `https://raw.giteeusercontent.com/${GITEE_OWNER}/${GITEE_REPO}/raw/${GITEE_BRANCH}`;

/**
 * Get the local manifest
 */
function getLocalManifest(): { version: string; frameworkFiles: string[] } | null {
	const manifestPath = path.join(__dirname, '../.sdk-manifest.json');
	if (!fs.existsSync(manifestPath)) {
		return null;
	}
	return fs.readJsonSync(manifestPath);
}

/**
 * Fetch JSON from a URL
 */
async function fetchJson<T>(url: string): Promise<T | null> {
	try {
		const response = await fetch(url);
		if (!response.ok) {
			return null;
		}
		return await response.json();
	}
	catch {
		return null;
	}
}

/**
 * Fetch text from a URL
 */
async function fetchText(url: string): Promise<string | null> {
	try {
		const response = await fetch(url);
		if (!response.ok) {
			return null;
		}
		return await response.text();
	}
	catch {
		return null;
	}
}

/**
 * Get the remote manifest (with fallback)
 */
async function getRemoteManifest(): Promise<{ version: string; frameworkFiles: string[] } | null> {
	// Try GitHub first
	const githubUrl = `${GITHUB_BASE_URL}/.sdk-manifest.json`;
	let manifest = await fetchJson<{ version: string; frameworkFiles: string[] }>(githubUrl);

	if (manifest) {
		console.log('[GitHub] Manifest fetched successfully');
		return manifest;
	}

	// GitHub failed, fall back to Gitee
	console.log('[GitHub] Failed to fetch manifest, trying Gitee...');
	const giteeUrl = `${GITEE_BASE_URL}/.sdk-manifest.json`;
	manifest = await fetchJson<{ version: string; frameworkFiles: string[] }>(giteeUrl);

	if (manifest) {
		console.log('[Gitee] Manifest fetched successfully');
		return manifest;
	}

	console.error('Failed to fetch remote manifest from GitHub or Gitee');
	return null;
}

/**
 * Merge package.json
 */
function mergePackageJson(local: any, remote: any): any {
	const result = { ...local };

	// Use the remote version number
	result.version = remote.version;

	// Merge scripts (remote overrides local)
	if (remote.scripts) {
		result.scripts = {
			...local.scripts,
			...remote.scripts,
		};
	}

	// Merge devDependencies (remote overrides local)
	if (remote.devDependencies) {
		result.devDependencies = {
			...local.devDependencies,
			...remote.devDependencies,
		};
	}

	// Merge dependencies (remote overrides local)
	if (remote.dependencies) {
		result.dependencies = {
			...local.dependencies,
			...remote.dependencies,
		};
	}

	return result;
}

/**
 * Download a file (with fallback)
 */
async function downloadFile(filePath: string): Promise<boolean> {
	// Try GitHub first
	const githubUrl = `${GITHUB_BASE_URL}/${filePath}`;
	let content = await fetchText(githubUrl);

	if (content !== null) {
		console.log(`[GitHub] Downloaded: ${filePath}`);
	}
	else {
		// GitHub failed, fall back to Gitee
		console.log(`[GitHub] Download failed, trying Gitee: ${filePath}`);
		const giteeUrl = `${GITEE_BASE_URL}/${filePath}`;
		content = await fetchText(giteeUrl);

		if (content !== null) {
			console.log(`[Gitee] Downloaded: ${filePath}`);
		}
		else {
			console.error(`Download failed: ${filePath}`);
			return false;
		}
	}

	const fullPath = path.join(__dirname, '../', filePath);
	fs.ensureDirSync(path.dirname(fullPath));
	fs.writeFileSync(fullPath, content, 'utf-8');
	return true;
}

/**
 * Check for updates
 */
async function checkUpdate(): Promise<{ hasUpdate: boolean; localVersion: string | null; remoteVersion: string | null }> {
	const localManifest = getLocalManifest();
	const remoteManifest = await getRemoteManifest();

	if (!remoteManifest) {
		console.log('Unable to fetch remote manifest');
		return { hasUpdate: false, localVersion: localManifest?.version ?? null, remoteVersion: null };
	}

	const localVersion = localManifest?.version ?? null;
	const remoteVersion = remoteManifest.version;

	if (!localVersion) {
		console.log(`New version found: ${remoteVersion}`);
		return { hasUpdate: true, localVersion: null, remoteVersion };
	}

	if (localVersion === remoteVersion) {
		console.log(`Already up to date: ${localVersion}`);
		return { hasUpdate: false, localVersion, remoteVersion };
	}

	console.log(`New version found: ${localVersion} → ${remoteVersion}`);
	return { hasUpdate: true, localVersion, remoteVersion };
}

/**
 * Run the update
 */
async function performUpdate() {
	const localManifest = getLocalManifest();
	const remoteManifest = await getRemoteManifest();

	if (!remoteManifest) {
		console.error('Failed to fetch remote manifest, update failed');
		return false;
	}

	// Check whether there is an update
	if (localManifest && localManifest.version === remoteManifest.version) {
		console.log(`Already up to date: ${localManifest.version}`);
		return true;
	}

	console.log(`Starting update: ${localManifest?.version ?? 'unknown'} → ${remoteManifest.version}`);

	// Back up package.json
	const packageJsonPath = path.join(__dirname, '../package.json');
	const packageJsonBackupPath = path.join(__dirname, '../package.json.backup');
	fs.copySync(packageJsonPath, packageJsonBackupPath);
	console.log('Backed up package.json → package.json.backup');

	// Merge package.json
	const localPackageJson = fs.readJsonSync(packageJsonPath);

	// Try to get package.json from GitHub first
	let remotePackageJson = await fetchJson<any>(`${GITHUB_BASE_URL}/package.json`);
	if (!remotePackageJson) {
		console.log('[GitHub] Failed to fetch package.json, trying Gitee...');
		remotePackageJson = await fetchJson<any>(`${GITEE_BASE_URL}/package.json`);
	}

	if (!remotePackageJson) {
		console.error('Failed to fetch remote package.json');
		return false;
	}

	const mergedPackageJson = mergePackageJson(localPackageJson, remotePackageJson);
	fs.writeJsonSync(packageJsonPath, mergedPackageJson, { spaces: '\t', EOL: '\n' });
	console.log('Merged package.json');

	// Download the framework files
	const frameworkFiles = remoteManifest.frameworkFiles ?? [];
	for (const file of frameworkFiles) {
		const success = await downloadFile(file);
		if (success) {
			console.log(`Updated: ${file}`);
		}
	}

	// Update the manifest
	fs.writeJsonSync(path.join(__dirname, '../.sdk-manifest.json'), remoteManifest, { spaces: '\t', EOL: '\n' });
	console.log('Updated .sdk-manifest.json');

	console.log('Update complete!');
	return true;
}

/**
 * Main function
 */
async function main() {
	const args = process.argv.slice(2);
	const command = args[0];

	if (command === 'check') {
		await checkUpdate();
	}
	else if (command === 'update') {
		await performUpdate();
	}
	else {
		console.log('Usage:');
		console.log('  npm run update:check  - Check for updates');
		console.log('  npm run update        - Perform update');
	}
}

main().catch((err) => {
	console.error('Error occurred:', err);
	process.exit(1);
});
