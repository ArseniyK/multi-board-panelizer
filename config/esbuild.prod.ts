import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import esbuild from 'esbuild';

import common from './esbuild.common.ts';

/**
 * The IFrame UI is bundled and inlined (script + CSS) into a single
 * iframe/index.html, so it does not depend on how EasyEDA resolves
 * relative URLs of extension files.
 */
async function buildUi(): Promise<void> {
	const res = await esbuild.build({
		entryPoints: ['./src/ui/main.ts'],
		bundle: true,
		minify: true,
		format: 'iife',
		platform: 'browser',
		target: 'es2020',
		write: false,
		logLevel: 'warning',
	});
	const js = res.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
	const css = fs.readFileSync('./src/ui/style.css', 'utf8');
	const tpl = fs.readFileSync('./src/ui/index.html', 'utf8');
	const html = tpl.replace('/*__STYLE__*/', () => css).replace('/*__SCRIPT__*/', () => js);
	fs.mkdirSync('./iframe', { recursive: true });
	fs.writeFileSync(path.join('./iframe', 'index.html'), html);
	console.log(`iframe/index.html ${(html.length / 1024).toFixed(0)} KiB`);
}

(async () => {
	const host = await esbuild.context(common);
	await host.rebuild();
	await buildUi();
	if (process.argv.includes('--watch')) {
		await host.watch();
		fs.watch('./src', { recursive: true }, () => {
			buildUi().catch(e => console.error(e));
		});
	}
	else {
		process.exit();
	}
})();
