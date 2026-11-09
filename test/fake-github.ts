import { MANIFEST_PATH } from '@/github/manifest';
import gitBlobSha from '@/github/sha';
import { decodeBase64, encodeBase64 } from '@/shared/binary';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import type { TreeItem } from '@/github/api';
import type { Binary, Request, RequestParam, StringKV } from '@hesprs/sync-engine-sdk';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Overrides = Awaited<ReturnType<Parameters<typeof testKit.request>[0]>>;

/** What a test puts at a path: text, bytes, or an explicit git mode and type (symlink, submodule). */
export type FileSpec =
	| string
	| Binary
	| { mode: string; type?: 'blob' | 'commit'; content?: string };

/** A change for `pushFromOtherDevice`; `undefined` deletes the path. */
export type FileChange = FileSpec | undefined;

type FlatEntry = { sha: string; mode: string; type: 'blob' | 'commit' };
type Commit = { tree: string; parents: Array<string>; message: string; date: string };
type Hook = (method: string, route: string) => unknown;
type Failure = {
	match: string;
	status: number | 'network';
	afterApply: boolean;
	headers: StringKV;
	times: number;
};

export type FailureOptions = {
	/** How many matching requests fail; 1 by default. */
	times?: number;
	/** Handle the request first, then fail the response, as when the response gets lost. */
	afterApply?: boolean;
	headers?: StringKV;
};

export type RecordedCall = { method: string; route: string; body: Record<string, unknown> };

const DEFAULT_DATE = '2024-01-01T00:00:00Z';

function failure({ status, headers }: Failure): Overrides {
	if (status === 'network') throw new Error('Network error');
	return { headers, json: () => ({ message: `Simulated status ${status}` }), status };
}

/**
 * An in-memory GitHub plugged into `testKit.request`.
 *
 * It stores real blob SHAs, nested trees, commits with dates and one branch ref, and serves exactly
 * the endpoints of `GitHubApi`. The hooks `before` and `after` let a test wait on or break a
 * request; the other hooks script the situations of the failure modes.
 */
export default class FakeGitHub {
	/** Every request as `METHOD /path?query`, relative to the repository. */
	readonly requestLog: Array<string> = [];
	/** Method, route and parsed body of every request. */
	readonly calls: Array<RecordedCall> = [];
	/** The tree SHA of every `POST /git/trees`, in order. */
	readonly createdTrees: Array<string> = [];
	/** Requests of the empty-repository `PUT /contents/{path}`. */
	readonly puts: Array<{ path: string; body: Record<string, string> }> = [];
	readonly blobs = new Map<string, Binary>();
	/** One entry per tree, with its direct children only, as `GET /git/trees/{sha}` returns them. */
	readonly levels = new Map<string, Array<TreeItem>>();
	readonly commits = new Map<string, Commit>();
	/** The branch head, or `undefined` while the repository is empty. */
	head: string | undefined;
	/** Runs before every request; it may wait, or throw to simulate a network error. */
	before?: Hook;
	/** Runs after a request was handled, before its response is returned. */
	after?: Hook;
	/** The committer date of the commits the fs creates. */
	commitDate = DEFAULT_DATE;
	/** Whether `POST /git/commits` returns the committer date, as GitHub does. */
	dateInResponse = true;
	/** Overrides the repository `size`, which is otherwise 0 until the first commit exists. */
	size: number | undefined;
	/** Whether recursive tree reads come back truncated. */
	truncate = false;
	readonly request: Request;
	private readonly base: string;
	private failures: Array<Failure> = [];
	private readonly secondaryLimits: Array<number> = [];
	private counter = 0;

	constructor(private readonly options: { owner?: string; repo?: string; branch?: string } = {}) {
		const { owner = 'octo', repo = 'notes' } = options;
		this.base = `https://api.github.com/repos/${owner}/${repo}`;
		this.request = testKit.request((url, params) => this.handle(url, params)).request;
	}

	private get branch() {
		return this.options.branch ?? 'main';
	}

	/** Commits changes on top of the head, as another device would. */
	async pushFromOtherDevice(
		changes: Record<string, FileChange>,
		message = 'other device',
		date = DEFAULT_DATE,
	): Promise<string> {
		const files = new Map(this.head ? this.flatten(this.treeId(this.head)) : []);
		for (const [path, change] of Object.entries(changes))
			if (change === undefined) files.delete(path);
			else files.set(path, await this.entryOf(path, change));
		return this.commitTree(files, message, date);
	}

	/** Replaces the whole tree with `files` in a new commit on top of the head. */
	async commit(files: Record<string, FileSpec>, date = DEFAULT_DATE): Promise<string> {
		const flat = new Map<string, FlatEntry>();
		for (const [path, spec] of Object.entries(files))
			flat.set(path, await this.entryOf(path, spec));
		return this.commitTree(flat, 'test commit', date);
	}

	/**
	 * Makes the next matching requests fail. `endpoint` is a `METHOD /route` prefix, like `PATCH
	 * /git/refs`.
	 */
	failNext(endpoint: string, status: number | 'network', options: FailureOptions = {}) {
		const { times = 1, afterApply = false, headers = {} } = options;
		this.failures.push({ afterApply, headers, match: endpoint, status, times });
	}

	/**
	 * Answers the next request that creates content with a secondary rate limit (403 and
	 * `retry-after`).
	 */
	secondaryLimitOnce(seconds = 1) {
		this.secondaryLimits.push(seconds);
	}

	truncateTrees(on = true) {
		this.truncate = on;
	}

	/** Back to a repository without any commit. */
	emptyRepo() {
		this.head = undefined;
		this.size = undefined;
		this.commits.clear();
		this.levels.clear();
		this.blobs.clear();
	}

	treeId(commit: string): string {
		return this.commits.get(commit)?.tree ?? '';
	}

	/** Path to blob SHA of every file in the tree of a commit. */
	treeOf(commit: string): Map<string, string> {
		const result = new Map<string, string>();
		for (const [path, { sha, type }] of this.flatten(this.treeId(commit)))
			if (type === 'blob') result.set(path, sha);
		return result;
	}

	/** The text of every file at the head, the manifest included. */
	files(): Record<string, string> {
		const result: Record<string, string> = {};
		for (const [path, sha] of this.treeOf(this.head ?? ''))
			result[path] = decoder.decode(this.blobs.get(sha));
		return result;
	}

	/** Every file path at the head except the manifest, sorted. */
	paths(): Array<string> {
		return Object.keys(this.files())
			.filter((path) => path !== MANIFEST_PATH)
			.sort();
	}

	manifest() {
		return JSON.parse(this.files()[MANIFEST_PATH] ?? '{}') as {
			files: Record<string, { mtime?: string; ctime?: string }>;
			folders: Array<string>;
		};
	}

	/** Number of requests whose `METHOD /path` starts with `request`. */
	count(request: string) {
		return this.requestLog.filter((entry) => entry.startsWith(request)).length;
	}

	/** Resolves when a request with this method and route reaches the fake. */
	reached(method: string, route: string) {
		const { promise, resolve } = testKit.deferred<void>();
		const previous = this.before;
		this.before = async (m, r) => {
			if (m === method && r === route) resolve();
			await previous?.(m, r);
		};
		return promise;
	}

	/** Holds ref updates until `gate` opens; `patched` resolves at the first one. */
	holdRefUpdate() {
		const gate = testKit.deferred<void>();
		const patched = this.reached('PATCH', `/git/refs/heads/${this.branch}`);
		const previous = this.before;
		this.before = async (method, route) => {
			await previous?.(method, route);
			if (method === 'PATCH') await gate.promise;
		};
		return { gate, patched };
	}

	private id(prefix: string) {
		this.counter++;
		return `${prefix}${this.counter.toString(16).padStart(8, '0')}`;
	}

	private async storeBlob(bytes: Binary) {
		const sha = await gitBlobSha(bytes);
		this.blobs.set(sha, bytes);
		return sha;
	}

	private async entryOf(path: string, spec: FileSpec): Promise<FlatEntry> {
		if (typeof spec === 'string')
			return {
				mode: '100644',
				sha: await this.storeBlob(encoder.encode(spec)),
				type: 'blob',
			};
		if (spec instanceof Uint8Array)
			return { mode: '100644', sha: await this.storeBlob(spec), type: 'blob' };
		const { mode, type = 'blob', content = '' } = spec;
		// A submodule points at a commit of another repository, so there is no blob behind it.
		const sha =
			type === 'commit'
				? await gitBlobSha(encoder.encode(`submodule ${path}`))
				: await this.storeBlob(encoder.encode(content));
		return { mode, sha, type };
	}

	/** Stores the nested trees of a flat path map and returns the root tree SHA. */
	private async storeTree(entries: Array<[string, FlatEntry]>): Promise<string> {
		const items: Array<TreeItem> = [];
		const groups = new Map<string, Array<[string, FlatEntry]>>();
		for (const [path, entry] of entries) {
			const slash = path.indexOf('/');
			if (slash === -1) {
				const size = this.blobs.get(entry.sha)?.byteLength;
				items.push({
					mode: entry.mode,
					path,
					sha: entry.sha,
					...(entry.type === 'blob' && size !== undefined ? { size } : {}),
					type: entry.type,
				});
				continue;
			}
			const dir = path.slice(0, slash);
			groups.set(dir, [...(groups.get(dir) ?? []), [path.slice(slash + 1), entry]]);
		}
		for (const [path, sub] of groups)
			items.push({ mode: '040000', path, sha: await this.storeTree(sub), type: 'tree' });
		items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		const sha = await gitBlobSha(encoder.encode(`tree ${JSON.stringify(items)}`));
		this.levels.set(sha, items);
		return sha;
	}

	private flatten(treeSha: string, prefix = ''): Map<string, FlatEntry> {
		const result = new Map<string, FlatEntry>();
		for (const { path, mode, sha, type } of this.levels.get(treeSha) ?? [])
			if (type === 'tree')
				for (const [child, entry] of this.flatten(sha, `${prefix}${path}/`))
					result.set(child, entry);
			else result.set(`${prefix}${path}`, { mode, sha, type });
		return result;
	}

	private async commitTree(files: Map<string, FlatEntry>, message: string, date: string) {
		const tree = await this.storeTree([...files]);
		const sha = this.id('c');
		this.commits.set(sha, { date, message, parents: this.head ? [this.head] : [], tree });
		this.head = sha;
		return sha;
	}

	/** Whether `ancestor` is `commit` or one of its ancestors. */
	private isAncestor(ancestor: string, commit: string): boolean {
		const seen = new Set<string>();
		const todo = [commit];
		for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
			if (next === ancestor) return true;
			if (seen.has(next)) continue;
			seen.add(next);
			todo.push(...(this.commits.get(next)?.parents ?? []));
		}
		return false;
	}

	private takeFailure(method: string, route: string, afterApply: boolean) {
		const found = this.failures.find(
			(item) => item.afterApply === afterApply && `${method} ${route}`.startsWith(item.match),
		);
		if (!found) return;
		found.times--;
		this.failures = this.failures.filter(({ times }) => times > 0);
		return found;
	}

	private async handle(url: string, params: RequestParam): Promise<Overrides> {
		if (!url.startsWith(this.base)) throw new Error(`Unexpected URL ${url}`);
		const method = params.method ?? 'GET';
		const path = url.slice(this.base.length);
		this.requestLog.push(`${method} ${path}`);
		const [route = '', query] = path.split('?');
		const body = (params.body ? JSON.parse(params.body as string) : {}) as Record<
			string,
			unknown
		>;
		this.calls.push({ body, method, route });
		await this.before?.(method, route);
		const early = this.takeFailure(method, route, false);
		if (early) return failure(early);
		const limit = method === 'GET' ? undefined : this.secondaryLimits.shift();
		if (limit !== undefined)
			return {
				headers: { 'retry-after': String(limit) },
				json: () => ({
					documentation_url: 'https://docs.github.com/rest/rate-limit',
					message: 'You have exceeded a secondary rate limit.',
				}),
				status: 403,
			};
		const response = await this.respond({ body, method, params, query, route });
		await this.after?.(method, route);
		const late = this.takeFailure(method, route, true);
		return late ? failure(late) : response;
	}

	private async respond(request: {
		method: string;
		route: string;
		query: string | undefined;
		params: RequestParam;
		body: Record<string, unknown>;
	}): Promise<Overrides> {
		const { method, route, query, params, body } = request;
		const missing = { json: () => ({ message: 'Not Found' }), status: 404 };
		const empty = { json: () => ({ message: 'Git Repository is empty.' }), status: 409 };
		const invalid = (message: string) => ({ json: () => ({ message }), status: 422 });
		const { branch } = this;
		const decoded = decodeURIComponent(route);
		const sha = route.split('/').pop() ?? '';
		const size = this.size ?? (this.commits.size ? 1 : 0);

		if (route === '')
			return { json: () => ({ default_branch: branch, permissions: { push: true }, size }) };
		if (decoded === `/git/ref/heads/${branch}`) {
			const { head } = this;
			if (head) return { json: () => ({ object: { sha: head } }) };
			return size === 0 ? empty : missing;
		}
		if (decoded.startsWith('/contents/') && method === 'PUT')
			return this.putContents(decoded.slice('/contents/'.length), body);
		// The Git Data endpoints answer 409 until the first commit exists.
		if (!this.commits.size) return empty;

		if (route.startsWith('/git/commits/') && method === 'GET') {
			const commit = this.commits.get(sha);
			if (!commit) return missing;
			return {
				json: () => ({
					committer: { date: commit.date },
					parents: commit.parents.map((parent) => ({ sha: parent })),
					sha,
					tree: { sha: commit.tree },
				}),
			};
		}
		if (route.startsWith('/git/trees/') && method === 'GET') {
			const items = this.levels.get(sha);
			if (!items) return missing;
			if (query !== 'recursive=1')
				return { json: () => ({ sha, tree: items, truncated: false }) };
			const flat = this.recursiveItems(sha);
			return {
				json: () =>
					this.truncate
						? { sha, tree: flat.slice(0, 1), truncated: true }
						: { sha, tree: flat, truncated: false },
			};
		}
		if (route.startsWith('/git/blobs/') && method === 'GET') {
			const blob = this.blobs.get(sha);
			if (!blob) return missing;
			const accept = Object.entries(params.headers ?? {}).find(
				([name]) => name.toLowerCase() === 'accept',
			)?.[1];
			if (accept?.includes('raw')) return { bytes: () => blob };
			// Without the raw media type, GitHub answers with JSON and base64 content.
			const json = {
				content: encodeBase64(blob),
				encoding: 'base64',
				sha,
				size: blob.byteLength,
			};
			return { bytes: () => encoder.encode(JSON.stringify(json)), json: () => json };
		}
		if (route === '/git/blobs' && method === 'POST') {
			const created = await this.storeBlob(decodeBase64(body.content as string));
			return { json: () => ({ sha: created }), status: 201 };
		}
		if (route === '/git/trees' && method === 'POST') return this.postTree(body);
		if (route === '/git/commits' && method === 'POST') {
			const parents = body.parents as Array<string>;
			if (!this.levels.has(body.tree as string) || parents.some((p) => !this.commits.has(p)))
				return invalid('Tree or parent does not exist');
			const commit = this.id('c');
			const date = this.commitDate;
			this.commits.set(commit, {
				date,
				message: body.message as string,
				parents,
				tree: body.tree as string,
			});
			const committer = this.dateInResponse ? { committer: { date } } : {};
			return { json: () => ({ sha: commit, ...committer }), status: 201 };
		}
		if (decoded === `/git/refs/heads/${branch}` && method === 'PATCH') {
			const target = body.sha as string;
			// Checked and applied in one step, so two concurrent updates cannot both win.
			if (!this.commits.has(target)) return invalid('Object does not exist');
			if (body.force !== true && this.head && !this.isAncestor(this.head, target))
				return invalid('Update is not a fast forward');
			this.head = target;
			return { json: () => ({ object: { sha: target } }) };
		}
		return missing;
	}

	/** The items of a recursive tree read: every path below the tree, folders included. */
	private recursiveItems(treeSha: string, prefix = ''): Array<TreeItem> {
		const result: Array<TreeItem> = [];
		for (const item of this.levels.get(treeSha) ?? []) {
			result.push({ ...item, path: `${prefix}${item.path}` });
			if (item.type === 'tree')
				result.push(...this.recursiveItems(item.sha, `${prefix}${item.path}/`));
		}
		return result;
	}

	private async postTree(body: Record<string, unknown>): Promise<Overrides> {
		const invalid = { json: () => ({ message: 'Invalid tree' }), status: 422 };
		const base = body.base_tree as string | undefined;
		if (base !== undefined && !this.levels.has(base)) return invalid;
		const files = new Map(base === undefined ? [] : this.flatten(base));
		type Entry = { path: string; mode?: string; sha?: string | null; content?: string };
		for (const entry of body.tree as Array<Entry>)
			if (entry.content !== undefined)
				files.set(entry.path, {
					mode: '100644',
					sha: await this.storeBlob(encoder.encode(entry.content)),
					type: 'blob',
				});
			else if (entry.sha === null) files.delete(entry.path);
			else if (entry.sha && this.blobs.has(entry.sha))
				files.set(entry.path, {
					mode: entry.mode ?? '100644',
					sha: entry.sha,
					type: 'blob',
				});
			else return invalid;
		const tree = await this.storeTree([...files]);
		this.createdTrees.push(tree);
		return { json: () => ({ sha: tree }), status: 201 };
	}

	/**
	 * The Contents API, which the module uses only to create the first commit of an empty
	 * repository.
	 */
	private async putContents(path: string, body: Record<string, unknown>): Promise<Overrides> {
		this.puts.push({ body: body as Record<string, string>, path });
		const bytes = decodeBase64(body.content as string);
		const files = new Map(this.head ? this.flatten(this.treeId(this.head)) : []);
		if (files.has(path))
			return { json: () => ({ message: '"sha" wasn\'t supplied.' }), status: 422 };
		files.set(path, await this.entryOf(path, bytes));
		const commit = await this.commitTree(files, body.message as string, this.commitDate);
		return { json: () => ({ commit: { sha: commit } }), status: 201 };
	}
}
