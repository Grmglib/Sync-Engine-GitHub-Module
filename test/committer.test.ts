import FakeGitHub from './fake-github';
import GitHubApi from '@/github/api';
// The typed lint pass does not see that `expect(...).rejects` assertions are thenable.
// oxlint-disable typescript/await-thenable
import Committer, { COMMIT_MAX_CHANGES } from '@/github/committer';
import GitHubFs from '@/github/fs';
import MAX_FILE_SIZE_MB from '@/github/limits';
import { MANIFEST_PATH, serializeManifest } from '@/github/manifest';
import gitBlobSha from '@/github/sha';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { Binary, Stat } from '@hesprs/sync-engine-sdk';
import type { Mock } from 'bun:test';

const encoder = new TextEncoder();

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
	const { request } = fake;
	return new GitHubFs({
		branch: 'main',
		commitMessage: 'Sync Engine: {changes} change(s)',
		owner: 'octo',
		repo: 'notes',
		request,
	});
}

function stat(key: string, mtime = 1_700_000_000_000) {
	return testKit.file(key, {
		meta: () => ({ ctime: '1600000000000', mtime: String(mtime) }),
		mtime,
	});
}

function write(fs: GitHubFs, key: string, content: string | Binary) {
	const bytes = typeof content === 'string' ? encoder.encode(content) : content;
	return fs.write(key, bytes, stat(key));
}

async function listKeys(fs: GitHubFs): Promise<Array<Stat>> {
	return fs.list('/', () => 'advance');
}

/** Resolves when the fake sees a request whose method and route match. */
function reached(method: string, route: string) {
	return fake.reached(method, route);
}

function track<T>(promise: Promise<T>) {
	const state = { settled: false };
	promise.then(
		() => {
			state.settled = true;
		},
		() => {
			state.settled = true;
		},
	);
	return state;
}

test('F1 and coalescing: concurrent writes make one commit and resolve only after updateRef', async () => {
	await fake.pushFromOtherDevice({ 'old.md': 'old' });
	const fs = createFs();
	await listKeys(fs);

	const gate = testKit.deferred<void>();
	const patched = reached('PATCH', '/git/refs/heads/main');
	const previous = fake.before;
	fake.before = async (method, route) => {
		await previous?.(method, route);
		if (method === 'PATCH') await gate.promise;
	};

	const writes = Array.from({ length: 50 }, (_, index) =>
		write(fs, `n/${index}.md`, `note ${index}`),
	);
	const states = writes.map(track);
	await patched;
	await testKit.flush(20);
	expect(states.some(({ settled }) => settled)).toBe(false);

	gate.resolve();
	const uids = await Promise.all(writes);
	expect(fake.count('POST /git/commits')).toBe(1);
	expect(fake.count('POST /git/blobs')).toBe(0);
	expect(fake.commits.get(fake.head ?? '')?.message).toBe('Sync Engine: 50 change(s)');

	const tree = fake.treeOf(fake.head ?? '');
	uids.forEach((uid, index) => expect(uid).toBe(tree.get(`n/${index}.md`) ?? ''));
	expect(tree.get('old.md')).toBeDefined();
	const listed = await listKeys(createFs());
	expect(listed.filter(({ isDir }) => !isDir)).toHaveLength(51);
	const first = listed.find(({ key }) => key === 'n/0.md');
	expect(first && !first.isDir ? first.mtime : 0).toBe(1_700_000_000_000);
});

test('changes queued during a commit go into the next commit', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	const gate = testKit.deferred<void>();
	const patched = reached('PATCH', '/git/refs/heads/main');
	const previous = fake.before;
	fake.before = async (method, route) => {
		await previous?.(method, route);
		if (method === 'PATCH') await gate.promise;
	};
	const first = write(fs, 'one.md', '1');
	await patched;
	const second = write(fs, 'two.md', '2');
	await testKit.flush(20);
	gate.resolve();
	await Promise.all([first, second]);
	expect(fake.count('POST /git/commits')).toBe(2);
	expect(Object.keys(fake.files()).sort()).toEqual([MANIFEST_PATH, 'a.md', 'one.md', 'two.md']);
});

test('text goes inline with its BOM, binary goes through createBlob', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('héllo\r\n')]);
	const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
	const [textUid, pngUid] = await Promise.all([
		write(fs, 'bom.md', bom),
		write(fs, 'i.png', png),
	]);
	expect(fake.count('POST /git/blobs')).toBe(1);
	expect(textUid).toBe(await gitBlobSha(bom));
	expect(pngUid).toBe(await gitBlobSha(png));
	expect(fake.blobs.get(textUid)).toEqual(bom);
});

test('F2: a concurrent push is retried on the new head and keeps both devices files', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	let pushed = false;
	fake.after = async (method, route) => {
		if (pushed || method !== 'POST' || route !== '/git/commits') return;
		pushed = true;
		await fake.pushFromOtherDevice({
			[MANIFEST_PATH]: JSON.stringify({
				files: { 'other.md': { mtime: '5' } },
				folders: ['other-empty/'],
				version: 1,
			}),
			'other.md': 'from other device',
		});
	};
	const uid = await write(fs, 'mine.md', 'mine');
	expect(fake.count('PATCH /git/refs/heads/main')).toBe(2);
	const files = fake.files();
	expect(files['other.md']).toBe('from other device');
	expect(files['mine.md']).toBe('mine');
	expect(uid).toBe(fake.treeOf(fake.head ?? '').get('mine.md') ?? '');
	// F9: the manifest is re-derived from the new head, so the other device's entries survive.
	const manifest = fake.manifest();
	expect(manifest.files['other.md']).toEqual({ mtime: '5' });
	expect(manifest.files['mine.md']).toEqual({ ctime: '1600000000000', mtime: '1700000000000' });
	expect(manifest.folders).toEqual(['other-empty/']);
});

test('F3: a same-path race rejects only that change and keeps the other device content', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a', 'b.md': 'b' });
	const fs = createFs();
	await listKeys(fs);
	await fake.pushFromOtherDevice({ 'a.md': 'other device' });
	const results = await Promise.allSettled([write(fs, 'a.md', 'mine'), write(fs, 'c.md', 'c')]);
	expect(results[0].status).toBe('rejected');
	expect(results[0].status === 'rejected' && String(results[0].reason)).toContain(
		'Remote changed since listing: a.md',
	);
	expect(results[1].status).toBe('fulfilled');
	expect(fake.files()['a.md']).toBe('other device');
	expect(fake.files()['c.md']).toBe('c');
});

test('F4: a network error before updateRef rejects the batch and leaves the ref', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const head = fake.head;
	const fs = createFs();
	fake.before = (method, route) => {
		if (method === 'POST' && route === '/git/trees') throw new Error('network down');
	};
	const results = await Promise.allSettled([write(fs, 'x.md', 'x'), fs.mkdir('empty/')]);
	expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
	expect(fake.head).toBe(head);
});

test('F5: a lost updateRef response is a success when the ref already moved', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	fake.after = (method) => {
		if (method === 'PATCH') throw new Error('response lost');
	};
	const uid = await write(fs, 'x.md', 'x');
	expect(uid).toBe(fake.treeOf(fake.head ?? '').get('x.md') ?? '');
	expect(fake.count('POST /git/commits')).toBe(1);
});

test('F7: dispose rejects pending changes', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	const pending = write(fs, 'x.md', 'x');
	// Wait less than the quiet period, so the change is queued but not committed.
	await new Promise((resolve) => {
		setTimeout(resolve, 50);
	});
	fs.dispose();
	await expect(pending).rejects.toThrow('GitHub module unloaded');
	await expect(write(fs, 'y.md', 'y')).rejects.toThrow('GitHub module unloaded');
	expect(fake.count('POST /git/commits')).toBe(0);
});

test('F8: oversize files and reserved paths are rejected before any request', async () => {
	const fs = createFs();
	const oversized = new Uint8Array(MAX_FILE_SIZE_MB * 1024 ** 2 + 1);
	await expect(write(fs, 'big.bin', oversized)).rejects.toThrow('larger than 95 MiB');
	await expect(
		fs.writeStream(
			'big.bin',
			testKit.stream([oversized.subarray(0, -1), oversized.subarray(-1)]),
			stat('big.bin'),
		),
	).rejects.toThrow('larger than 95 MiB');
	await expect(write(fs, MANIFEST_PATH, '{}')).rejects.toThrow('not allowed');
	await expect(fs.mkdir('.sync-engine-github/x/')).rejects.toThrow('not allowed');
	await expect(fs.delete('.sync-engine-github/')).rejects.toThrow('not allowed');
	await expect(fs.move('a.md', '.sync-engine-github/a.md')).rejects.toThrow('not allowed');
	expect(fake.requestLog).toEqual([]);
});

test('writes and streams accept exactly 95 MiB without the former 50 MiB setting', async () => {
	await fake.pushFromOtherDevice({ 'existing.md': 'old' });
	const bytes = new Uint8Array(MAX_FILE_SIZE_MB * 1024 ** 2);
	const sha = await gitBlobSha(bytes);
	const upload = spyOn(GitHubApi.prototype, 'createBlob').mockImplementation((content) => {
		fake.blobs.set(sha, content);
		return Promise.resolve({ sha });
	});
	const fs = createFs();
	try {
		expect(await write(fs, 'large.bin', bytes)).toBe(sha);
		expect(
			await fs.writeStream('stream.bin', testKit.stream([bytes]), stat('stream.bin')),
		).toBe(sha);
		expect(fake.treeOf(fake.head ?? '').get('large.bin')).toBe(sha);
		expect(fake.treeOf(fake.head ?? '').get('stream.bin')).toBe(sha);
	} finally {
		fs.dispose();
		upload.mockRestore();
	}
});

test('F10: a batch whose changes are all rejected makes no commit', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	await fake.pushFromOtherDevice({ 'a.md': 'changed' });
	await expect(write(fs, 'a.md', 'mine')).rejects.toThrow('Remote changed since listing');
	expect(fake.count('POST /git/trees')).toBe(0);
	expect(fake.count('POST /git/commits')).toBe(0);
});

test('two writes of one path in a batch: the later wins, the earlier is superseded', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	const results = await Promise.allSettled([
		write(fs, 'x.md', 'first'),
		write(fs, 'x.md', 'second'),
	]);
	expect(results[0].status === 'rejected' && String(results[0].reason)).toContain(
		'Superseded in the same batch',
	);
	expect(results[1].status).toBe('fulfilled');
	expect(fake.files()['x.md']).toBe('second');
});

test('mkdir keeps an empty folder in the manifest and it is listed after reload', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await Promise.all([fs.mkdir('empty/'), fs.mkdir('empty/inner/')]);
	expect(fake.manifest().folders).toEqual(['empty/', 'empty/inner/']);
	const keys = (await listKeys(createFs())).map(({ key }) => key);
	expect(keys).toEqual(['a.md', 'empty/', 'empty/inner/']);
	// An existing folder is a no-op.
	const before = fake.count('POST /git/commits');
	await createFs().mkdir('empty/');
	expect(fake.count('POST /git/commits')).toBe(before);
});

test('a file move lands as one commit and carries its metadata', async () => {
	await fake.pushFromOtherDevice({ 'a/x.md': 'x', 'keep.md': 'k' });
	const fs = createFs();
	await write(fs, 'a/x.md', 'x2');
	const before = fake.count('POST /git/commits');
	await fs.move('a/x.md', 'b/y.md');
	expect(fake.count('POST /git/commits')).toBe(before + 1);
	const files = fake.files();
	expect(files['b/y.md']).toBe('x2');
	expect(files['a/x.md']).toBeUndefined();
	const manifest = fake.manifest();
	expect(manifest.files['b/y.md']).toEqual({ ctime: '1600000000000', mtime: '1700000000000' });
	expect(manifest.files['a/x.md']).toBeUndefined();
	// The folder emptied by the move is kept.
	expect(manifest.folders).toEqual(['a/']);
});

test('deleteFolder and moveFolder handle every child and the manifest', async () => {
	await fake.pushFromOtherDevice({
		'd/1.md': '1',
		'd/sub/2.md': '2',
		'm/3.md': '3',
		'm/sub/4.md': '4',
		'top.md': 't',
	});
	const fs = createFs();
	await Promise.all([fs.mkdir('m/empty/'), write(fs, 'm/sub/4.md', '4b')]);
	expect(fake.manifest().folders).toEqual(['m/empty/']);

	await Promise.all([
		fs.delete('d/'),
		fs.delete('d/1.md'),
		fs.move('m/', 'n/'),
		fs.move('m/3.md', 'n/3.md'),
	]);
	const files = fake.files();
	expect(Object.keys(files).sort()).toEqual([MANIFEST_PATH, 'n/3.md', 'n/sub/4.md', 'top.md']);
	expect(files['n/sub/4.md']).toBe('4b');
	const manifest = fake.manifest();
	expect(manifest.folders).toEqual(['n/empty/']);
	expect(Object.keys(manifest.files)).toEqual(['n/sub/4.md']);
	const keys = (await listKeys(createFs())).map(({ key }) => key);
	expect(keys).toEqual(['n/', 'n/3.md', 'n/empty/', 'n/sub/', 'n/sub/4.md', 'top.md']);
});

test('a delete of a missing file resolves without a request to commit', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await fs.delete('missing.md');
	expect(fake.count('POST')).toBe(0);
});

/** Every file path at the head except the manifest, sorted. */
function paths() {
	return fake.paths();
}

/** Holds every ref update until `gate` opens; `patched` resolves at the first one. */
function holdPatch() {
	return fake.holdRefUpdate();
}

test('H1: a folder delete is rejected when another device added or edited a file in it', async () => {
	await fake.pushFromOtherDevice({ 'f/a.md': 'a', 'g/b.md': 'b' });
	const fs = createFs();
	await listKeys(fs);
	await fake.pushFromOtherDevice({ 'f/new.md': 'from other device', 'g/b.md': 'edited' });
	const results = await Promise.allSettled([fs.delete('f/'), fs.delete('g/')]);
	expect(results.map((result) => result.status === 'rejected' && String(result.reason))).toEqual([
		'Error: Remote changed since listing: f/',
		'Error: Remote changed since listing: g/',
	]);
	expect(paths()).toEqual(['f/a.md', 'f/new.md', 'g/b.md']);
	// A file the listing saw that is already gone does not block the delete.
	await listKeys(fs);
	await fake.pushFromOtherDevice({ 'f/a.md': undefined });
	await fs.delete('f/');
	expect(paths()).toEqual(['g/b.md']);
});

test('M1: deleting a file another device already deleted resolves, a changed one is rejected', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a', 'b.md': 'b' });
	const fs = createFs();
	await listKeys(fs);
	await fake.pushFromOtherDevice({ 'a.md': undefined, 'b.md': 'edited' });
	const results = await Promise.allSettled([fs.delete('a.md'), fs.delete('b.md')]);
	expect(results[0].status).toBe('fulfilled');
	expect(results[1].status === 'rejected' && String(results[1].reason)).toContain(
		'Remote changed since listing: b.md',
	);
	expect(fake.count('POST /git/commits')).toBe(0);
	expect(fake.files()['b.md']).toBe('edited');
});

test('M2: NFD and NFC twin folders are one folder for writes, moves and deletes', async () => {
	const nfd = 'Café';
	const nfc = 'Café';
	await fake.pushFromOtherDevice({ [`${nfd}/a.md`]: 'a' });
	const fs = createFs();
	await listKeys(fs);
	// A new file joins the existing NFD folder instead of creating an NFC twin.
	await write(fs, `${nfc}/b.md`, 'b');
	expect(paths()).toEqual([`${nfd}/a.md`, `${nfd}/b.md`]);

	await fake.pushFromOtherDevice({ [`${nfc}/c.md`]: 'c' });
	await listKeys(fs);
	await fs.move(`${nfc}/`, 'x/');
	expect(paths()).toEqual(['x/a.md', 'x/b.md', 'x/c.md']);

	await fake.pushFromOtherDevice({ [`${nfd}/d.md`]: 'd', [`${nfc}/e.md`]: 'e' });
	await listKeys(fs);
	await fs.delete(`${nfc}/`);
	expect(paths()).toEqual(['x/a.md', 'x/b.md', 'x/c.md']);
});

test('M3: text above 1 MiB goes through createBlob, text up to 1 MiB goes inline', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	const big = 'x'.repeat(1024 ** 2 + 1);
	const [uid] = await Promise.all([
		write(fs, 'big.md', big),
		write(fs, 'limit.md', 'y'.repeat(1024 ** 2)),
	]);
	expect(fake.count('POST /git/blobs')).toBe(1);
	expect(uid).toBe(await gitBlobSha(encoder.encode(big)));
	expect(fake.files()['big.md']?.length).toBe(big.length);
	expect(fake.files()['limit.md']?.length).toBe(1024 ** 2);
});

test('NFC folder and child writes cannot collide with an existing NFD file', async () => {
	const original = 'Cafe\u0301';
	await fake.commit({ [original]: 'keep' });
	const fs = createFs();
	await listKeys(fs);
	const results = await Promise.allSettled([
		fs.mkdir('Café/'),
		fs.mkdir('Café/sub/'),
		write(fs, 'Café/x.md', 'child'),
		write(fs, 'independent.md', 'ok'),
	]);
	expect(results.map(({ status }) => status)).toEqual([
		'rejected',
		'rejected',
		'rejected',
		'fulfilled',
	]);
	for (const result of results.slice(0, 3))
		expect(result.status === 'rejected' && String(result.reason)).toContain('conflicts');
	expect(fake.paths()).toEqual([original, 'independent.md']);
	expect(fake.files()[original]).toBe('keep');
	expect(fake.manifest().folders).toEqual([]);
	expect((await listKeys(createFs())).map(({ key }) => key)).toEqual(['Café', 'independent.md']);
});

test.each(['empty/', 'empty/nested/', 'Cafe\u0301/'])(
	'writes and file moves cannot replace the manifest folder %s or its ancestors',
	async (folder) => {
		await fake.commit({
			[MANIFEST_PATH]: serializeManifest({ files: {}, folders: [folder], version: 1 }),
			'source.md': 'keep',
		});
		const head = fake.head;
		const fs = createFs();
		const key = folder.split('/')[0].normalize('NFC');
		await expect(write(fs, key, 'replacement')).rejects.toThrow('conflicts');
		await expect(fs.move('source.md', key)).rejects.toThrow('conflicts');
		expect(fake.head).toBe(head);
		expect(fake.paths()).toEqual(['source.md']);
		expect(fake.manifest().folders).toEqual([folder]);
		expect(await createFs().exists(folder.normalize('NFC'))).toBe(true);
	},
);

test('folder moves cannot replace an empty destination child folder with a file', async () => {
	await fake.commit({
		[MANIFEST_PATH]: serializeManifest({ files: {}, folders: ['to/child/'], version: 1 }),
		'from/child': 'keep',
	});
	const head = fake.head;
	await expect(createFs().move('from/', 'to/')).rejects.toThrow('conflicts');
	expect(fake.head).toBe(head);
	expect(fake.paths()).toEqual(['from/child']);
	expect(await createFs().exists('to/child/')).toBe(true);
});

test('a folder deleted in the same batch can be replaced by a file', async () => {
	await fake.commit({
		[MANIFEST_PATH]: serializeManifest({ files: {}, folders: ['empty/'], version: 1 }),
	});
	const fs = createFs();
	await listKeys(fs);
	await Promise.all([fs.delete('empty/'), write(fs, 'empty', 'replacement')]);
	expect(fake.files().empty).toBe('replacement');
	expect(fake.manifest().folders).toEqual([]);
	expect((await listKeys(createFs())).map(({ key }) => key)).toEqual(['empty']);
	expect(fake.count('POST /git/commits')).toBe(1);
});

test('invalid manifest folders that overlap real files do not block updates', async () => {
	await fake.commit({
		[MANIFEST_PATH]: serializeManifest({ files: {}, folders: ['a.md/'], version: 1 }),
		'a.md': 'old',
	});
	await write(createFs(), 'a.md', 'new');
	expect(fake.files()['a.md']).toBe('new');
	expect(fake.manifest().folders).toEqual([]);
});

test('a stream with one million small chunks uploads without exceeding the argument limit', async () => {
	await fake.commit({ 'seed.md': 'seed' });
	const fs = createFs();
	const bytes = new Uint8Array(1_000_000).fill(0x80);
	const chunk = bytes.subarray(0, 1);
	let remaining = bytes.length;
	const source = new ReadableStream<Binary>({
		pull(controller) {
			if (remaining-- > 0) controller.enqueue(chunk);
			else controller.close();
		},
	});
	const uid = await fs.writeStream('fragmented.bin', source, stat('fragmented.bin'));
	expect(uid).toBe(await gitBlobSha(bytes));
	expect(fake.blobs.get(uid)).toEqual(bytes);
	expect(fake.paths()).toEqual(['fragmented.bin', 'seed.md']);
	expect(source.locked).toBe(false);
});

test('L1: an upsert whose content the head already has resolves with that SHA', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	await fake.pushFromOtherDevice({ 'a.md': 'same', 'y.md': 'same' });
	const uids = await Promise.all([write(fs, 'a.md', 'same'), write(fs, 'y.md', 'same')]);
	const sha = await gitBlobSha(encoder.encode('same'));
	expect(uids).toEqual([sha, sha]);
});

test('L3: a folder move and its child moves may land in separate commits, in either order', async () => {
	await fake.pushFromOtherDevice({
		'm/a.md': 'a',
		'm/b.md': 'b',
		'p/c.md': 'c',
		'p/d.md': 'd',
		's/e.md': 'e',
	});
	const fs = createFs();
	await listKeys(fs);
	await Promise.all([write(fs, 'm/a.md', 'a2'), write(fs, 's/e.md', 'e2')]);
	// The folder move lands first, then the child move.
	await fs.move('m/', 'n/');
	await fs.move('m/a.md', 'n/a.md');
	// The child move lands first, then the folder move.
	await fs.move('p/c.md', 'q/c.md');
	await fs.move('p/', 'q/');
	// The child move is queued before the folder move landed, so it commits after it.
	const { gate, patched } = holdPatch();
	const folder = fs.move('s/', 't/');
	await patched;
	const child = fs.move('s/e.md', 't/e.md');
	await testKit.flush(20);
	gate.resolve();
	await Promise.all([folder, child]);
	expect(paths()).toEqual(['n/a.md', 'n/b.md', 'q/c.md', 'q/d.md', 't/e.md']);
	const meta = { ctime: '1600000000000', mtime: '1700000000000' };
	expect(fake.manifest().files).toEqual({ 'n/a.md': meta, 't/e.md': meta });
});

test('L4: the snapshot after a commit carries the real commit date', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	fake.commitDate = '2025-05-05T00:00:00Z';
	await write(fs, 'b.md', 'b');
	const first = await fs.stat('a.md');
	expect(first.isDir ? 0 : first.mtime).toBe(Date.parse('2025-05-05T00:00:00Z'));
	// Without the date in the createCommit response, it comes from the commit itself.
	fake.commitDate = '2025-06-06T00:00:00Z';
	fake.dateInResponse = false;
	await write(fs, 'c.md', 'c');
	const second = await fs.stat('a.md');
	expect(second.isDir ? 0 : second.mtime).toBe(Date.parse('2025-06-06T00:00:00Z'));
});

test('L5: a commit takes at most 2000 changes and leaves the rest for the next one', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listKeys(fs);
	const enqueue = spyOn(Committer.prototype, 'enqueue');
	const { gate, patched } = holdPatch();
	const first = write(fs, 'first.md', '1');
	await patched;
	const rest = Array.from({ length: COMMIT_MAX_CHANGES + 1 }, (_, index) =>
		write(fs, `n/${index}.md`, `${index}`),
	);
	while (enqueue.mock.calls.length < COMMIT_MAX_CHANGES + 2)
		await new Promise((resolve) => {
			setTimeout(resolve, 5);
		});
	enqueue.mockRestore();
	gate.resolve();
	await Promise.all([first, ...rest]);
	const messages = [...fake.commits.values()]
		.map(({ message }) => message)
		.filter((message) => message.startsWith('Sync Engine'));
	expect(messages).toEqual([
		'Sync Engine: 1 change(s)',
		`Sync Engine: ${COMMIT_MAX_CHANGES} change(s)`,
		'Sync Engine: 1 change(s)',
	]);
});

test('L7: concurrent first mutations share one base load, so a patched base is kept', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	const ref = '/git/ref/heads/main';
	const firstLoad = testKit.deferred<void>();
	const lateLoad = testKit.deferred<void>();
	let refs = 0;
	let loading = true;
	// The first base load waits, and a second one started meanwhile answers only after the commit landed.
	fake.after = async (method, route) => {
		if (method !== 'GET' || route !== ref) return;
		refs++;
		if (refs === 1) await firstLoad.promise;
		else if (loading) await lateLoad.promise;
	};
	const started = reached('GET', ref);
	const first = write(fs, 'a.md', 'a2');
	await started;
	const second = write(fs, 'b.md', 'b');
	await new Promise((resolve) => {
		setTimeout(resolve, 50);
	});
	loading = false;
	firstLoad.resolve();
	await first;
	lateLoad.resolve();
	await second;
	// The base still knows this fs's own commit, so a later write of the same path is no conflict.
	await write(fs, 'a.md', 'a3');
	expect(fake.files()['a.md']).toBe('a3');
});
