import { version } from './package.json' with { type: 'json' };
import syncEngineModule from '@hesprs/sync-engine-sdk/tsdown-plugin';
import { defineConfig } from 'tsdown';

export default defineConfig({
	clean: process.env.MODE !== 'dev',
	dts: false,
	entry: { github: 'src/index.ts' },
	minify: true,
	outExtensions: () => ({ js: '.js' }),
	outputOptions: { codeSplitting: false },
	plugins: [
		syncEngineModule({
			description: 'Sync your vault to a GitHub repository.',
			icon: 'github',
			name: 'GitHub',
			version,
		}),
	],
});
