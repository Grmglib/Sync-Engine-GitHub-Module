// Facts of the GitHub REST API that the plan marks (L), checked against a real throwaway repository.
//
// The test is skipped unless both environment variables are set:
//   GITHUB_TEST_TOKEN  a fine-grained token limited to the throwaway repository (Contents: read and write)
//   GITHUB_TEST_REPO   `owner/repo` of that repository
//
// It only talks to GITHUB_TEST_REPO and writes only to a branch it creates itself
// (`sync-engine-live-test-<timestamp>`), never to the default branch. The branch is deleted at the end.
// Findings are written to `test-results/live-github.json`.
//
// The typed lint pass does not see that `expect(...).rejects` assertions are thenable.
// oxlint-disable typescript/await-thenable
import GitHubApi from '@/github/api';
import gitBlobSha from '@/github/sha';
import { encodeBase64 } from '@/shared/binary';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { TreeEntry } from '@/github/api';
import type { Binary, Request } from '@hesprs/sync-engine-sdk';

const token = process.env.GITHUB_TEST_TOKEN;
const slug = process.env.GITHUB_TEST_REPO;
const enabled = Boolean(token && slug);

const encoder = new TextEncoder();
const inlineDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const TEN_MB = 10 * 1024 ** 2;
const REPORT = `${import.meta.dir}/../test-results/live-github.json`;

type Live = {
	api: GitHubApi;
	request: Request;
	base: string;
	branch: string;
	defaultBranch: string;
	/** The commit the test branch points to; every test moves it forward. */
	head: string;
};

/**
 * A `Request` on `fetch`, mapped to the `RequestResponse` shape and honouring `throw: false`. It
 * refuses any URL outside the one throwaway repository.
 */
function createRequest(authToken: string, base: string): Request {
	return async (url, params = {}) => {
		if (url !== base && !url.startsWith(`${base}/`))
			throw new Error(`Refusing a request outside ${base}: ${url}`);
		const headers = new Headers({
			Accept: 'application/vnd.github+json',
			Authorization: `Bearer ${authToken}`,
			'X-GitHub-Api-Version': '2022-11-28',
		});
		for (const [name, value] of Object.entries(params.headers ?? {})) headers.set(name, value);
		if (params.contentType) headers.set('Content-Type', params.contentType);
		const response = await fetch(url, {
			body: params.body,
			headers,
			method: params.method ?? 'GET',
		});
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (response.status >= 400 && params.throw !== false)
			throw new Error(`Request failed, status ${response.status}`);
		const text = () => new TextDecoder().decode(bytes);
		return {
			bytes: () => bytes,
			headers: Object.fromEntries(response.headers),
			json: () => JSON.parse(text()) as never,
			status: response.status,
			text,
		};
	};
}

function sameBytes(a: Binary, b: Binary) {
	return a.byteLength === b.byteLength && a.every((value, index) => value === b[index]);
}

function randomBytes(length: number): Binary {
	const bytes = new Uint8Array(length);
	// `getRandomValues` accepts at most 65536 bytes per call.
	for (let offset = 0; offset < length; offset += 65_536)
		crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + 65_536, length)));
	return bytes;
}

describe.skipIf(!enabled)('live GitHub API facts', () => {
	const findings: Record<string, unknown> = { startedAt: new Date().toISOString() };
	let state: Live | undefined;
	/** Results of the empty-repository checks, or why they were skipped. */
	let emptyChecks: Record<string, unknown> | undefined;

	function live(): Live {
		if (!state) throw new Error('The live test setup did not finish');
		return state;
	}

	async function raw(method: string, path: string, body?: unknown) {
		const { request, base } = live();
		return request(`${base}${path}`, {
			body: body === undefined ? undefined : JSON.stringify(body),
			contentType: body === undefined ? undefined : 'application/json',
			method,
			throw: false,
		});
	}

	/** Commits `tree` on top of the test branch and fast-forwards the branch to it. */
	async function advance(message: string, tree: string) {
		const current = live();
		const commit = await current.api.createCommit(message, tree, [current.head]);
		expect(await current.api.updateRef(current.branch, commit.sha)).toBe('ok');
		current.head = commit.sha;
		return commit;
	}

	beforeAll(async () => {
		const parts = /^(?<owner>[\w.-]+)\/(?<repo>[\w.-]+)$/u.exec(slug ?? '');
		if (!parts || !token) throw new Error('GITHUB_TEST_REPO must look like owner/repo');
		const { owner = '', repo = '' } = parts.groups ?? {};
		const base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
		const request = createRequest(token, base);
		const api = new GitHubApi({ owner, repo, request });
		const info = await api.getRepo();
		const defaultBranch = info.default_branch;
		const branch = `sync-engine-live-test-${Date.now()}`;
		if (branch === defaultBranch)
			throw new Error('The test branch must not be the default branch');
		findings.repo = { defaultBranch, push: info.permissions?.push, size: info.size };
		findings.branch = branch;

		const refUrl = `${base}/git/ref/heads/${encodeURIComponent(defaultBranch)}`;
		const refRead = await request(refUrl, { throw: false });
		let head: string;
		if (refRead.status === 200) {
			head = refRead.json<{ object: { sha: string } }>().object.sha;
			const created = await request(`${base}/git/refs`, {
				body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: head }),
				contentType: 'application/json',
				method: 'POST',
				throw: false,
			});
			if (created.status !== 201)
				throw new Error(`Could not create the test branch: ${created.status}`);
			emptyChecks = {
				skipped: 'the repository is not empty, so the 409 answers cannot be observed',
			};
		} else if (refRead.status === 409) {
			// An empty repository: observe the 409 answers, then create the first commit on the test branch.
			const blob = await request(`${base}/git/blobs`, {
				body: JSON.stringify({ content: 'x', encoding: 'utf8' }),
				contentType: 'application/json',
				method: 'POST',
				throw: false,
			});
			emptyChecks = { createBlobStatus: blob.status, getRefStatus: refRead.status };
			const init = await api.putContents(
				'live-test/init.txt',
				encodeBase64(encoder.encode('init\n')),
				'Sync Engine live test: initialize',
				branch,
			);
			head = init.commit.sha;
			findings.emptyRepoInit = { commit: head, viaContentsApiOnBranch: branch };
		} else throw new Error(`Cannot read the default branch: status ${refRead.status}`);
		state = { api, base, branch, defaultBranch, head, request };
	}, 60_000);

	afterAll(async () => {
		// Only the branch this run created is ever deleted.
		if (state?.branch.startsWith('sync-engine-live-test-'))
			try {
				const deleted = await raw('DELETE', `/git/refs/heads/${state.branch}`);
				findings.branchCleanup = { status: deleted.status };
			} catch (error) {
				findings.branchCleanup = { error: String(error) };
			}
		findings.finishedAt = new Date().toISOString();
		await Bun.write(REPORT, `${JSON.stringify(findings, undefined, 2)}\n`);
	}, 60_000);

	test('(L) inline tree content keeps the git blob SHA for ASCII, accented, BOM and CRLF text', async () => {
		const { api, head } = live();
		const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('bom text\n')]);
		const samples: Record<string, Binary> = {
			accentedNfc: encoder.encode('café naïve résumé\n'),
			accentedNfd: encoder.encode('café naïve\n'),
			ascii: encoder.encode('plain ascii text\n'),
			bom,
			crlf: encoder.encode('line one\r\nline two\r\n'),
			noFinalNewline: encoder.encode('no final newline'),
		};
		// The same decoding as the module uses, so the BOM stays in the string.
		const entries: Array<TreeEntry> = Object.entries(samples).map(([name, bytes]) => ({
			content: inlineDecoder.decode(bytes),
			mode: '100644',
			path: `live-test/inline/${name}.txt`,
			type: 'blob',
		}));
		const { tree } = await api.getCommit(head);
		const created = await api.createTree(tree.sha, entries);
		const listed = await api.getTree(created.sha, true);

		const results: Record<string, unknown> = {};
		for (const [name, bytes] of Object.entries(samples)) {
			const localSha = await gitBlobSha(bytes);
			const item = listed.tree.find(({ path }) => path === `live-test/inline/${name}.txt`);
			const stored = item ? await api.getBlobRaw(item.sha) : undefined;
			results[name] = {
				bytesEqual: stored ? sameBytes(stored, bytes) : false,
				localSha,
				serverSha: item?.sha,
				shaEqual: item?.sha === localSha,
			};
		}
		findings.inlineContentSha = results;
		for (const result of Object.values(
			results as Record<string, { shaEqual: boolean; bytesEqual: boolean }>,
		)) {
			expect(result.shaEqual).toBe(true);
			expect(result.bytesEqual).toBe(true);
		}
		await advance('Sync Engine live test: inline content', created.sha);
	}, 60_000);

	test('(L) createCommit returns committer.date', async () => {
		const { api, head } = live();
		const { tree } = await api.getCommit(head);
		const commit = await advance('Sync Engine live test: commit date', tree.sha);
		const read = await api.getCommit(commit.sha);
		findings.createCommitDate = {
			fromCreate: commit.committer?.date,
			fromGet: read.committer.date,
		};
		expect(typeof commit.committer?.date).toBe('string');
		expect(Number.isFinite(Date.parse(commit.committer?.date ?? ''))).toBe(true);
		expect(commit.committer?.date).toBe(read.committer.date);
	}, 60_000);

	test('(L) a non-fast-forward updateRef answers 422', async () => {
		const { api, branch, head } = live();
		const { tree } = await api.getCommit(head);
		// Two commits on the same parent: the first moves the branch, the second is a sibling of it.
		const winner = await advance('Sync Engine live test: winner', tree.sha);
		const sibling = await api.createCommit('Sync Engine live test: sibling', tree.sha, [head]);
		const rejected = await raw('PATCH', `/git/refs/heads/${branch}`, {
			force: false,
			sha: sibling.sha,
		});
		findings.nonFastForward = {
			apiMapping: await api.updateRef(branch, sibling.sha),
			message: rejected.json<{ message?: string }>().message,
			status: rejected.status,
		};
		expect(rejected.status).toBe(422);
		expect((findings.nonFastForward as { apiMapping: string }).apiMapping).toBe(
			'not-fast-forward',
		);
		expect((await api.getRef(branch))?.object.sha).toBe(winner.sha);
	}, 60_000);

	test('(L) a raw blob read returns a 10 MB binary byte for byte', async () => {
		const { api } = live();
		const bytes = randomBytes(TEN_MB);
		const localSha = await gitBlobSha(bytes);
		const uploadStart = performance.now();
		const created = await api.createBlob(bytes);
		const uploadMs = Math.round(performance.now() - uploadStart);
		const readStart = performance.now();
		const stored = await api.getBlobRaw(created.sha);
		const readMs = Math.round(performance.now() - readStart);
		findings.rawBlob10MB = {
			bytesEqual: sameBytes(stored, bytes),
			length: stored.byteLength,
			localSha,
			readMs,
			serverSha: created.sha,
			shaEqual: created.sha === localSha,
			uploadMs,
		};
		expect(created.sha).toBe(localSha);
		expect(stored.byteLength).toBe(TEN_MB);
		expect(sameBytes(stored, bytes)).toBe(true);
	}, 180_000);

	test('(L) the Git Data endpoints answer 409 on an empty repository', () => {
		findings.emptyRepo409 = emptyChecks;
		const checks = emptyChecks ?? {};
		if ('skipped' in checks) {
			// A token limited to one repository cannot empty it, so this fact needs a fresh empty repository.
			// oxlint-disable-next-line eslint/no-console
			console.info(`live-github: empty repository check skipped, ${String(checks.skipped)}`);
			return;
		}
		expect(checks.createBlobStatus).toBe(409);
		expect([404, 409]).toContain(checks.getRefStatus as number);
	});
});
