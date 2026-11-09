import { isReserved, toKey } from '@/github/paths';
import type { TreeItem } from '@/github/api';
import type { Manifest } from '@/github/manifest';

export type SnapshotEntry = { sha: string; size: number };

export type SnapshotInit = {
	headSha: string;
	treeSha: string;
	/** Committer date of the head commit in milliseconds. */
	commitDate: number;
	items: Array<TreeItem>;
	manifest: Manifest;
};

export type SnapshotLookup =
	| { isDir: false; path: string; sha: string; size: number }
	| { isDir: true; path: string };

const SYMLINK_MODE = '120000';

function ancestorsOf(path: string): Array<string> {
	const segments = path.split('/').filter(Boolean);
	return segments.slice(0, -1).map((_, index) => `${segments.slice(0, index + 1).join('/')}/`);
}

/**
 * An immutable view of one commit of the branch.
 *
 * All paths in `entries` and `folders` are the original repository paths, which may be NFD when
 * another git client wrote them. `paths` maps every NFC unified key back to its original path, so
 * mutations hit the real path.
 */
export default class Snapshot {
	/** Blobs only, keyed by original repository path; the reserved folder is excluded. */
	readonly entries = new Map<string, SnapshotEntry>();
	/**
	 * Original repository paths with a trailing slash: ancestors of every blob plus manifest
	 * folders.
	 */
	readonly folders = new Set<string>();
	/** Unified NFC key (`a/b.md` or `a/b/`) to the original repository path (same shape). */
	readonly paths = new Map<string, string>();

	constructor(
		readonly headSha: string,
		readonly treeSha: string,
		readonly commitDate: number,
		readonly manifest: Manifest,
	) {}

	static fromTree({ headSha, treeSha, commitDate, items, manifest }: SnapshotInit): Snapshot {
		const snapshot = new Snapshot(headSha, treeSha, commitDate, manifest);
		for (const { path, type, mode, sha, size } of items) {
			if (type === 'tree' || isReserved(path)) continue;
			if (type === 'commit' || mode === SYMLINK_MODE) {
				// oxlint-disable-next-line eslint/no-console
				console.warn(`GitHub: skipping unsupported ${type} entry "${path}"`);
				continue;
			}
			const key = toKey(path, false);
			const existing = snapshot.paths.get(key);
			if (existing !== undefined && existing !== path) {
				// oxlint-disable-next-line eslint/no-console
				console.warn(
					`GitHub: skipping "${path}", it has the same NFC key as "${existing}"`,
				);
				continue;
			}
			snapshot.entries.set(path, { sha, size: size ?? 0 });
			snapshot.paths.set(key, path);
			snapshot.addFolders(ancestorsOf(path));
		}
		for (const folder of manifest.folders) snapshot.addManifestFolder(folder);
		return snapshot;
	}

	/**
	 * Builds the snapshot of a commit made on top of `base` without reading its tree: `applied`
	 * maps each changed path to its new blob, or to `undefined` once removed.
	 */
	static patched(
		base: Snapshot,
		{
			applied,
			...init
		}: Omit<SnapshotInit, 'items'> & { applied: Map<string, SnapshotEntry | undefined> },
	): Snapshot {
		const entries = new Map(base.entries);
		for (const [path, entry] of applied)
			if (entry) entries.set(path, entry);
			else entries.delete(path);
		const items = Array.from(entries, ([path, { sha, size }]) => ({
			mode: '100644',
			path,
			sha,
			size,
			type: 'blob' as const,
		}));
		return Snapshot.fromTree({ ...init, items });
	}

	private addFolders(folders: Array<string>) {
		// Walk from the deepest ancestor up; once one exists, all of its ancestors exist too.
		for (const folder of [...folders].reverse()) {
			if (this.folders.has(folder)) return;
			this.folders.add(folder);
			const key = toKey(folder, true);
			if (!this.paths.has(key)) this.paths.set(key, folder);
		}
	}

	private addManifestFolder(folder: string) {
		const path = folder.split('/').filter(Boolean).join('/');
		if (!path || isReserved(path)) return;
		const chain = ancestorsOf(`${path}/x`);
		// A manifest folder cannot overlap a real file.
		if (chain.some((ancestor) => this.paths.get(toKey(ancestor, false)) !== undefined)) return;
		this.addFolders(chain);
	}

	/** Finds a file or folder by its unified key; the root and the reserved folder are not entries. */
	lookup(key: string): SnapshotLookup | undefined {
		const path = this.paths.get(key);
		if (path === undefined) return;
		if (key.endsWith('/')) return { isDir: true, path };
		const entry = this.entries.get(path);
		return entry && { isDir: false, path, ...entry };
	}
}
