import FakeGitHub from './fake-github';
// The typed lint pass does not see that `expect(...).rejects` assertions are thenable.
// oxlint-disable typescript/await-thenable
import GitHubApi from '@/github/api';
import GitHubFs from '@/github/fs';
import { MANIFEST_PATH } from '@/github/manifest';
// oxlint-disable-next-line import/no-namespace
import * as manifestModule from '@/github/manifest';
import gitBlobSha from '@/github/sha';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { TreeEntry } from '@/github/api';
import type { Binary } from '@hesprs/sync-engine-sdk';
import type { Mock } from 'bun:test';

const encoder = new TextEncoder();
const binary = new Uint8Array([0, 1, 2, 255]);
let fake: FakeGitHub;
let warn: Mock<typeof console.warn>;

beforeEach(() => {
	fake = new FakeGitHub();
	warn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	warn.mockRestore();
});

function createFs(server = fake, repo = 'notes') {
	return new GitHubFs({
		branch: 'main',
		maxFileSizeMb: 50,
		owner: 'octo',
		repo,
		request: server.request,
	});
}

function write(fs: GitHubFs, key: string, content: string | Binary, mtime = 1_700_000_000_000) {
	const bytes = typeof content === 'string' ? encoder.encode(content) : content;
	return fs.write(
		key,
		bytes,
		testKit.file(key, { meta: () => ({ mtime: String(mtime) }), mtime }),
	);
}

function list(fs: GitHubFs) {
	return fs.list('/', () => 'advance');
}

/** Starts uploads together after every caller has hashed its content and captured its base. */
function writeBinaries(fs: GitHubFs, keys: Array<string>) {
	const ready = testKit.deferred<void>();
	let prepared = 0;
	return keys.map((key) =>
		fs.write(key, binary, {
			...testKit.file(key),
			meta: async () => {
				if (++prepared === keys.length) ready.resolve();
				await ready.promise;
				return { mtime: '1700000000000' };
			},
		}),
	);
}

test('concurrent stat, exists and list share a ref query, and later reads see a remote push', async () => {
	await fake.commit({ 'a.md': 'old' });
	const fs = createFs();
	const gate = testKit.deferred<void>();
	const queried = fake.reached('GET', '/git/ref/heads/main');
	const previous = fake.before;
	fake.before = async (method, route) => {
		await previous?.(method, route);
		if (route === '/git/ref/heads/main') await gate.promise;
	};
	const reads = Promise.all([
		list(fs),
		fs.exists('a.md'),
		...Array.from({ length: 20 }, () => fs.stat('a.md')),
	]);
	await queried;
	const queriesWhilePending = fake.count('GET /git/ref/heads/main');
	gate.resolve();
	await reads;
	expect(queriesWhilePending).toBe(1);
	expect(fake.count('GET /git/ref/heads/main')).toBe(1);

	await fake.pushFromOtherDevice({ 'a.md': 'new' });
	const updated = await fs.stat('a.md');
	expect(updated.isDir ? '' : updated.uid).toBe(await gitBlobSha(encoder.encode('new')));
	expect(fake.count('GET /git/ref/heads/main')).toBe(2);
});

test.each(['GET /git/ref/heads/main', 'GET /git/trees/'])(
	'a shared read failing at %s is not cached',
	async (endpoint) => {
		await fake.commit({ 'a.md': 'a' });
		const fs = createFs();
		fake.failNext(endpoint, 'network');
		const results = await Promise.allSettled([fs.stat('a.md'), fs.exists('a.md'), list(fs)]);
		expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected']);
		expect(fake.count(endpoint)).toBe(1);
		expect(await fs.exists('a.md')).toBe(true);
		expect(fake.count(endpoint)).toBe(2);
	},
);

test('a read started before a local commit cannot hide it from new readers or replace its base', async () => {
	await fake.commit({ 'a.md': 'old' });
	const fs = createFs();
	await list(fs);
	const gate = testKit.deferred<void>();
	const readStarted = testKit.deferred<void>();
	let holdNext = true;
	fake.after = async (method, route) => {
		if (holdNext && method === 'GET' && route === '/git/ref/heads/main') {
			holdNext = false;
			readStarted.resolve();
			await gate.promise;
		}
	};
	const oldListing = list(fs);
	await readStarted.promise;
	const uid = await write(fs, 'a.md', 'local');
	const fresh = await fs.stat('a.md');
	gate.resolve();
	await oldListing;
	expect(fresh.isDir ? '' : fresh.uid).toBe(uid);
	await write(fs, 'a.md', 'next local change');
	expect(fake.files()['a.md']).toBe('next local change');
});

test('known repository blobs are reused across paths while metadata updates still commit', async () => {
	await fake.commit({ 'source.bin': binary });
	const fs = createFs();
	const uid = await write(fs, 'copy.bin', binary);
	await write(fs, 'copy.bin', binary, 1_700_000_000_001);
	expect(fake.count('POST /git/blobs')).toBe(0);
	expect(fake.count('POST /git/commits')).toBe(2);
	expect(fake.treeOf(fake.head ?? '').get('copy.bin')).toBe(uid);
	expect(fake.manifest().files['copy.bin']).toEqual({ mtime: '1700000000001' });
});

test('identical pending and completed uploads are reused without resolving before the commit', async () => {
	await fake.commit({ 'seed.md': 'seed' });
	const fs = createFs();
	await list(fs);
	const { gate, patched } = fake.holdRefUpdate();
	const blobGate = testKit.deferred<void>();
	const uploading = fake.reached('POST', '/git/blobs');
	const previous = fake.before;
	fake.before = async (method, route) => {
		await previous?.(method, route);
		if (method === 'POST' && route === '/git/blobs') await blobGate.promise;
	};
	let completed = 0;
	const writes = writeBinaries(fs, ['a.bin', 'b.bin']).map((pending) =>
		pending.then((uid) => {
			completed++;
			return uid;
		}),
	);
	await uploading;
	await testKit.flush(20);
	blobGate.resolve();
	await patched;
	const completedBeforeCommit = completed;
	gate.resolve();
	const uids = await Promise.all(writes);
	expect(completedBeforeCommit).toBe(0);
	expect(uids[0]).toBe(uids[1]);
	expect(fake.count('POST /git/blobs')).toBe(1);
	await write(fs, 'c.bin', binary);
	expect(fake.count('POST /git/blobs')).toBe(1);
	expect(fake.treeOf(fake.head ?? '').get('c.bin')).toBe(uids[0]);
});

test('a shared failed blob upload rejects its callers and can be retried', async () => {
	await fake.commit({ 'seed.md': 'seed' });
	const fs = createFs();
	await list(fs);
	const gate = testKit.deferred<void>();
	const uploading = fake.reached('POST', '/git/blobs');
	const previous = fake.before;
	fake.before = async (method, route) => {
		await previous?.(method, route);
		if (method === 'POST' && route === '/git/blobs') await gate.promise;
	};
	fake.failNext('POST /git/blobs', 'network');
	const writes = Promise.allSettled(writeBinaries(fs, ['a.bin', 'b.bin']));
	await uploading;
	await testKit.flush(20);
	gate.resolve();
	const results = await writes;
	expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
	expect(fake.count('POST /git/blobs')).toBe(1);
	expect(fake.count('POST /git/commits')).toBe(0);
	await write(fs, 'retry.bin', binary);
	expect(fake.count('POST /git/blobs')).toBe(2);
});

test('a blob with a mismatching server SHA is not remembered', async () => {
	await fake.commit({ 'seed.md': 'seed' });
	const fs = createFs();
	const upload = spyOn(GitHubApi.prototype, 'createBlob').mockResolvedValueOnce({ sha: 'wrong' });
	try {
		await expect(write(fs, 'a.bin', binary)).rejects.toThrow('differs from');
	} finally {
		upload.mockRestore();
	}
	await write(fs, 'a.bin', binary);
	expect(fake.count('POST /git/blobs')).toBe(1);
	expect(fake.treeOf(fake.head ?? '').get('a.bin')).toBe(await gitBlobSha(binary));
});

test('a completed upload survives a failed commit, and its cache is local to the fs instance', async () => {
	await fake.commit({ 'seed.md': 'seed' });
	const fs = createFs();
	fake.failNext('POST /git/trees', 'network');
	await expect(write(fs, 'a.bin', binary)).rejects.toThrow('Network error');
	await write(fs, 'a.bin', binary);
	expect(fake.count('POST /git/blobs')).toBe(1);

	const other = new FakeGitHub({ repo: 'other' });
	await other.commit({ 'seed.md': 'seed' });
	await write(createFs(other, 'other'), 'a.bin', binary);
	expect(other.count('POST /git/blobs')).toBe(1);
});

test('reusing a blob still rejects a same-path remote change and keeps independent writes', async () => {
	await fake.commit({ 'source.bin': binary, 'target.bin': new Uint8Array([0, 3]) });
	const fs = createFs();
	await list(fs);
	const remote = new Uint8Array([0, 4]);
	await fake.pushFromOtherDevice({ 'target.bin': remote });
	const results = await Promise.allSettled([
		write(fs, 'target.bin', binary),
		write(fs, 'independent.bin', binary),
	]);
	expect(results[0].status === 'rejected' && String(results[0].reason)).toContain(
		'Remote changed since listing: target.bin',
	);
	expect(results[1].status).toBe('fulfilled');
	expect(fake.count('POST /git/blobs')).toBe(0);
	expect(fake.treeOf(fake.head ?? '').get('target.bin')).toBe(await gitBlobSha(remote));
});

test("a listing during an upload does not change that write's expected SHA", async () => {
	await fake.commit({ 'target.bin': new Uint8Array([0, 3]) });
	const fs = createFs();
	await list(fs);
	const gate = testKit.deferred<void>();
	const uploading = fake.reached('POST', '/git/blobs');
	const previous = fake.before;
	fake.before = async (method, route) => {
		await previous?.(method, route);
		if (method === 'POST' && route === '/git/blobs') await gate.promise;
	};
	const result = Promise.allSettled([write(fs, 'target.bin', binary)]);
	await uploading;
	const remote = new Uint8Array([0, 4]);
	await fake.pushFromOtherDevice({ 'target.bin': remote });
	await list(fs);
	gate.resolve();
	const [outcome] = await result;
	expect(outcome.status === 'rejected' && String(outcome.reason)).toContain(
		'Remote changed since listing: target.bin',
	);
	expect(fake.treeOf(fake.head ?? '').get('target.bin')).toBe(await gitBlobSha(remote));
	expect(fake.count('POST /git/commits')).toBe(0);
});

test('each commit attempt reuses its serialized manifest and retries preserve remote metadata', async () => {
	await fake.commit({ 'seed.md': 'seed' });
	const fs = createFs();
	await list(fs);
	let pushed = false;
	fake.after = async (method, route) => {
		if (pushed || method !== 'POST' || route !== '/git/commits') return;
		pushed = true;
		await fake.pushFromOtherDevice({
			[MANIFEST_PATH]: JSON.stringify({
				files: { 'other.md': { mtime: '5' } },
				folders: ['remote-empty/'],
				version: 1,
			}),
			'other.md': 'other device',
		});
	};
	const serialize = spyOn(manifestModule, 'serializeManifest');
	try {
		await write(fs, 'local.md', 'local');
		expect(fake.count('PATCH /git/refs/heads/main')).toBe(2);
		expect(serialize).toHaveBeenCalledTimes(4);
		const trees = fake.calls.filter(
			({ method, route }) => method === 'POST' && route === '/git/trees',
		);
		const contents = trees.map(({ body }) =>
			(body.tree as Array<TreeEntry>).find(({ path }) => path === MANIFEST_PATH),
		);
		expect(contents[0]).toHaveProperty('content', serialize.mock.results[0]?.value);
		expect(contents[1]).toHaveProperty('content', serialize.mock.results[2]?.value);
		expect(fake.manifest().files['other.md']).toEqual({ mtime: '5' });
		expect(fake.manifest().files['local.md']).toEqual({ mtime: '1700000000000' });
		expect(fake.manifest().folders).toEqual(['remote-empty/']);
	} finally {
		serialize.mockRestore();
	}
});
