import FakeGitHub from './fake-github';
// The typed lint pass does not see that `expect(...).rejects` assertions are thenable.
// oxlint-disable typescript/await-thenable
import GitHubFs from '@/github/fs';
import { MANIFEST_PATH } from '@/github/manifest';
import Snapshot from '@/github/snapshot';
import { collectStreamToBinary, decodeBase64 } from '@/shared/binary';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { ListOptions, Progress } from '@hesprs/sync-engine-sdk';
import type { Mock } from 'bun:test';

const decoder = new TextDecoder();
let fake: FakeGitHub;
let warn: Mock<typeof console.warn>;

beforeEach(() => {
	fake = new FakeGitHub();
	warn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	warn.mockRestore();
});

function createFs() {
	return new GitHubFs({
		branch: 'main',
		maxFileSizeMb: 50,
		owner: 'octo',
		repo: 'notes',
		request: fake.request,
	});
}

function recorder(decide: (key: string) => ListOptions = () => 'advance') {
	const calls: Array<Required<Progress>> = [];
	return {
		calls,
		reporter: (progress: Required<Progress>) => {
			calls.push({ ...progress });
			return decide(progress.current);
		},
	};
}

const nested = {
	'.sync-engine-github/manifest.json': '{"version":1,"files":{},"folders":[]}',
	'a/b/c.md': 'c',
	'a/d.md': 'd',
	'top.md': 't',
};

test('list synthesizes nested folders and hides the reserved folder', async () => {
	await fake.commit(nested);
	const fs = createFs();
	const { reporter } = recorder();
	const stats = await fs.list('/', reporter);
	expect(stats.map(({ key }) => key)).toEqual(['a/', 'a/b/', 'a/b/c.md', 'a/d.md', 'top.md']);
	expect(stats.map(({ isDir }) => isDir)).toEqual([true, true, false, false, false]);

	const inner = await fs.list('a/', recorder().reporter);
	expect(inner.map(({ key }) => key)).toEqual(['a/b/', 'a/b/c.md', 'a/d.md']);
	expect(await fs.list('missing/', recorder().reporter)).toEqual([]);
	expect(await fs.list('.sync-engine-github/', recorder().reporter)).toEqual([]);
});

test('reserved folder is invisible to stat, exists and read', async () => {
	await fake.commit(nested);
	const fs = createFs();
	const file = await fs.stat('top.md');
	if (file.isDir) throw new Error('Expected a file');
	expect(await fs.exists(MANIFEST_PATH)).toBe(false);
	expect(await fs.exists('.sync-engine-github/')).toBe(false);
	await expect(fs.stat(MANIFEST_PATH)).rejects.toThrow('GitHub stat not found');
	await expect(fs.read(MANIFEST_PATH, file)).rejects.toThrow('not allowed');
});

test('reporter include, exclude and advance', async () => {
	await fake.commit(nested);
	const fs = createFs();

	const advance = recorder();
	await fs.list('/', advance.reporter);
	expect(advance.calls).toEqual([
		{ completed: 1, current: 'a/', total: 5 },
		{ completed: 2, current: 'a/b/', total: 5 },
		{ completed: 3, current: 'a/b/c.md', total: 5 },
		{ completed: 4, current: 'a/d.md', total: 5 },
		{ completed: 5, current: 'top.md', total: 5 },
	]);

	const exclude = recorder((key) => (key === 'a/b/' ? 'exclude' : 'advance'));
	const excluded = await fs.list('/', exclude.reporter);
	expect(excluded.map(({ key }) => key)).toEqual(['a/', 'a/d.md', 'top.md']);
	expect(exclude.calls.map(({ current }) => current)).toEqual(['a/', 'a/b/', 'a/d.md', 'top.md']);
	expect(exclude.calls.map(({ completed }) => completed)).toEqual([1, 2, 4, 5]);

	const include = recorder((key) => (key === 'a/' ? 'include' : 'advance'));
	const included = await fs.list('/', include.reporter);
	expect(included.map(({ key }) => key)).toEqual(['a/', 'top.md']);
	expect(include.calls.map(({ current }) => current)).toEqual(['a/', 'top.md']);
	expect(include.calls.map(({ completed }) => completed)).toEqual([1, 5]);

	const files = recorder((key) => (key === 'top.md' ? 'include' : 'advance'));
	expect((await fs.list('/', files.reporter)).map(({ key }) => key)).toContain('top.md');

	const excludeAll = recorder(() => 'exclude');
	expect(await fs.list('/', excludeAll.reporter)).toEqual([]);
	expect(excludeAll.calls.map(({ current }) => current)).toEqual(['a/', 'top.md']);
});

test('mtime comes from the manifest and falls back to the commit date', async () => {
	const manifest = JSON.stringify({
		files: { 'a.md': { ctime: '1600000000000', mtime: '1700000000000' } },
		folders: ['empty/'],
		version: 1,
	});
	await fake.commit(
		{ [MANIFEST_PATH]: manifest, 'a.md': 'a', 'b.md': 'b', constructor: 'x' },
		'2024-01-02T00:00:00Z',
	);
	const fs = createFs();
	const stats = await fs.list('/', recorder().reporter);
	const commitDate = Date.parse('2024-01-02T00:00:00Z');
	const byKey = new Map(stats.map((stat) => [stat.key, stat]));

	const a = byKey.get('a.md');
	if (!a || a.isDir) throw new Error('Expected a file');
	expect(a.mtime).toBe(1_700_000_000_000);
	expect(await a.meta()).toEqual({ ctime: '1600000000000', mtime: '1700000000000' });
	expect(a.size).toBe(1);

	const b = byKey.get('b.md');
	if (!b || b.isDir) throw new Error('Expected a file');
	expect(b.mtime).toBe(commitDate);
	expect(await b.meta()).toEqual({ mtime: String(commitDate) });

	// An inherited object property must not be read as manifest metadata.
	const inherited = byKey.get('constructor');
	if (!inherited || inherited.isDir) throw new Error('Expected a file');
	expect(inherited.mtime).toBe(commitDate);

	const empty = byKey.get('empty/');
	expect(empty?.isDir).toBe(true);
	expect(empty?.key).toBe('empty/');
});

test('a corrupt or missing manifest falls back to the commit date', async () => {
	const commitDate = Date.parse('2024-03-04T00:00:00Z');
	await fake.commit({ [MANIFEST_PATH]: '{not json', 'a.md': 'a' }, '2024-03-04T00:00:00Z');
	const corrupt = await createFs().stat('a.md');
	expect(corrupt.isDir ? 0 : corrupt.mtime).toBe(commitDate);
	expect(warn).toHaveBeenCalled();

	fake = new FakeGitHub();
	warn.mockClear();
	await fake.commit({ 'a.md': 'a' }, '2024-03-04T00:00:00Z');
	const missing = await createFs().stat('a.md');
	expect(missing.isDir ? 0 : missing.mtime).toBe(commitDate);
	expect(warn).toHaveBeenCalledTimes(1);
});

test('an empty repository is initialized through putContents', async () => {
	const fs = createFs();
	const results = await Promise.all([
		fs.list('/', recorder().reporter),
		fs.exists('x.md'),
		fs.stat('/'),
	]);
	expect(results[0]).toEqual([]);
	expect(results[1]).toBe(false);
	expect(fake.puts).toHaveLength(1);
	const [put] = fake.puts;
	expect(put?.path).toBe(MANIFEST_PATH);
	expect(put?.body.branch).toBe('main');
	expect(put?.body.message).toBe('Sync Engine: initialize');
	expect(JSON.parse(decoder.decode(decodeBase64(put?.body.content ?? '')))).toEqual({
		files: {},
		folders: [],
		version: 1,
	});
	// The reserved folder stays hidden after initialization.
	expect(await fs.list('/', recorder().reporter)).toEqual([]);
});

test('a missing branch on a non-empty repository throws', async () => {
	fake.size = 12;
	await expect(createFs().list('/', recorder().reporter)).rejects.toThrow(
		'Branch "main" not found in octo/notes',
	);
	expect(fake.puts).toHaveLength(0);
});

test('NFD paths are listed as NFC keys and map back to the original path', async () => {
	const nfd = 'café.md';
	const nfdFolder = 'résumé';
	await fake.commit({ [nfd]: 'x', [`${nfdFolder}/note.md`]: 'y' });
	const fs = createFs();
	const stats = await fs.list('/', recorder().reporter);
	expect(stats.map(({ key }) => key)).toEqual(['café.md', 'résumé/', 'résumé/note.md']);

	const snapshot = Snapshot.fromTree({
		commitDate: 0,
		headSha: 'h',
		items: [
			{ mode: '100644', path: nfd, sha: 's1', type: 'blob' },
			{ mode: '100644', path: `${nfdFolder}/note.md`, sha: 's2', type: 'blob' },
		],
		manifest: { files: {}, folders: [], version: 1 },
		treeSha: 't',
	});
	expect(snapshot.lookup('café.md')).toEqual({ isDir: false, path: nfd, sha: 's1', size: 0 });
	expect(snapshot.lookup('résumé/')).toEqual({ isDir: true, path: `${nfdFolder}/` });
	expect(snapshot.paths.get('résumé/note.md')).toBe(`${nfdFolder}/note.md`);
	expect([...snapshot.entries.keys()]).toEqual([nfd, `${nfdFolder}/note.md`]);
});

test('a truncated tree falls back to a walk and gives the same listing', async () => {
	await fake.commit({ ...nested, 'a/b/e/f.md': 'f' });
	const expected = (await createFs().list('/', recorder().reporter)).map(({ key }) => key);

	fake = new FakeGitHub();
	await fake.commit({ ...nested, 'a/b/e/f.md': 'f' });
	fake.truncateTrees(true);
	const fs = createFs();
	const stats = await fs.list('/', recorder().reporter);
	expect(stats.map(({ key }) => key)).toEqual(expected);
	expect(
		fake.requestLog.filter(
			(request) => request.includes('/git/trees/') && !request.includes('recursive'),
		).length,
	).toBeGreaterThan(1);
});

test('symlinks and submodules are skipped with a warning', async () => {
	await fake.commit({
		[MANIFEST_PATH]: '{"version":1,"files":{},"folders":[]}',
		'link.md': { content: 'target', mode: '120000' },
		'ok.md': 'ok',
		sub: { mode: '160000', type: 'commit' },
	});
	const stats = await createFs().list('/', recorder().reporter);
	expect(stats.map(({ key }) => key)).toEqual(['ok.md']);
	expect(warn).toHaveBeenCalledTimes(2);
});

test('the snapshot is reused while the head is unchanged', async () => {
	await fake.commit(nested);
	const fs = createFs();
	await fs.list('/', recorder().reporter);
	const before = fake.requestLog.length;
	await fs.list('/', recorder().reporter);
	await fs.exists('top.md');
	// The ref is always read fresh, with a unique query that defeats HTTP caches.
	expect(fake.requestLog.slice(before).map((entry) => entry.split('?')[0])).toEqual([
		'GET /git/ref/heads/main',
		'GET /git/ref/heads/main',
	]);

	await fake.commit({ 'new.md': 'n' });
	const stats = await fs.list('/', recorder().reporter);
	expect(stats.map(({ key }) => key)).toEqual(['new.md']);
});

test('stat and exists report missing keys, read fetches the blob by uid', async () => {
	await fake.commit({ 'a/x.md': 'hello' });
	const fs = createFs();
	expect(await fs.exists('nope.md')).toBe(false);
	expect(await fs.exists('a/x.md')).toBe(true);
	expect(await fs.exists('a/')).toBe(true);
	expect(await fs.exists('/')).toBe(true);
	await expect(fs.stat('nope.md')).rejects.toThrow('GitHub stat not found for "nope.md"');
	// A folder is not found under its file form.
	await expect(fs.stat('a')).rejects.toThrow('GitHub stat not found');
	expect((await fs.stat('/')).isDir).toBe(true);
	expect((await fs.stat('a/')).isDir).toBe(true);

	const stat = await fs.stat('a/x.md');
	if (stat.isDir) throw new Error('Expected a file');
	const before = fake.requestLog.length;
	expect(decoder.decode(await fs.read('a/x.md', stat))).toBe('hello');
	expect(decoder.decode(await collectStreamToBinary(await fs.readStream('a/x.md', stat)))).toBe(
		'hello',
	);
	expect(fake.requestLog.slice(before)).toEqual([
		`GET /git/blobs/${stat.uid}`,
		`GET /git/blobs/${stat.uid}`,
	]);
});
