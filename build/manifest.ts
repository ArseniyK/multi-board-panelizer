import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Compute the SHA256 hash of a file
 */
function getFileHash(filePath: string): string {
	const content = fs.readFileSync(filePath);
	return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Recursively list all files in a directory
 */
function getFilesRecursively(dir: string, baseDir: string = dir): string[] {
	const files: string[] = [];
	const entries = fs.readdirSync(dir, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		const relativePath = path.relative(baseDir, fullPath).replace(/\\/g, '/');

		if (entry.isDirectory()) {
			files.push(...getFilesRecursively(fullPath, baseDir));
		}
		else {
			files.push(relativePath);
		}
	}

	return files;
}

/**
 * Generate the manifest
 */
function generateManifest() {
	const rootDir = path.join(__dirname, '../');
	const packageJsonPath = path.join(rootDir, 'package.json');
	const packageJson = fs.readJsonSync(packageJsonPath);

	const buildDir = path.join(rootDir, 'build');
	const configDir = path.join(rootDir, 'config');

	// List the framework files (excluding build/dist, create.js and manifest.ts)
	const buildFiles = getFilesRecursively(buildDir, rootDir).filter(file => !file.startsWith('build/dist/') && file !== 'build/create.js' && file !== 'build/manifest.ts');
	const configFiles = getFilesRecursively(configDir, rootDir);
	const frameworkFiles = [...buildFiles, ...configFiles];

	// Build the file hash map
	const fileHashes: Record<string, string> = {};
	for (const file of frameworkFiles) {
		const fullPath = path.join(rootDir, file);
		fileHashes[file] = getFileHash(fullPath);
	}

	const manifest = {
		version: packageJson.version,
		generatedAt: new Date().toISOString(),
		frameworkFiles: fileHashes,
	};

	return manifest;
}

/**
 * Main function
 */
function main() {
	const args = process.argv.slice(2);
	const command = args[0];

	if (command === 'generate') {
		const manifest = generateManifest();
		const manifestPath = path.join(__dirname, '../.sdk-manifest.json');
		fs.writeJsonSync(manifestPath, manifest, { spaces: '\t', EOL: '\n' });
		console.log(`Generated .sdk-manifest.json (version: ${manifest.version})`);
	}
	else if (command === 'bump') {
		// Bump the version number
		const packageJsonPath = path.join(__dirname, '../package.json');
		const packageJson = fs.readJsonSync(packageJsonPath);

		const versionParts = packageJson.version.split('.');
		const patchVersion = Number.parseInt(versionParts[2] ?? '0', 10) + 1;
		versionParts[2] = String(patchVersion);
		packageJson.version = versionParts.join('.');

		fs.writeJsonSync(packageJsonPath, packageJson, { spaces: '\t', EOL: '\n' });
		console.log(`Version bumped: ${packageJson.version}`);

		// Regenerate the manifest
		const manifest = generateManifest();
		const manifestPath = path.join(__dirname, '../.sdk-manifest.json');
		fs.writeJsonSync(manifestPath, manifest, { spaces: '\t', EOL: '\n' });
		console.log(`Generated .sdk-manifest.json (version: ${manifest.version})`);
	}
	else {
		console.log('Usage:');
		console.log('  npm run manifest:generate  - Generate manifest');
		console.log('  npm run manifest:bump      - Bump version and generate manifest');
	}
}

main();
