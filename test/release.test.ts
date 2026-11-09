import { expect, test } from 'bun:test';

test('the module header follows a changed package version', () => {
	// Isolate the package mock so it cannot affect other tests or the working tree.
	const source = `
		import { mock } from 'bun:test';
		mock.module('./package.json', () => ({ version: '999.0.0' }));
		const { default: config } = await import('./tsdown.config.ts');
		const plugin = config.plugins.find(({ name }) => name === 'sync-engine-module');
		const result = plugin.renderChunk('export default {};', { isEntry: true, name: 'github' });
		process.stdout.write(result.code);
	`;
	const result = Bun.spawnSync([process.execPath, 'run', '-'], {
		cwd: `${import.meta.dir}/..`,
		stdin: new TextEncoder().encode(source),
	});
	expect(result.exitCode).toBe(0);
	expect(new TextDecoder().decode(result.stdout)).toContain('version: 999.0.0');
});
