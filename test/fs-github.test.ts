import FakeGitHub from './fake-github';
// The typed lint pass does not see that `expect(...).rejects` assertions are thenable.
// oxlint-disable typescript/await-thenable
import Committer, {
	COMMIT_MAX_CHANGES,
	COMMIT_MAX_INLINE_BYTES,
	TREE_MAX_INLINE_BYTES,
} from '@/github/committer';
import GitHubFs from '@/github/fs';
import githubRateLimitMiddleware from '@/github/rate-limit';
import gitBlobSha from '@/github/sha';
import { getStatus } from '@/shared/error';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import type { Binary, Request, Stat } from '@hesprs/sync-engine-sdk';
import type { Mock } from 'bun:test';

const BASE = 'https://api.github.com/repos/octo/notes';
const MIB = 1024 ** 2;
const encoder = new TextEncoder();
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

function createFs(request: Request = fake.request) {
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

function listAll(fs: GitHubFs): Promise<Array<Stat>> {
	return fs.list('/', () => 'advance');
}

async function listKeys(fs: GitHubFs): Promise<Array<string>> {
	return (await listAll(fs)).map(({ key }) => key);
}

function sleep(ms: number) {
	return new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});
}

/** The commits the fs created, oldest first (the seed commits of the fake are not included). */
function syncCommitMessages() {
	return [...fake.commits.values()]
		.map(({ message }) => message)
		.filter((message) => message.startsWith('Sync Engine'));
}

/** Records when each `Committer.enqueue` call happens, and calls through. */
function timeEnqueues() {
	const times: Array<number> = [];
	// The original is called with the right `this` below.
	// oxlint-disable-next-line typescript/unbound-method
	const original = Committer.prototype.enqueue;
	const spy = spyOn(Committer.prototype, 'enqueue').mockImplementation(function enqueue(
		this: Committer,
		changes,
	) {
		times.push(performance.now());
		return original.call(this, changes);
	});
	return { restore: () => spy.mockRestore(), times };
}

/** Records when the first `POST /git/trees` reaches the fake. */
function timeFirstTree() {
	const state = { at: 0 };
	fake.before = (method, route) => {
		if (method === 'POST' && route === '/git/trees' && !state.at) state.at = performance.now();
	};
	return state;
}

test('the 2 s max wait commits although writes keep arriving within the quiet period', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listAll(fs);
	const tree = timeFirstTree();
	const start = performance.now();
	const writes: Array<Promise<string>> = [];
	// A write every 100 ms never leaves the 250 ms quiet period that would flush the queue.
	for (let index = 0; !tree.at && performance.now() - start < 4000; index++) {
		writes.push(write(fs, `w/${index}.md`, `${index}`));
		await sleep(100);
	}
	await Promise.all(writes);
	expect(tree.at - start).toBeGreaterThanOrEqual(1900);
	expect(tree.at - start).toBeLessThan(2800);
	const [first] = syncCommitMessages();
	expect(Number(/\d+/u.exec(first ?? '')?.[0])).toBeGreaterThanOrEqual(10);
	expect(Object.keys(fake.files())).toHaveLength(writes.length + 2);
});

test('2000 queued changes commit at once, without waiting for the quiet period', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listAll(fs);
	const tree = timeFirstTree();
	const enqueues = timeEnqueues();
	await Promise.all(
		Array.from({ length: COMMIT_MAX_CHANGES }, (_, index) =>
			write(fs, `n/${index}.md`, `${index}`),
		),
	);
	enqueues.restore();
	expect(syncCommitMessages()).toEqual([`Sync Engine: ${COMMIT_MAX_CHANGES} change(s)`]);
	expect(enqueues.times).toHaveLength(COMMIT_MAX_CHANGES);
	// The quiet period is 250 ms, so a flush caused by the cap starts much sooner after the last enqueue.
	expect(tree.at - (enqueues.times.at(-1) ?? 0)).toBeLessThan(200);
	// One commit chains createTree requests of at most 300 entries: 2000 files plus the manifest.
	const sizes = fake.calls
		.filter(({ method, route }) => method === 'POST' && route === '/git/trees')
		.map(({ body }) => (body.tree as Array<unknown>).length);
	expect(sizes).toEqual([300, 300, 300, 300, 300, 300, 201]);
});

test('32 MiB of inline content commits at once, and no createTree request exceeds 8 MiB', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listAll(fs);
	const tree = timeFirstTree();
	const enqueues = timeEnqueues();
	const perCommit = COMMIT_MAX_INLINE_BYTES / MIB;
	// Each file is exactly 1 MiB of text, the largest size that still goes inline.
	const files = Array.from({ length: perCommit + 1 }, (_, index) =>
		String(index).padEnd(MIB, 'x'),
	);
	const writes = files.map((content, index) => write(fs, `big/${index}.md`, content));
	await Promise.all(writes);
	enqueues.restore();
	expect(syncCommitMessages()).toEqual([
		`Sync Engine: ${perCommit} change(s)`,
		'Sync Engine: 1 change(s)',
	]);
	// The last enqueue of the first commit reached the cap, so it did not wait for the quiet period.
	expect(tree.at - (enqueues.times[perCommit - 1] ?? 0)).toBeLessThan(200);
	const posts = fake.calls.filter(
		({ method, route }) => method === 'POST' && route === '/git/trees',
	);
	for (const { body } of posts) {
		const entries = body.tree as Array<{ content?: string }>;
		const bytes = entries.reduce(
			(sum, { content }) =>
				sum + (content === undefined ? 0 : encoder.encode(content).byteLength),
			0,
		);
		expect(bytes).toBeLessThanOrEqual(TREE_MAX_INLINE_BYTES);
	}
	// 32 files fill four requests, the first commit's manifest needs a fifth, and the second commit one more.
	expect(posts).toHaveLength(6);
	expect(fake.paths()).toHaveLength(perCommit + 2);
	expect(fake.files()[`big/${perCommit}.md`]?.length).toBe(MIB);
});

test('a commit does not read the tree back, and later reads use the patched snapshot', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a', 'f/b.md': 'b' });
	const fs = createFs();
	await listAll(fs);
	const treeReads = () =>
		fake.calls.filter(
			({ method, route }) => method === 'GET' && route.startsWith('/git/trees/'),
		).length;
	const before = treeReads();
	const uid = await write(fs, 'f/c.md', 'c');
	await fs.delete('a.md');
	expect(treeReads()).toBe(before);
	expect(uid).toBe(await gitBlobSha(encoder.encode('c')));
	// The head did not move since this fs's commits, so stat and list need only the ref.
	expect((await listKeys(fs)).toSorted()).toEqual(['f/', 'f/b.md', 'f/c.md']);
	const file = await fs.stat('f/c.md');
	expect(file.isDir ? '' : file.uid).toBe(uid);
	expect(treeReads()).toBe(before);
	// The patched snapshot matches what the server stored.
	expect(fake.files()['f/c.md']).toBe('c');
	expect(fake.paths()).not.toContain('a.md');
});

test('a folder delete of more than 300 paths is split into chained createTree requests', async () => {
	const seed: Record<string, string> = { 'keep.md': 'k' };
	for (let index = 0; index < 400; index++) seed[`big/${index}.md`] = String(index);
	await fake.pushFromOtherDevice(seed);
	const fs = createFs();
	await listAll(fs);
	const before = fake.head;
	await fs.delete('big/');

	expect(syncCommitMessages()).toEqual(['Sync Engine: 1 change(s)']);
	expect(fake.paths()).toEqual(['keep.md']);
	const posts = fake.calls.filter(
		({ method, route }) => method === 'POST' && route === '/git/trees',
	);
	// 400 deletes plus the manifest.
	const sizes = posts.map(({ body }) => (body.tree as Array<unknown>).length);
	expect(sizes).toEqual([300, 101]);
	expect(posts[0]?.body.base_tree).toBe(fake.treeId(before ?? ''));
	expect(posts[1]?.body.base_tree).toBe(fake.createdTrees[0]);
	expect(fake.treeId(fake.head ?? '')).toBe(fake.createdTrees[1]);
});

test('three non-fast-forward attempts reject the batch with "branch kept moving"', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listAll(fs);
	let pushes = 0;
	// Every time a commit is created, another device moves the branch before the ref update.
	fake.after = async (method, route) => {
		if (method !== 'POST' || route !== '/git/commits') return;
		pushes++;
		await fake.pushFromOtherDevice({ [`other${pushes}.md`]: 'other' });
	};
	const results = await Promise.allSettled([write(fs, 'x.md', 'x'), write(fs, 'y.md', 'y')]);
	for (const result of results) {
		expect(result.status).toBe('rejected');
		expect(result.status === 'rejected' && String(result.reason)).toContain(
			'GitHub branch kept moving; try again',
		);
	}
	expect(fake.count('PATCH /git/refs/heads/main')).toBe(3);
	expect(fake.count('POST /git/commits')).toBe(3);
	// The branch holds the other device's commits and none of ours.
	expect(fake.paths()).toEqual(['a.md', 'other1.md', 'other2.md', 'other3.md']);
});

test('a GET cache that honours max-age=60, as Obsidian does, never hides the ref', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	// Caches every GET by its exact URL, ignoring request headers, like a worst-case HTTP cache.
	const cache = new Map<string, Awaited<ReturnType<Request>>>();
	const cached: Request = async (url, params) => {
		if ((params?.method ?? 'GET') !== 'GET') return fake.request(url, params);
		const hit = cache.get(url);
		if (hit) return hit;
		const response = await fake.request(url, params);
		cache.set(url, response);
		return response;
	};
	const fs = createFs(cached);
	await listAll(fs);
	await write(fs, 'one.md', '1');
	await write(fs, 'two.md', '2');
	await write(fs, 'three.md', '3');
	expect(syncCommitMessages()).toHaveLength(3);
	expect(fake.count('PATCH /git/refs/heads/main')).toBe(3);
	// A later sync lists the newest tree, not the one cached before these commits.
	expect((await listKeys(createFs(cached))).toSorted()).toEqual([
		'a.md',
		'one.md',
		'three.md',
		'two.md',
	]);
});

test('a 422 other than a non-fast-forward fails the batch at once', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listAll(fs);
	fake.failNext('PATCH /git/refs/heads/main', 422);
	await expect(write(fs, 'x.md', 'x')).rejects.toThrow('Simulated status 422');
	expect(fake.count('PATCH /git/refs/heads/main')).toBe(1);
	expect(fake.count('POST /git/commits')).toBe(1);
});

test('F5: a 422 answered for an update that landed is a success at the retry start', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	await listAll(fs);
	fake.failNext('PATCH /git/refs/heads/main', 422, { afterApply: true });
	const uid = await write(fs, 'x.md', 'x');
	expect(uid).toBe(fake.treeOf(fake.head ?? '').get('x.md') ?? '');
	// The second attempt saw its own commit at the head, so it neither rebuilt nor updated again.
	expect(fake.count('POST /git/trees')).toBe(1);
	expect(fake.count('POST /git/commits')).toBe(1);
	expect(fake.count('PATCH /git/refs/heads/main')).toBe(1);
	expect(fake.files()['x.md']).toBe('x');
});

test('F6: a request rejected by the core mid-commit rejects the batch and leaves the ref', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const head = fake.head;
	let cancelOn: string | undefined;
	const request: Request = (url, params) => {
		if (cancelOn && url.endsWith(cancelOn))
			return Promise.reject(new Error('Request cancelled'));
		return fake.request(url, params);
	};
	const fs = createFs(request);
	await listAll(fs);

	for (const route of ['/git/commits', '/git/refs/heads/main']) {
		cancelOn = route;
		const results = await Promise.allSettled([write(fs, 'x.md', 'x'), fs.mkdir('d/')]);
		for (const result of results) {
			expect(result.status).toBe('rejected');
			expect(result.status === 'rejected' && String(result.reason)).toContain(
				'Request cancelled',
			);
		}
		expect(fake.head).toBe(head);
	}
	// The next sync plans again from the listing and succeeds.
	cancelOn = undefined;
	await listAll(fs);
	await write(fs, 'x.md', 'x');
	expect(fake.files()['x.md']).toBe('x');
});

test('NFD paths in mutations go through nested trees to the original path', async () => {
	const nfd = 'Café';
	const nfc = 'Café';
	await fake.pushFromOtherDevice({
		[`${nfd}/deep/a.md`]: 'a',
		[`${nfd}/b.md`]: 'b',
		'plain/c.md': 'c',
	});
	const fs = createFs();
	expect(await listKeys(fs)).toEqual([
		`${nfc}/`,
		`${nfc}/b.md`,
		`${nfc}/deep/`,
		`${nfc}/deep/a.md`,
		'plain/',
		'plain/c.md',
	]);
	const rootFolders = () =>
		(fake.levels.get(fake.treeId(fake.head ?? '')) ?? [])
			.filter(({ type, path }) => type === 'tree' && path !== '.sync-engine-github')
			.map(({ path }) => path);

	// A write under the NFC key joins the NFD folder at depth instead of creating an NFC twin.
	await write(fs, `${nfc}/deep/new.md`, 'new');
	expect(fake.paths()).toEqual([
		`${nfd}/b.md`,
		`${nfd}/deep/a.md`,
		`${nfd}/deep/new.md`,
		'plain/c.md',
	]);
	expect(rootFolders()).toEqual([nfd, 'plain']);

	// A delete by NFC key removes the original path.
	await fs.delete(`${nfc}/deep/a.md`);
	expect(fake.paths()).toEqual([`${nfd}/b.md`, `${nfd}/deep/new.md`, 'plain/c.md']);

	// A folder move maps the NFC source back to the original folder.
	await fs.move(`${nfc}/deep/`, 'moved/deep/');
	expect(fake.paths()).toEqual([`${nfd}/b.md`, 'moved/deep/new.md', 'plain/c.md']);

	await fs.delete(`${nfc}/`);
	expect(fake.paths()).toEqual(['moved/deep/new.md', 'plain/c.md']);
	expect(rootFolders()).toEqual(['moved', 'plain']);
});

test('a truncated recursive tree lists the same and commits through the walk', async () => {
	await fake.pushFromOtherDevice({
		'.sync-engine-github/manifest.json': '{"version":1,"files":{},"folders":[]}',
		'a/b/c.md': 'c',
		'a/b/e/f.md': 'f',
		'a/d.md': 'd',
		'top.md': 't',
	});
	const expected = await listKeys(createFs());
	expect(expected).toEqual([
		'a/',
		'a/b/',
		'a/b/c.md',
		'a/b/e/',
		'a/b/e/f.md',
		'a/d.md',
		'top.md',
	]);

	fake.truncateTrees(true);
	fake.requestLog.length = 0;
	const fs = createFs();
	expect(await listKeys(fs)).toEqual(expected);
	// One walk request per tree: the root, `a`, `a/b`, `a/b/e` and the reserved folder.
	const walked = fake.requestLog.filter(
		(entry) => entry.startsWith('GET /git/trees/') && !entry.includes('recursive'),
	);
	expect(walked).toHaveLength(5);

	// The commit reads the new tree with the same walk, so uids still match the server.
	const uid = await write(fs, 'a/b/new.md', 'new');
	expect(uid).toBe(fake.treeOf(fake.head ?? '').get('a/b/new.md') ?? '');
	expect(await listKeys(createFs())).toEqual([
		'a/',
		'a/b/',
		'a/b/c.md',
		'a/b/e/',
		'a/b/e/f.md',
		'a/b/new.md',
		'a/d.md',
		'top.md',
	]);
});

test('an empty repository is initialized once, then the first write commits on it', async () => {
	await fake.pushFromOtherDevice({ 'gone.md': 'x' });
	fake.emptyRepo();
	const fs = createFs();
	const uid = await write(fs, 'first.md', 'first');
	expect(fake.puts).toHaveLength(1);
	expect(fake.puts[0]?.path).toBe('.sync-engine-github/manifest.json');
	expect(fake.count('POST /git/commits')).toBe(1);
	expect(fake.paths()).toEqual(['first.md']);
	expect(uid).toBe(fake.treeOf(fake.head ?? '').get('first.md') ?? '');
	expect(fake.manifest().files['first.md']).toBeDefined();
});

test('failNext: an API error keeps its status, a network error is not cached', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs();
	fake.failNext('GET /git/ref', 500);
	const error = await listAll(fs).catch((error_: unknown) => error_);
	expect(getStatus(error)).toBe(500);
	fake.failNext('GET /git/commits', 'network');
	await expect(listAll(fs)).rejects.toThrow('Network error');
	expect(await listKeys(fs)).toEqual(['a.md']);
});

function limitedRequest(options?: Parameters<typeof githubRateLimitMiddleware>[1]) {
	const url = `${BASE}/git/ref/heads/main`;
	const request = githubRateLimitMiddleware(fake.request, options);
	return { call: () => request(url, { throw: false }) };
}

/** Replaces `setTimeout` so a wait returns at once; the requested delays are recorded. */
function recordWaits() {
	const delays: Array<number> = [];
	const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((
		handler: () => void,
		delay?: number,
	) => {
		delays.push(delay ?? 0);
		handler();
		return 0;
	}) as never);
	return { delays, restore: () => spy.mockRestore() };
}

test('rate limit: a 403 with retry-after of 1 s is waited out and the 200 is returned', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	fake.failNext('GET /git/ref', 403, { headers: { 'retry-after': '1' } });
	const start = performance.now();
	const response = await limitedRequest().call();
	const elapsed = performance.now() - start;
	expect(response.status).toBe(200);
	expect(elapsed).toBeGreaterThanOrEqual(900);
	expect(elapsed).toBeLessThan(2500);
	expect(fake.count('GET /git/ref')).toBe(2);
});

test('rate limit: three limited responses give up after two waits, beyond the core retry', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	fake.failNext('GET /git/ref', 403, { headers: { 'retry-after': '1' }, times: 3 });
	const waits = recordWaits();
	const messages: Array<string> = [];
	try {
		const response = await limitedRequest({ log: (message) => messages.push(message) }).call();
		expect(response.status).toBe(429);
		// Above 180 s, so the core retry returns the 429 instead of starting the waits again.
		expect(response.headers['retry-after']).toBe('181');
		expect(waits.delays).toEqual([1000, 1000]);
		expect(fake.count('GET /git/ref')).toBe(3);
		expect(messages).toEqual([
			'GitHub rate limit on GET /repos/octo/notes/git/ref/heads/main: waiting 1 s (1/2).',
			'GitHub rate limit on GET /repos/octo/notes/git/ref/heads/main: waiting 1 s (2/2).',
			'GitHub rate limit on GET /repos/octo/notes/git/ref/heads/main: still limited after 2 waits, try again in 1 s.',
		]);
	} finally {
		waits.restore();
	}
});

test('rate limit: a cancelled wait gives up at once', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	fake.failNext('GET /git/ref', 403, { headers: { 'retry-after': '30' } });
	const aborters = new Set<() => void>();
	const start = performance.now();
	const pending = limitedRequest({ waits: aborters }).call();
	while (!aborters.size) await sleep(5);
	for (const abort of aborters) abort();
	const response = await pending;
	expect(performance.now() - start).toBeLessThan(1000);
	expect(response.status).toBe(429);
	expect(response.headers['retry-after']).toBe('181');
	expect(aborters.size).toBe(0);
	expect(fake.count('GET /git/ref')).toBe(1);
});

test('rate limit: retry-after of 600 s gives a 429 at once, without waiting', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	fake.failNext('GET /git/ref', 403, { headers: { 'retry-after': '600' } });
	const waits = recordWaits();
	try {
		const response = await limitedRequest().call();
		expect(response.status).toBe(429);
		expect(response.headers['retry-after']).toBe('600');
		expect(waits.delays).toEqual([]);
		expect(fake.count('GET /git/ref')).toBe(1);
	} finally {
		waits.restore();
	}
});

test('rate limit: a 403 without rate limit headers stays unchanged', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	fake.failNext('GET /git/ref', 403);
	const waits = recordWaits();
	try {
		const response = await limitedRequest().call();
		expect(response.status).toBe(403);
		expect(response.headers['retry-after']).toBeUndefined();
		expect(waits.delays).toEqual([]);
		expect(fake.count('GET /git/ref')).toBe(1);
	} finally {
		waits.restore();
	}
});

test('rate limit: an exhausted quota waits until the reset time', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const reset = String(Math.floor(Date.now() / 1000) + 2);
	fake.failNext('GET /git/ref', 429, {
		headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset },
	});
	const waits = recordWaits();
	try {
		const response = await limitedRequest().call();
		expect(response.status).toBe(200);
		expect(waits.delays).toHaveLength(1);
		expect(waits.delays[0]).toBeGreaterThanOrEqual(1000);
		expect(waits.delays[0]).toBeLessThanOrEqual(3000);
	} finally {
		waits.restore();
	}
});

test('rate limit: a secondary limit during a commit is waited out and the write still lands', async () => {
	await fake.pushFromOtherDevice({ 'a.md': 'a' });
	const fs = createFs(githubRateLimitMiddleware(fake.request));
	await listAll(fs);
	fake.secondaryLimitOnce(1);
	const start = performance.now();
	const uid = await write(fs, 'x.md', 'x');
	expect(performance.now() - start).toBeGreaterThanOrEqual(900);
	expect(uid).toBe(fake.treeOf(fake.head ?? '').get('x.md') ?? '');
	// The limited request was repeated, and the batch made a single commit.
	expect(fake.count('POST /git/trees')).toBe(2);
	expect(fake.count('POST /git/commits')).toBe(1);
});

test('two devices: the later committer of one file is rejected and the earlier content stays', async () => {
	await fake.pushFromOtherDevice({ 'seed.md': 'seed' });
	const deviceA = createFs();
	const deviceB = createFs();
	await write(deviceA, 'note.md', 'v1 from A');

	const listed = await deviceB.list('/', () => 'advance');
	const note = listed.find(({ key }) => key === 'note.md');
	if (!note || note.isDir) throw new Error('Expected note.md in the listing of B');
	expect(decoder.decode(await deviceB.read('note.md', note))).toBe('v1 from A');
	await write(deviceB, 'note.md', 'v2 from B');

	// A still holds the SHA of its own v1, but the branch has B's v2 now.
	const commits = fake.count('POST /git/commits');
	const [conflict, unrelated] = await Promise.allSettled([
		write(deviceA, 'note.md', 'v2 from A'),
		write(deviceA, 'only-a.md', 'only A'),
	]);
	expect(conflict.status).toBe('rejected');
	expect(conflict.status === 'rejected' && String(conflict.reason)).toContain(
		'Remote changed since listing: note.md',
	);
	expect(unrelated.status).toBe('fulfilled');
	expect(fake.count('POST /git/commits')).toBe(commits + 1);
	expect(fake.files()['note.md']).toBe('v2 from B');
	expect(fake.files()['only-a.md']).toBe('only A');

	// After listing again, A sees B's edit and can edit on top of it.
	await listAll(deviceA);
	await write(deviceA, 'note.md', 'v3 from A');
	expect(fake.files()['note.md']).toBe('v3 from A');
	expect(fake.paths()).toEqual(['note.md', 'only-a.md', 'seed.md']);
});
