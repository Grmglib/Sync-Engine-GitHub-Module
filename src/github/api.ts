import { encodeBase64 } from '@/shared/binary';
import type { Binary, Request, RequestParam, RequestResponse } from '@hesprs/sync-engine-sdk';

export type RepoInfo = { size: number; default_branch: string; permissions?: { push: boolean } };
export type RefInfo = { object: { sha: string } };
export type CommitInfo = { tree: { sha: string }; committer: { date: string } };
export type TreeItem = {
	path: string;
	mode: string;
	type: 'blob' | 'tree' | 'commit';
	sha: string;
	size?: number;
};
export type TreeInfo = { sha: string; truncated: boolean; tree: Array<TreeItem> };
export type TreeEntry =
	| { path: string; mode: '100644'; type: 'blob'; sha: string | null }
	| { path: string; mode: '100644'; type: 'blob'; content: string };

export class GitHubApiError extends Error {
	status: number;
	documentationUrl?: string;
	constructor(status: number, message: string, documentationUrl?: string) {
		super(message);
		this.name = 'GitHubApiError';
		this.status = status;
		this.documentationUrl = documentationUrl;
	}
}

/** Makes every ref URL unique, even for two reads in the same millisecond. */
let freshCounter = 0;

function encodePath(path: string): string {
	return path.split('/').map(encodeURIComponent).join('/');
}

function jsonParams(method: string, body: unknown): RequestParam {
	return { body: JSON.stringify(body), contentType: 'application/json', method };
}

function toError(response: RequestResponse): GitHubApiError {
	let message = `HTTP ${response.status}`;
	let documentationUrl: string | undefined;
	try {
		const data = response.json<{ message?: unknown; documentation_url?: unknown }>();
		if (typeof data.message === 'string' && data.message) message = data.message;
		if (typeof data.documentation_url === 'string') documentationUrl = data.documentation_url;
	} catch {
		// The body is not JSON, so keep the HTTP status as the message.
	}
	if (response.status === 404)
		message = `${message} (repository not found or token has no access)`;
	return new GitHubApiError(response.status, message, documentationUrl);
}

function checked(response: RequestResponse): RequestResponse {
	if (response.status >= 200 && response.status < 300) return response;
	throw toError(response);
}

export default class GitHubApi {
	private readonly base: string;
	private readonly request: Request;

	constructor({ owner, repo, request }: { owner: string; repo: string; request: Request }) {
		this.base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
		this.request = request;
	}

	private send(path: string, params: RequestParam = {}): Promise<RequestResponse> {
		return this.request(`${this.base}${path}`, { ...params, throw: false });
	}

	async getRepo() {
		return checked(await this.send('')).json<RepoInfo>();
	}

	/**
	 * Returns `undefined` when the branch does not exist or the repository is empty.
	 *
	 * GitHub answers with `Cache-Control: max-age=60`, and the Obsidian request honours it, so a
	 * cached ref would hide this device's own commits for a minute. The unique query and the
	 * `no-cache` headers force a fresh answer.
	 */
	async getRef(branch: string): Promise<RefInfo | undefined> {
		const response = await this.send(
			`/git/ref/heads/${encodePath(branch)}?fresh=${Date.now()}-${freshCounter++}`,
			{ headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } },
		);
		if (response.status === 404 || response.status === 409) return;
		return checked(response).json<RefInfo>();
	}

	async getCommit(sha: string) {
		return checked(await this.send(`/git/commits/${sha}`)).json<CommitInfo>();
	}

	async getTree(sha: string, recursive: boolean) {
		return checked(
			await this.send(`/git/trees/${sha}${recursive ? '?recursive=1' : ''}`),
		).json<TreeInfo>();
	}

	async getBlobRaw(sha: string): Promise<Binary> {
		const response = await this.send(`/git/blobs/${sha}`, {
			headers: { Accept: 'application/vnd.github.raw+json' },
		});
		if (response.status >= 200 && response.status < 300) return response.bytes();
		throw toError(response);
	}

	async createBlob(bytes: Binary) {
		const params = jsonParams('POST', { content: encodeBase64(bytes), encoding: 'base64' });
		return checked(await this.send('/git/blobs', params)).json<{ sha: string }>();
	}

	async createTree(baseTree: string, entries: Array<TreeEntry>) {
		const params = jsonParams('POST', { base_tree: baseTree, tree: entries });
		return checked(await this.send('/git/trees', params)).json<{ sha: string }>();
	}

	async createCommit(message: string, tree: string, parents: Array<string>) {
		const params = jsonParams('POST', { message, parents, tree });
		return checked(await this.send('/git/commits', params)).json<{
			sha: string;
			committer?: { date?: string };
		}>();
	}

	async updateRef(branch: string, sha: string): Promise<'ok' | 'not-fast-forward'> {
		const response = await this.send(
			`/git/refs/heads/${encodePath(branch)}`,
			jsonParams('PATCH', { force: false, sha }),
		);
		if (response.status >= 200 && response.status < 300) return 'ok';
		const error = toError(response);
		// Other 422 answers, such as a protected branch, are real failures and must not be retried.
		if (response.status === 422 && /fast.forward/iu.test(error.message))
			return 'not-fast-forward';
		throw error;
	}

	/** Creates a file through the Contents API; used only to initialize an empty repository. */
	async putContents(path: string, contentBase64: string, message: string, branch: string) {
		const params = jsonParams('PUT', { branch, content: contentBase64, message });
		return checked(await this.send(`/contents/${encodePath(path)}`, params)).json<{
			commit: { sha: string };
		}>();
	}
}
