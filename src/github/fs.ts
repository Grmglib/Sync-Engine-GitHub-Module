import GitHubApi from '@/github/api';
import Committer from '@/github/committer';
import SnapshotLoader from '@/github/loader';
import { getFileMeta, parseTime } from '@/github/manifest';
import { isReserved, toKey, toRepoPath } from '@/github/paths';
import gitBlobSha from '@/github/sha';
import Snapshot from '@/github/snapshot';
import { concatBinary } from '@/shared/binary';
import { dirname, normalizeKey } from '@/shared/path';
import type { CommitResult } from '@/github/committer';
import type { ManifestFileMeta } from '@/github/manifest';
import type {
	Binary,
	FileStat,
	FolderStat,
	ListReporter,
	MaybePromise,
	Request,
	RootFs,
	Stat,
	StringKV,
} from '@hesprs/sync-engine-sdk';

export type GitHubFsOptions = {
	owner: string;
	repo: string;
	branch: string;
	maxFileSizeMb: number;
	request: Request;
	/** Builds the "file too large" message; English when omitted. */
	fileTooLarge?: (key: string, mb: number) => string;
	/** Reports each commit, for example to the console and the sync log. */
	log?: (message: string) => void;
};

/** Hard cap of the size setting, below GitHub's 100 MB file limit (Decision 9). */
const MAX_FILE_SIZE_MB = 95;
const MIB = 1024 ** 2;
/**
 * Larger text goes through `createBlob`, so one oversized tree request cannot fail a whole batch
 * (Decision 8).
 */
const MAX_INLINE_BYTES = MIB;

const textDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function notFound(key: string): Error {
	return new Error(`GitHub stat not found for "${key}"`);
}

/** Rejects mutations of the root and of the reserved folder before any network call (F8). */
function assertMutable(key: string, action: string) {
	const path = toRepoPath(key);
	if (!path) throw new Error(`GitHub ${action} is not allowed for the root folder`);
	if (isReserved(path)) throw new Error(`GitHub ${action} is not allowed for "${key}"`);
}

function assertFileKey(key: string) {
	assertMutable(key, 'write');
	if (key.endsWith('/')) throw new Error(`GitHub cannot write the folder key "${key}"`);
}

/**
 * Returns the text of a UTF-8 file of at most 1 MiB without `\0` bytes, which is sent inline
 * (Decision 8).
 */
function inlineText(bytes: Binary): string | undefined {
	if (bytes.byteLength > MAX_INLINE_BYTES || bytes.includes(0)) return;
	try {
		return textDecoder.decode(bytes);
	} catch {
		return undefined;
	}
}

/** Keeps only the times of a file's metadata, falling back to `stat.mtime`. */
function pickMeta(meta: StringKV, mtime: number): ManifestFileMeta {
	const result: ManifestFileMeta = {};
	const time = meta.mtime ?? (Number.isFinite(mtime) && mtime > 0 ? String(mtime) : undefined);
	if (time !== undefined) result.mtime = time;
	if (meta.ctime !== undefined) result.ctime = meta.ctime;
	return result;
}

function folderStat(key: string): FolderStat {
	return { isDir: true, key, meta: () => ({}) };
}

function fileStat(
	snapshot: Snapshot,
	key: string,
	path: string,
	{ sha, size }: { sha: string; size: number },
): FileStat {
	// The manifest is keyed by the path that was written, which is the original path or its NFC form.
	const fileMeta = getFileMeta(snapshot.manifest, path) ?? getFileMeta(snapshot.manifest, key);
	const mtime = parseTime(fileMeta?.mtime) ?? snapshot.commitDate;
	const ctime = parseTime(fileMeta?.ctime) === undefined ? undefined : fileMeta?.ctime;
	return {
		isDir: false,
		key,
		meta: () => ({ mtime: String(mtime), ...(ctime ? { ctime } : {}) }),
		mtime,
		size,
		uid: sha,
	};
}

function toStat(snapshot: Snapshot, key: string): Stat | undefined {
	if (key === '/') return folderStat(key);
	if (isReserved(key)) return;
	const found = snapshot.lookup(key);
	if (!found) return;
	return found.isDir ? folderStat(key) : fileStat(snapshot, key, found.path, found);
}

export default class GitHubFs implements RootFs {
	private readonly api: GitHubApi;
	private readonly loader: SnapshotLoader;
	private readonly committer: Committer;
	/**
	 * The snapshot of the last listing, patched with this fs's own commits. Mutations take their
	 * expected SHAs from it, so a change another device made after the listing is detected
	 * (Decision 11).
	 */
	private base?: Snapshot;
	/** The first load of the base, shared by concurrent callers. */
	private baseLoad?: Promise<Snapshot>;
	/** Read-only callers share a load only while it is in progress. */
	private snapshotLoad?: Promise<Snapshot>;
	private readonly knownBlobs = new Set<string>();
	private readonly blobUploads = new Map<string, Promise<void>>();
	/** NFC key to former SHA of every file this fs's own commits removed since the last listing. */
	private readonly removed = new Map<string, string>();

	constructor(private readonly options: GitHubFsOptions) {
		const { owner, repo, branch, request } = options;
		this.api = new GitHubApi({ owner, repo, request });
		this.loader = new SnapshotLoader({ api: this.api, branch, owner, repo });
		this.committer = new Committer({
			api: this.api,
			branch,
			loader: this.loader,
			log: options.log,
			onCommit: (result) => this.patchBase(result),
		});
	}

	getUid() {
		const { owner, repo, branch } = this.options;
		return `github~${owner}/${repo}~${branch}`;
	}

	/** Rejects queued changes (F7); called when the module unloads. */
	dispose() {
		this.committer.dispose();
		this.knownBlobs.clear();
		this.blobUploads.clear();
	}

	/** Shares pending reads without caching the mutable branch ref or the committer's checks. */
	private loadSnapshot(): Promise<Snapshot> {
		if (this.snapshotLoad) return this.snapshotLoad;
		const pending = this.loadLatestSnapshot().finally(() => {
			if (this.snapshotLoad === pending) this.snapshotLoad = undefined;
		});
		this.snapshotLoad = pending;
		return pending;
	}

	private async loadLatestSnapshot(): Promise<Snapshot> {
		const headSha = await this.loader.getHead();
		const { head } = this.committer;
		return head?.headSha === headSha ? head : this.loader.loadAt(headSha);
	}

	private rememberBlobs(snapshot: Snapshot) {
		for (const { sha } of snapshot.entries.values()) this.knownBlobs.add(sha);
	}

	private async getBase(): Promise<Snapshot> {
		if (this.base) return this.base;
		// Concurrent first calls share one load, so none can replace a base a commit already patched.
		this.baseLoad ??= this.loadSnapshot()
			.then((snapshot) => {
				this.rememberBlobs(snapshot);
				this.base ??= snapshot;
				return this.base;
			})
			.finally(() => {
				this.baseLoad = undefined;
			});
		return this.baseLoad;
	}

	/** Applies a landed commit of this fs to the base snapshot. */
	private patchBase({ applied, commitDate, headSha, manifest, treeSha }: CommitResult) {
		// New readers must not join a load that started before this commit landed.
		this.snapshotLoad = undefined;
		const { base } = this;
		if (!base) return;
		for (const [path, entry] of applied) {
			const previous = base.entries.get(path);
			if (entry) {
				this.knownBlobs.add(entry.sha);
				this.removed.delete(toKey(path, false));
			} else if (previous) this.removed.set(toKey(path, false), previous.sha);
		}
		this.base = Snapshot.patched(base, {
			applied,
			commitDate: commitDate ?? base.commitDate,
			headSha,
			manifest,
			treeSha,
		});
	}

	async stat(key: string): Promise<Stat> {
		const stat = toStat(await this.loadSnapshot(), key);
		if (!stat) throw notFound(key);
		return stat;
	}

	async exists(key: string): Promise<boolean> {
		return Boolean(toStat(await this.loadSnapshot(), key));
	}

	async list(key: string, reporter: ListReporter): Promise<Array<Stat>> {
		const base = this.base;
		const snapshot = await this.loadSnapshot();
		this.rememberBlobs(snapshot);
		// A listing started before a local commit must not replace the patched base.
		if (this.base === base) {
			this.base = snapshot;
			this.removed.clear();
		}
		const root = key === '/' ? key : normalizeKey(key, true);
		if (isReserved(root) || (root !== '/' && !snapshot.paths.has(root))) return [];

		// Group the descendants of `root` by parent folder.
		const children = new Map<string, Array<Stat>>();
		for (const childKey of snapshot.paths.keys()) {
			if (childKey === root || !childKey.startsWith(root === '/' ? '' : root)) continue;
			const stat = toStat(snapshot, childKey);
			if (!stat) continue;
			const parent = dirname(childKey);
			const siblings = children.get(parent);
			if (siblings) siblings.push(stat);
			else children.set(parent, [stat]);
		}
		for (const siblings of children.values())
			siblings.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

		const sizes = new Map<string, number>();
		const countUnder = (folder: string): number => {
			const cached = sizes.get(folder);
			if (cached !== undefined) return cached;
			let count = 0;
			for (const child of children.get(folder) ?? [])
				count += 1 + (child.isDir ? countUnder(child.key) : 0);
			sizes.set(folder, count);
			return count;
		};

		const total = countUnder(root);
		const result: Array<Stat> = [];
		let completed = 0;
		const visit = async (folder: string): Promise<void> => {
			for (const stat of children.get(folder) ?? []) {
				completed++;
				const action = await reporter({ completed, current: stat.key, total });
				// Entries below a folder that is not descended into count as done.
				if (action === 'exclude') {
					if (stat.isDir) completed += countUnder(stat.key);
					continue;
				}
				result.push(stat);
				if (!stat.isDir) continue;
				if (action === 'include') completed += countUnder(stat.key);
				else await visit(stat.key);
			}
		};
		await visit(root);
		return result;
	}

	async read(key: string, { uid }: FileStat): Promise<Binary> {
		if (isReserved(key)) throw new Error(`GitHub read is not allowed for "${key}"`);
		return this.api.getBlobRaw(uid);
	}

	async readStream(key: string, stat: FileStat): Promise<ReadableStream<Binary>> {
		const bytes = await this.read(key, stat);
		return new ReadableStream<Binary>({
			start(controller) {
				controller.enqueue(bytes);
				controller.close();
			},
		});
	}

	/** The size limit in bytes: the setting, capped at 95 MB. */
	private get maxBytes(): number {
		const { maxFileSizeMb } = this.options;
		const limit =
			Number.isFinite(maxFileSizeMb) && maxFileSizeMb > 0
				? Math.min(maxFileSizeMb, MAX_FILE_SIZE_MB)
				: MAX_FILE_SIZE_MB;
		return limit * MIB;
	}

	private tooLarge(key: string): Error {
		const mb = this.maxBytes / MIB;
		const { fileTooLarge } = this.options;
		return new Error(
			fileTooLarge
				? fileTooLarge(key, mb)
				: `GitHub cannot upload "${key}": it is larger than ${mb} MB`,
		);
	}

	async write(key: string, value: MaybePromise<Binary>, stat: FileStat): Promise<string> {
		assertFileKey(key);
		const bytes = await value;
		if (bytes.byteLength > this.maxBytes) throw this.tooLarge(key);
		return this.upsert(key, bytes, stat);
	}

	async writeStream(
		key: string,
		value: MaybePromise<ReadableStream<Binary>>,
		stat: FileStat,
	): Promise<string> {
		assertFileKey(key);
		const reader = (await value).getReader();
		const chunks: Array<Binary> = [];
		let size = 0;
		try {
			for (;;) {
				const { done, value: chunk } = await reader.read();
				if (done) break;
				size += chunk.byteLength;
				if (size > this.maxBytes) {
					void reader.cancel().catch(() => {});
					throw this.tooLarge(key);
				}
				chunks.push(chunk);
			}
		} finally {
			reader.releaseLock();
		}
		return this.upsert(key, concatBinary(...chunks), stat);
	}

	/** Reuses repository blobs and shares uploads by SHA; failures are never remembered. */
	private uploadBlob(key: string, sha: string, bytes: Binary): Promise<void> {
		if (this.knownBlobs.has(sha)) return Promise.resolve();
		const existing = this.blobUploads.get(sha);
		if (existing) return existing;
		const pending = this.api
			.createBlob(bytes)
			.then((created) => {
				if (created.sha !== sha)
					throw new Error(
						`GitHub blob SHA ${created.sha} for "${key}" differs from ${sha}`,
					);
				this.knownBlobs.add(sha);
			})
			.finally(() => {
				this.blobUploads.delete(sha);
			});
		this.blobUploads.set(sha, pending);
		return pending;
	}

	/** Uploads missing binary content, then queues the file and waits for its commit. */
	private async upsert(key: string, bytes: Binary, stat: FileStat): Promise<string> {
		const sha = await gitBlobSha(bytes);
		const found = (await this.getBase()).lookup(normalizeKey(key, false));
		const current = found?.isDir ? undefined : found;
		const meta = pickMeta(await stat.meta(), stat.mtime);
		const content = inlineText(bytes);
		if (content === undefined) await this.uploadBlob(key, sha, bytes);
		const uid = await this.committer.enqueue({
			content,
			expect: current?.sha,
			kind: 'upsert',
			meta,
			path: current?.path ?? toRepoPath(key),
			sha,
			size: bytes.byteLength,
		});
		if (uid === undefined) throw new Error(`GitHub commit gave no SHA for "${key}"`);
		return uid;
	}

	async delete(key: string): Promise<void> {
		assertMutable(key, 'delete');
		const base = await this.getBase();
		const found = base.lookup(normalizeKey(key, key.endsWith('/')));
		// Deleting a missing key is a no-op.
		if (!found) return;
		if (!found.isDir) {
			await this.committer.enqueue({ expect: found.sha, kind: 'delete', path: found.path });
			return;
		}
		// The files the listing saw under the folder; any other file there blocks the delete (Decision 11).
		const folder = normalizeKey(key, true);
		const expect = [...base.entries]
			.filter(([path]) => toKey(path, false).startsWith(folder))
			.map(([path, { sha }]) => ({ path, sha }));
		await this.committer.enqueue({ expect, kind: 'deleteFolder', path: found.path });
	}

	async move(oldKey: string, newKey: string): Promise<void> {
		assertMutable(oldKey, 'move');
		assertMutable(newKey, 'move');
		const isDir = oldKey.endsWith('/');
		const from = normalizeKey(oldKey, isDir);
		const to = normalizeKey(newKey, isDir);
		if (from === to) return;
		const base = await this.getBase();
		const source = base.lookup(from);
		if (!source) {
			// A move that an earlier commit of this fs already made, such as one inside a folder move, is done.
			const target = base.lookup(to);
			const moved = this.removed.get(from);
			if (moved !== undefined && target && !target.isDir && target.sha === moved) return;
			throw notFound(oldKey);
		}
		if (source.isDir) {
			if (to.startsWith(from)) throw new Error(`GitHub cannot move "${oldKey}" into itself`);
			await this.committer.enqueue({ from: source.path, kind: 'moveFolder', to });
			return;
		}
		const found = base.lookup(to);
		const target = found?.isDir ? undefined : found;
		// Both halves land in the same commit, or neither does.
		await this.committer.enqueue([
			{
				expect: target?.sha,
				from: source.path,
				kind: 'upsert',
				path: target?.path ?? toRepoPath(to),
				sha: source.sha,
				size: source.size,
			},
			{ expect: source.sha, kind: 'delete', path: source.path },
		]);
	}

	async mkdir(key: string): Promise<void> {
		assertMutable(key, 'mkdir');
		const folder = normalizeKey(key, true);
		// Git has no folders, so `recursive` is implicit; an existing folder is a no-op.
		if ((await this.getBase()).paths.has(folder)) return;
		await this.committer.enqueue({ kind: 'mkdir', path: folder });
	}
}
