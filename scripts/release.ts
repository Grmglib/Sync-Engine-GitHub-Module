import pkg from '../package.json' with { type: 'json' };

// The obsidian package ships types only, but the SDK's dev entry reads Platform from it at load time.
Bun.plugin({
	name: 'obsidian-stub',
	setup(build) {
		build.module('obsidian', () => ({
			exports: { Platform: { isAndroidApp: false } },
			loader: 'object',
		}));
	},
});
const { sha256 } = await import('@hesprs/sync-engine-sdk/dev');

const distDir = `${import.meta.dirname}/../dist`;
const modulePath = `${distDir}/github.js`;
const metaPath = `${distDir}/modules.json`;

const fail = (message: string): never => {
	process.stderr.write(`release: ${message}\n`);
	process.exit(1);
};

const repository = process.argv[2];
if (!repository) fail('missing argument. Usage: bun scripts/release.ts <owner>/<repo>');
if (!/^[\w.-]+\/[\w.-]+$/u.test(repository))
	fail(`malformed repository "${repository}". Expected <owner>/<repo>.`);

if (!(await Bun.file(modulePath).exists()))
	fail(`${modulePath} is missing. Run "bun run build" first.`);

// Hash the exact text that the release uploads.
const source = await Bun.file(modulePath).text();
const integrity = await sha256(source);

const { version } = pkg;
const meta = {
	description: 'Sync your vault to a GitHub repository.',
	icon: 'github',
	id: 'github',
	integrity,
	main: `https://github.com/${repository}/releases/download/v${version}/github.js`,
	name: 'GitHub',
	version,
};

await Bun.write(metaPath, `${JSON.stringify([meta], undefined, '\t')}\n`);
process.stdout.write(`release: wrote ${metaPath} (version ${version}, integrity ${integrity})\n`);
