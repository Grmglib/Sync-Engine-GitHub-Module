import FakeGitHub from './fake-github';
// The typed lint pass does not see that `expect(...).rejects` assertions are thenable.
// oxlint-disable typescript/await-thenable
import GitHubFs from '@/github/fs';
import GitHub from '@/index';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import type {
	FsWrapperEntry,
	RemoteFsEntry,
	RemoteRequestMiddlewareEntry,
	Request,
	RequestParam,
} from '@hesprs/sync-engine-sdk';
import type { Mock } from 'bun:test';

type Handler = (url: string, params?: RequestParam) => { status: number; body?: unknown };

const BASE = 'https://api.github.com/repos/octo/notes';
const strings: Record<string, string> = {
	asymmetricStorageUnsupported: 'asymmetric-storage-unsupported',
	branchNotFound: 'branch-not-found',
	github: 'GitHub',
	invalidToken: 'invalid-token',
	noWriteAccess: 'no-write',
	pleaseConfigureAccount: 'configure',
	repoNotFound: 'repo-not-found',
};

let remoteFs: RemoteFsEntry;
let middlewares: Array<RemoteRequestMiddlewareEntry>;
let wrappers: Array<FsWrapperEntry>;
let secret: string | undefined;
let cleanupCalls: number;
let warn: Mock<typeof console.warn>;

function createModule(remote: string) {
	middlewares = [];
	wrappers = [];
	cleanupCalls = 0;
	const track = () => () => {
		cleanupCalls++;
	};
	const module = new GitHub({
		// oxlint-disable-next-line unicorn/no-null
		app: { secretStorage: { getSecret: () => secret ?? null } },
		registerI18n: () => {},
		registerRemoteFs: (_id: string, entry: RemoteFsEntry) => {
			remoteFs = entry;
			return track();
		},
		registerRemoteFsWrapper: (entry: FsWrapperEntry) => {
			wrappers.push(entry);
			return track();
		},
		registerRemoteRequestMiddleware: (entry: RemoteRequestMiddlewareEntry) => {
			middlewares.push(entry);
			return track();
		},
		registerSetting: () => track(),
		saveSettings: async () => {},
		settings: { remoteFs: remote },
		translate: (key: string) => strings[key],
	} as never);
	module.settings = { remoteFs: remote } as never;
	return module;
}

function configure(module: GitHub) {
	Object.assign(module.moduleSettings, { owner: 'octo', repo: 'notes', token: 'my-secret' });
}

function request(handler: Handler): Request {
	return testKit.request((url, params) => {
		const { status, body } = handler(url, params);
		return { json: () => body ?? {}, status };
	}).request;
}

beforeEach(() => {
	secret = 'ghp_token';
	warn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	setSystemTime();
	warn.mockRestore();
});

test('middlewares are skipped when another backend is selected', () => {
	const module = createModule('webdav');
	configure(module);
	module.start();
	const fake = (() => {}) as never;
	expect(middlewares.map(({ priority }) => priority)).toEqual([307, 309]);
	for (const { apply } of middlewares) expect(apply(fake)).toBeUndefined();
});

test.each([
	[undefined, 'Desktop', 'Sync Engine: Desktop - 2 change(s) - 2026-11-09 00:05:07'],
	['Backup: {device} - {changes} change(s)', 'Desktop', 'Backup: Desktop - 2 change(s)'],
	[
		'Backup: {device} / {device} - {changes} / {changes}',
		'Phone',
		'Backup: Phone / Phone - 2 / 2',
	],
	['Backup: {device} {unknown}', '$& {changes}', 'Backup: $& {changes} {unknown}'],
	['Backup: {device}', '', 'Backup:'],
	['   ', 'Desktop', 'Sync Engine: Desktop - 2 change(s) - 2026-11-09 00:05:07'],
	['{device}', '   ', 'Sync Engine:  - 2 change(s) - 2026-11-09 00:05:07'],
	['{date}', '', '2026-11-09'],
	['{time}', '', '00:05:07'],
	[
		'{device}: {date} {time} / {date} {time} - {changes}',
		'Desktop',
		'Desktop: 2026-11-09 00:05:07 / 2026-11-09 00:05:07 - 2',
	],
])('configured commit message %s uses device %s', async (commitMessage, deviceName, expected) => {
	setSystemTime(new Date(2026, 10, 9, 0, 5, 7));
	const module = createModule('github');
	configure(module);
	expect(module.moduleSettings.commitMessage).toBe(
		'Sync Engine: {device} - {changes} change(s) - {date} {time}',
	);
	Object.assign(module.moduleSettings, { commitMessage, deviceName });
	module.start();
	const fake = new FakeGitHub();
	await fake.pushFromOtherDevice({ 'existing.md': 'old' });
	try {
		const fs = remoteFs.instantiate(fake.request);
		await Promise.all(
			['a.md', 'b.md'].map((key) =>
				fs.write(key, new TextEncoder().encode('new'), testKit.file(key)),
			),
		);
		expect(fake.count('POST /git/commits')).toBe(1);
		expect(fake.commits.get(fake.head ?? '')?.message).toBe(expected);
	} finally {
		module.dispose();
	}
});

test('middlewares wrap the request when github is selected', () => {
	const module = createModule('github');
	configure(module);
	module.start();
	const fake = (() => {}) as never;
	for (const { apply } of middlewares) expect(typeof apply(fake)).toBe('function');
});

test('the auth middleware never builds a request without a token', () => {
	const module = createModule('github');
	configure(module);
	module.start();
	secret = undefined;
	expect(() => middlewares[0]?.apply((() => {}) as never)).toThrow('configure');
	secret = 'x';
	module.moduleSettings.token = '';
	expect(() => middlewares[0]?.apply((() => {}) as never)).toThrow('configure');
});

test('the guard throws when owner, repo or token is missing', () => {
	for (const field of ['owner', 'repo', 'token'] as const) {
		const module = createModule('github');
		configure(module);
		module.moduleSettings[field] = '';
		module.start();
		expect(() => remoteFs.instantiate(request(() => ({ status: 200 })))).toThrow('configure');
		expect(() => remoteFs.checkConnection(request(() => ({ status: 200 })))).toThrow(
			'configure',
		);
	}
});

test('asymmetric storage blocks connection checks and I/O but permits migration namespace checks', async () => {
	const module = createModule('github');
	configure(module);
	module.start();
	module.settings.asymmetricStorage = true;
	let requests = 0;
	const remoteRequest = request(() => {
		requests++;
		return { status: 200 };
	});
	expect(() => remoteFs.checkConnection(remoteRequest)).toThrow('asymmetric-storage-unsupported');
	const fs = remoteFs.instantiate(remoteRequest);
	expect(fs.getUid()).toBe('github~octo/notes~main');
	await expect(fs.list('/', () => 'advance')).rejects.toThrow('asymmetric-storage-unsupported');
	await expect(fs.write('a.md', new Uint8Array([1]), testKit.file('a.md'))).rejects.toThrow(
		'asymmetric-storage-unsupported',
	);
	expect(requests).toBe(0);
	module.dispose();
});

test('the compatibility check observes settings changed after the fs was created', async () => {
	const module = createModule('github');
	configure(module);
	module.start();
	let requests = 0;
	const fs = remoteFs.instantiate(
		request(() => {
			requests++;
			return { status: 401 };
		}),
	);
	module.settings.asymmetricStorage = true;
	await expect(fs.exists('a.md')).rejects.toThrow('asymmetric-storage-unsupported');
	expect(requests).toBe(0);
	module.settings.asymmetricStorage = false;
	await expect(fs.exists('a.md')).rejects.toThrow('HTTP 401');
	expect(requests).toBe(1);
	module.dispose();
});

function check(handler: Handler) {
	const module = createModule('github');
	configure(module);
	module.start();
	return remoteFs.checkConnection(request(handler));
}

function repoAndRef(repo: { status: number; body?: unknown }, ref: { status: number }): Handler {
	return (url) => (url === BASE ? repo : ref);
}

test('checkConnection maps 401 and 404 of the repository', async () => {
	expect(((await check(() => ({ status: 401 }))) as Error).message).toBe('invalid-token');
	expect(((await check(() => ({ status: 404 }))) as Error).message).toBe('repo-not-found');
});

test('checkConnection rejects a token without push access', async () => {
	const handler = repoAndRef(
		{ body: { permissions: { push: false }, size: 5 }, status: 200 },
		{ status: 200 },
	);
	expect(((await check(handler)) as Error).message).toBe('no-write');
});

test('checkConnection accepts an existing branch', async () => {
	const handler: Handler = (url) =>
		url === BASE
			? { body: { permissions: { push: true }, size: 5 }, status: 200 }
			: { body: { object: { sha: 'abc' } }, status: 200 };
	expect(await check(handler)).toBeUndefined();
});

test('checkConnection accepts a missing branch of an empty repository', async () => {
	const handler = repoAndRef(
		{ body: { permissions: { push: true }, size: 0 }, status: 200 },
		{ status: 409 },
	);
	expect(await check(handler)).toBeUndefined();
});

test('checkConnection rejects a missing branch of a non-empty repository', async () => {
	const handler = repoAndRef(
		{ body: { permissions: { push: true }, size: 7 }, status: 200 },
		{ status: 404 },
	);
	expect(((await check(handler)) as Error).message).toBe('branch-not-found');
});

test('checkConnection returns other failures as errors instead of throwing', async () => {
	const result = await check(() => ({ status: 500 }));
	expect(result).toBeInstanceOf(Error);
});

test('the fs wrapper only applies to GitHubFs', () => {
	const module = createModule('github');
	configure(module);
	module.start();
	expect(wrappers.map(({ priority }) => priority)).toEqual([6338]);
	expect(wrappers[0]?.apply({} as never)).toBeUndefined();
});

test('dispose runs the cleanups and disposes the live fs instances', () => {
	const module = createModule('github');
	configure(module);
	module.start();
	const dispose = spyOn(GitHubFs.prototype, 'dispose').mockImplementation(() => {});
	try {
		const first = remoteFs.instantiate(request(() => ({ status: 200 })));
		const second = remoteFs.instantiate(request(() => ({ status: 200 })));
		module.dispose();
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(first).toBeInstanceOf(GitHubFs);
		expect(second).toBeInstanceOf(GitHubFs);
		expect(cleanupCalls).toBe(6);
		module.dispose();
		expect(dispose).toHaveBeenCalledTimes(2);
	} finally {
		dispose.mockRestore();
	}
});
