#!/usr/bin/env node

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const GITHUB_REPO = 'easyeda/easyeda-api-sdk';
const GITHUB_URL = `https://github.com/${GITHUB_REPO}.git`;

/**
 * Files / directories to exclude from the template (even if not gitignored)
 */
const EXCLUDE_PATTERNS = [
	'.git',
	'.sdk-manifest.json',
	'build/create.js',
	'build/manifest.ts',
	'CHANGELOG.md',
	'README.md',
	'README.en.md',
	'README.ja.md',
	'README.ru.md',
	'README.zh-Hant.md',
];

/**
 * Check whether a directory is empty
 */
function isDirEmpty(dir) {
	try {
		const files = fs.readdirSync(dir);
		return files.length === 0;
	}
	catch {
		return true;
	}
}

/**
 * Recursively delete a directory or file
 *
 * @param targetPath - Path to delete
 */
function removeDirRecursive(targetPath) {
	if (!fs.existsSync(targetPath)) {
		return;
	}
	const stat = fs.statSync(targetPath);
	if (stat.isDirectory()) {
		const entries = fs.readdirSync(targetPath, { withFileTypes: true });
		for (const entry of entries) {
			removeDirRecursive(path.join(targetPath, entry.name));
		}
		fs.rmdirSync(targetPath);
	}
	else {
		fs.unlinkSync(targetPath);
	}
}

/**
 * Recursively delete matching files / directories
 *
 * @param dir - Directory being processed
 * @param rootDir - Root directory (used to compute relative paths)
 */
function removeExcludedFiles(dir, rootDir = dir) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });

	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		const relativePath = path.relative(rootDir, fullPath);

		// Check whether it matches an exclude pattern
		const shouldExclude = EXCLUDE_PATTERNS.some((pattern) => {
			return relativePath === pattern || relativePath.startsWith(`${pattern}/`);
		});

		if (shouldExclude) {
			removeDirRecursive(fullPath);
			continue;
		}

		if (entry.isDirectory()) {
			removeExcludedFiles(fullPath, rootDir);
			// Remove empty directories
			if (isDirEmpty(fullPath)) {
				fs.rmdirSync(fullPath);
			}
		}
	}
}

/**
 * Main function
 */
function main() {
	const args = process.argv.slice(2);
	const projectName = args[0];

	if (!projectName) {
		console.log('Usage:');
		console.log('  npx github:easyeda/easyeda-api-sdk <project-name>');
		console.log('');
		console.log('Example:');
		console.log('  npx github:easyeda/easyeda-api-sdk my-extension');
		process.exit(1);
	}

	const targetDir = path.resolve(process.cwd(), projectName);

	// Check whether the directory already exists
	if (fs.existsSync(targetDir)) {
		console.error(`Error: Directory already exists ${targetDir}`);
		process.exit(1);
	}

	console.log(`Creating project: ${projectName}`);

	// Create a temporary directory
	const tempDir = path.join(process.cwd(), `.temp-${Date.now()}`);

	try {
		// 1. Clone the repository (shallow clone)
		console.log('Downloading template...');
		execSync(`git clone --depth 1 ${GITHUB_URL} "${tempDir}"`, { stdio: 'pipe' });

		// 2. Delete files that are not needed
		console.log('Cleaning template...');
		removeExcludedFiles(tempDir);

		// 3. Move to the target directory
		fs.renameSync(tempDir, targetDir);

		// 4. Reset the name in extension.json
		const extensionJsonPath = path.join(targetDir, 'extension.json');
		if (fs.existsSync(extensionJsonPath)) {
			const extensionJson = JSON.parse(fs.readFileSync(extensionJsonPath, 'utf-8'));
			extensionJson.name = projectName;
			fs.writeFileSync(extensionJsonPath, `${JSON.stringify(extensionJson, null, '\t')}\n`, 'utf-8');
		}

		// 5. Create a new CHANGELOG.md (empty file)
		fs.writeFileSync(path.join(targetDir, 'CHANGELOG.md'), '', 'utf-8');

		// 6. Create a new README.md (title only)
		fs.writeFileSync(path.join(targetDir, 'README.md'), `# ${projectName}\n`, 'utf-8');

		console.log('');
		console.log(`✅ Project created successfully: ${targetDir}`);
		console.log('');
		console.log('Next steps:');
		console.log(`  cd ${projectName}`);
		console.log('  npm install');
		console.log('  npm run build');
	}
	catch (err) {
		console.error('Failed to create project:', err);
		// Clean up the temporary directory
		if (fs.existsSync(tempDir)) {
			removeDirRecursive(tempDir);
		}
		process.exit(1);
	}
}

main();
