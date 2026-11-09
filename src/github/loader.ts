import { MANIFEST_PATH, emptyManifest, parseManifest, serializeManifest } from '@/github/manifest';
import Snapshot from '@/github/snapshot';
import { encodeBase64 } from '@/shared/binary';
import type GitHubApi from '@/github/api';
import type { CommitInfo, TreeItem } from '@/github/api';
import type { Manifest } from '@/github/manifest';

const TREE_CONCURRENCY = 4;

export type LoaderOptions = { api: GitHubApi; owner: string; repo: string; branch: string };

/** Keeps the latest result of an async load, keyed by an immutable SHA; failures are not kept. */
class LatestMemo<T> {
	private entry?: { key: string; value: Promise<T> };

	get(key: string, load: () => Promise<T>): Promise<T> {
		if (this.entry?.key === key) return this.entry.value;
		const entry = { key, value: load() };
		this.entry = entry;
		entry.value.catch(() => {
			if (this.entry === entry) this.entry = undefined;
		});
		return entry.value;
	}
}

/** Runs at most `max` tasks at once; a freed slot passes straight to the next waiter. */
function createLimiter(max: number) {
	let active = 0;
	const waiting: Array<() => void> = [];
	return async <T>(task: () => Promise<T>): Promise<T> => {
		if (active < max) active++;
		else
			await new Promise<void>((resolve) => {
				waiting.push(resolve);
			});
		try {
			return await task();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}

/**
 * Fetches the commit, tree and manifest of the branch head and builds a `Snapshot` from them.
 *
 * Everything is addressed by immutable SHAs, so the commit, the tree and the manifest are memoized
 * by SHA (only the latest of each is kept). A head that moves while loading does no harm.
 */
export default class SnapshotLoader {
	private readonly commits = new LatestMemo<CommitInfo>();
	private readonly trees = new LatestMemo<Array<TreeItem>>();
	private readonly manifests = new LatestMemo<Manifest>();
	private initializing?: Promise<string>;

	constructor(private readonly options: LoaderOptions) {}

	/** Returns the SHA of the branch head, initializing an empty repository when needed. */
	async getHead(): Promise<string> {
		const { api, branch } = this.options;
		const ref = await api.getRef(branch);
		if (ref) return ref.object.sha;
		this.initializing ??= this.initializeIfEmpty().finally(() => {
			this.initializing = undefined;
		});
		return this.initializing;
	}

	/**
	 * Creates the first commit of an empty repository through the Contents API, because the Git
	 * Data endpoints answer 409 until a commit exists.
	 */
	private async initializeIfEmpty(): Promise<string> {
		const { api, owner, repo, branch } = this.options;
		const { size } = await api.getRepo();
		if (size !== 0) throw new Error(`Branch "${branch}" not found in ${owner}/${repo}`);
		const content = encodeBase64(new TextEncoder().encode(serializeManifest(emptyManifest())));
		try {
			const { commit } = await api.putContents(
				MANIFEST_PATH,
				content,
				'Sync Engine: initialize',
				branch,
			);
			return commit.sha;
		} catch (error) {
			// Another device may have initialized the repository first.
			const ref = await api.getRef(branch);
			if (ref) return ref.object.sha;
			throw error;
		}
	}

	/** Loads the snapshot of the current branch head. */
	async load(): Promise<Snapshot> {
		return this.loadAt(await this.getHead());
	}

	/** Loads the snapshot of one commit. */
	async loadAt(headSha: string): Promise<Snapshot> {
		const commit = await this.commits.get(headSha, () => this.options.api.getCommit(headSha));
		const treeSha = commit.tree.sha;
		const items = await this.readTree(treeSha);
		const manifest = await this.readManifest(items.find(({ path }) => path === MANIFEST_PATH));
		const date = Date.parse(commit.committer.date);
		return Snapshot.fromTree({
			commitDate: Number.isFinite(date) ? date : 0,
			headSha,
			items,
			manifest,
			treeSha,
		});
	}

	/** Lists every item of a tree recursively, falling back to a walk when GitHub truncates it. */
	readTree(treeSha: string): Promise<Array<TreeItem>> {
		return this.trees.get(treeSha, async () => {
			const { api } = this.options;
			const tree = await api.getTree(treeSha, true);
			if (!tree.truncated) return tree.tree;
			const items: Array<TreeItem> = [];
			const limit = createLimiter(TREE_CONCURRENCY);
			const visit = async (sha: string, prefix: string): Promise<void> => {
				const level = await limit(() => api.getTree(sha, false));
				if (level.truncated)
					throw new Error(`GitHub folder "${prefix || '/'}" is too large to list`);
				await Promise.all(
					level.tree.map((item) => {
						const path = `${prefix}${item.path}`;
						items.push({ ...item, path });
						return item.type === 'tree'
							? visit(item.sha, `${path}/`)
							: Promise.resolve();
					}),
				);
			};
			await visit(treeSha, '');
			return items;
		});
	}

	private readManifest(item: TreeItem | undefined): Promise<Manifest> {
		return this.manifests.get(item?.sha ?? '', async () =>
			parseManifest(item && (await this.options.api.getBlobRaw(item.sha))),
		);
	}
}
