import antfu from '@antfu/eslint-config';

export default antfu(
	{
		stylistic: { indent: 'tab', quotes: 'single', semi: true },
		typescript: true,
		markdown: false,
		ignores: ['test/layouts/**', 'build/dist/**', 'dist/**', 'iframe/**', 'out/**', 'test/fixtures/**', 'examples/**/*.epcb2'],
	},
	{
		rules: {
			'no-console': 'off',
			'node/prefer-global/process': 'off',
			'antfu/no-top-level-await': 'off',
			'test/no-import-node-test': 'off',
		},
	},
);
