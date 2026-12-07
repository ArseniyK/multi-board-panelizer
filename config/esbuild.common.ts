import type esbuild from 'esbuild';

export default {
	entryPoints: {
		index: './src/index',
	},
	entryNames: '[name]',
	assetNames: '[name]',
	bundle: true, // used for internal method calls, do not change
	minify: false, // used for internal method calls, do not change
	loader: {},
	outdir: './dist/',
	sourcemap: undefined,
	platform: 'browser', // used for internal method calls, do not change
	format: 'iife', // used for internal method calls, do not change
	globalName: 'edaEsbuildExportName', // used for internal method calls, do not change
	treeShaking: true,
	ignoreAnnotations: true,
	define: {},
	external: [],
} satisfies Parameters<(typeof esbuild)['build']>[0];
