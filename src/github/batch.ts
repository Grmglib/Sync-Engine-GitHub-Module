import { getFileMeta, serializeManifest } from '@/github/manifest';
import { ancestorsOf, toKey } from '@/github/paths';
import type { TreeEntry } from '@/github/api';
import type { Manifest, ManifestFileMeta } from '@/github/manifest';
import type Snapshot from '@/github/snapshot';

/**
 * Writes one file. `expect` is the SHA the listing had for the path, or `undefined` when it had
 * none. `from` marks the upsert half of a file move: the manifest metadata then comes from that
 * path.
 */
export type UpsertChange = {
	kind: 'upsert';
	path: string;
	sha: string;
	size: number;
	content?: string;
	meta?: ManifestFileMeta;
	from?: string;
	expect: string | undefined;
};
export type DeleteChange = { kind: 'delete'; path: string; expect: string };
/** Folder paths always end with a slash. */
export type MkdirChange = { kind: 'mkdir'; path: string };
/** `expect` holds every file the listing had under the folder (Decision 11). */
export type DeleteFolderChange = {
	kind: 'deleteFolder';
	path: string;
	expect: Array<{ path: string; sha: string }>;
};
export type MoveFolderChange = { kind: 'moveFolder'; from: string; to: string };
export type Change =
	| UpsertChange
	| DeleteChange
	| MkdirChange
	| DeleteFolderChange
	| MoveFolderChange;

/** The changes of one fs call; they land in the same commit or are rejected together. */
export type ChangeGroup = { readonly changes: Array<Change> };

export type AppliedEntry = { sha: string; size: number };

export type BatchPlan<G extends ChangeGroup> = {
	/** Every group the commit applies, with the upsert whose SHA it resolves to, if any. */
	accepted: Map<G, UpsertChange | undefined>;
	rejected: Map<G, Error>;
	/** Tree entries of every path whose blob changes, without the manifest. */
	entries: Array<TreeEntry>;
	/** The final blob of every changed path, or `undefined` once it is removed. */
	applied: Map<string, AppliedEntry | undefined>;
	manifest: Manifest;
	/** Stable serialization shared by the comparison and the committed tree entry. */
	manifestContent: string;
	manifestChanged: boolean;
};

type Op<G> = {
	group: G;
	path: string;
	remove: boolean;
	sha: string;
	size: number;
	content?: string;
};

/** Returns the NFC rest of `path` below `folder`, comparing NFC keys so twin folders match. */
function below(path: string, folder: string): string | undefined {
	const key = toKey(path, path.endsWith('/'));
	const root = toKey(folder, true);
	if (key.startsWith(root)) return key.slice(root.length);
}

/**
 * Rewrites the deepest folder of a new path that the head already has to the head's original path,
 * so a new file joins an existing NFD folder instead of creating an NFC twin.
 */
function inHeadFolder(path: string, head: Snapshot): string {
	const isDir = path.endsWith('/');
	const key = toKey(path, isDir);
	const folders = isDir ? [...ancestorsOf(key), key] : ancestorsOf(key);
	for (const folder of folders.reverse()) {
		const original = head.paths.get(folder);
		if (original !== undefined) return `${original}${key.slice(folder.length)}`;
	}
	return key;
}

/** Every file of the head below a folder, matched by NFC key, with its NFC rest. */
function filesBelow(head: Snapshot, folder: string) {
	return [...head.entries].flatMap(([path, entry]) => {
		const rest = below(path, folder);
		return rest === undefined ? [] : [{ path, rest, ...entry }];
	});
}

function remoteChanged(path: string, isDir: boolean): Error {
	return new Error(`Remote changed since listing: ${toKey(path, isDir)}`);
}

function lastOf<T>(list: Array<T>): T {
	return list.at(-1) as T;
}

/** Checks one change against the head (Decision 11) and maps its paths to the head's original paths. */
function checkChange(change: Change, head: Snapshot): Change | Error {
	switch (change.kind) {
		case 'upsert': {
			const found = head.lookup(toKey(change.path, false));
			const current = found?.isDir ? undefined : found;
			// Content the head already has is accepted whatever the listing saw.
			if (current?.sha !== change.expect && current?.sha !== change.sha)
				return remoteChanged(change.path, false);
			// A move whose source is gone succeeds only when its target already holds the content.
			if (
				change.from !== undefined &&
				!head.lookup(toKey(change.from, false)) &&
				current?.sha !== change.sha
			)
				return remoteChanged(change.from, false);
			return { ...change, path: current ? current.path : inHeadFolder(change.path, head) };
		}
		case 'delete': {
			const found = head.lookup(toKey(change.path, false));
			// A file that is already gone counts as deleted (the `RootFs` delete is idempotent).
			if (!found || found.isDir) return change;
			if (found.sha !== change.expect) return remoteChanged(change.path, false);
			return { ...change, path: found.path };
		}
		case 'moveFolder': {
			const from = head.paths.get(toKey(change.from, true));
			if (from === undefined) return remoteChanged(change.from, true);
			const exists = () => new Error(`GitHub path already exists: ${toKey(change.to, true)}`);
			if (head.paths.has(toKey(change.to, false))) return exists();
			// An existing destination is merged into, as when a child move landed first, unless a moved file would replace a different one.
			const to = toKey(change.to, true);
			for (const { rest, sha } of filesBelow(head, from)) {
				const target = head.lookup(`${to}${rest}`);
				if (target && (target.isDir || target.sha !== sha)) return exists();
			}
			return { ...change, from, to: inHeadFolder(to, head) };
		}
		case 'deleteFolder': {
			const path = head.paths.get(toKey(change.path, true));
			if (path === undefined) return change;
			// Any file the listing did not see under the folder, or saw with other content, blocks the delete.
			const listed = new Map(
				change.expect.map((file) => [toKey(file.path, false), file.sha]),
			);
			for (const file of filesBelow(head, path))
				if (listed.get(toKey(file.path, false)) !== file.sha)
					return remoteChanged(change.path, true);
			return { ...change, path };
		}
		case 'mkdir': {
			return { ...change, path: inHeadFolder(change.path, head) };
		}
	}
}

/** Turns the changes of one group into per-path operations against the head tree. */
function expand<G>(group: G, changes: Array<Change>, head: Snapshot, ops: Array<Op<G>>) {
	const set = (path: string, sha: string, size: number, content?: string) =>
		ops.push({ content, group, path, remove: false, sha, size });
	const remove = (path: string) => ops.push({ group, path, remove: true, sha: '', size: 0 });
	for (const change of changes)
		if (change.kind === 'upsert') set(change.path, change.sha, change.size, change.content);
		else if (change.kind === 'delete') remove(change.path);
		else if (change.kind === 'deleteFolder') {
			// Files written earlier in the batch are removed too, so those writes count as superseded.
			const written = ops.filter((op) => !op.remove).map((op) => op.path);
			for (const path of new Set([...head.entries.keys(), ...written]))
				if (below(path, change.path) !== undefined) remove(path);
		} else if (change.kind === 'moveFolder')
			for (const { path, rest, sha, size } of filesBelow(head, change.from)) {
				remove(path);
				// A target that already holds the same file keeps its original path.
				const target = head.lookup(`${toKey(change.to, true)}${rest}`);
				set(target?.isDir === false ? target.path : `${change.to}${rest}`, sha, size);
			}
}

function byPath<G>(ops: Array<Op<G>>): Map<string, Array<Op<G>>> {
	const map = new Map<string, Array<Op<G>>>();
	for (const op of ops) {
		const list = map.get(op.path);
		if (list) list.push(op);
		else map.set(op.path, [op]);
	}
	return map;
}

function finalFiles<G>(head: Snapshot, paths: Map<string, Array<Op<G>>>): Set<string> {
	const files = new Set(head.entries.keys());
	for (const [path, list] of paths)
		if (lastOf(list).remove) files.delete(path);
		else files.add(path);
	return files;
}

/**
 * Rejects groups until the rest of the batch is consistent: an upsert overwritten later in the
 * batch is superseded, and an upsert or mkdir that collides with a file or folder of the final tree
 * is rejected. Rejecting only ever shrinks the batch, so the loop ends.
 */
function resolveOverlaps<G extends ChangeGroup>(
	ops: Array<Op<G>>,
	head: Snapshot,
	checked: Map<G, Array<Change>>,
	rejected: Map<G, Error>,
): { paths: Map<string, Array<Op<G>>>; manifest: Manifest } {
	for (;;) {
		let changed = false;
		const kill = (group: G, error: Error) => {
			if (rejected.has(group)) return;
			rejected.set(group, error);
			changed = true;
		};
		const paths = byPath(ops.filter(({ group }) => !rejected.has(group)));
		for (const list of paths.values()) {
			const last = lastOf(list);
			for (const op of list)
				if (op !== last && !op.remove && (last.remove || last.sha !== op.sha))
					kill(op.group, new Error('Superseded in the same batch'));
		}
		if (changed) continue;

		const changes = [...checked]
			.filter(([group]) => !rejected.has(group))
			.flatMap(([, groupChanges]) => groupChanges);
		const removed = [...paths]
			.filter(([path, list]) => head.entries.has(path) && lastOf(list).remove)
			.map(([path]) => path);
		const final = finalFiles(head, paths);
		const manifest = patchManifest(head, changes, final, removed);
		// Conflict checks use unified keys; tree operations keep the original repository paths.
		const files = new Set([...final].map((path) => toKey(path, false)));
		const folders = new Set([...files].flatMap(ancestorsOf));
		for (const folder of manifest.folders) {
			const key = toKey(folder, true);
			folders.add(key);
			for (const parent of ancestorsOf(key)) folders.add(parent);
		}
		const underFile = (path: string) =>
			ancestorsOf(path).some((folder) => files.has(folder.slice(0, -1)));
		const conflict = (key: string) =>
			new Error(`GitHub path conflicts with an existing file or folder: ${key}`);
		for (const [path, list] of paths) {
			const key = toKey(path, false);
			if (lastOf(list).remove || (!folders.has(`${key}/`) && !underFile(key))) continue;
			for (const op of list) kill(op.group, conflict(key));
		}
		for (const [group, groupChanges] of checked)
			for (const change of groupChanges) {
				if (rejected.has(group) || change.kind !== 'mkdir') continue;
				const file = toKey(change.path, false);
				if (files.has(file) || underFile(file)) kill(group, conflict(`${file}/`));
			}
		if (!changed) return { manifest, paths };
	}
}

function cleanMeta({ mtime, ctime }: ManifestFileMeta): ManifestFileMeta | undefined {
	if (mtime === undefined && ctime === undefined) return;
	return { ...(mtime === undefined ? {} : { mtime }), ...(ctime === undefined ? {} : { ctime }) };
}

/**
 * Patches the manifest of this attempt's head (F9) with the accepted changes, in batch order.
 *
 * Metadata of files that no longer exist is dropped, and so are folders that a file now implies. A
 * folder emptied by a file delete or move is kept as an empty folder, as on a real file system.
 */
function patchManifest(
	head: Snapshot,
	changes: Array<Change>,
	files: Set<string>,
	removed: Array<string>,
): Manifest {
	const meta = new Map(Object.entries(head.manifest.files));
	let folders = new Set(
		head.manifest.folders.filter((folder) => head.paths.has(toKey(folder, true))),
	);
	const gone: Array<string> = [];
	const dropMeta = (path: string) => {
		meta.delete(path);
		meta.delete(toKey(path, false));
	};
	const dropFolder = (folder: string) => {
		for (const key of meta.keys()) if (below(key, folder) !== undefined) meta.delete(key);
		folders = new Set([...folders].filter((path) => below(path, folder) === undefined));
	};
	for (const change of changes)
		switch (change.kind) {
			case 'upsert': {
				const { from, path } = change;
				const value =
					from === undefined
						? change.meta
						: (getFileMeta(head.manifest, from) ??
							getFileMeta(head.manifest, toKey(from, false)));
				// A move that already landed keeps the metadata its target has.
				if (from !== undefined && !head.lookup(toKey(from, false))) break;
				dropMeta(path);
				const cleaned = value && cleanMeta(value);
				if (cleaned) meta.set(path, cleaned);
				break;
			}
			case 'delete': {
				dropMeta(change.path);
				break;
			}
			case 'mkdir': {
				folders.add(change.path);
				break;
			}
			case 'deleteFolder': {
				dropFolder(change.path);
				gone.push(change.path);
				break;
			}
			case 'moveFolder': {
				const { from, to } = change;
				const movedMeta = [...meta].flatMap(([key, value]) => {
					const rest = below(key, from);
					return rest === undefined ? [] : [[`${to}${rest}`, value] as const];
				});
				const movedFolders = [...folders].flatMap((path) => {
					const rest = below(path, from);
					return rest === undefined ? [] : [`${to}${rest}`];
				});
				dropFolder(from);
				for (const [key, value] of movedMeta) meta.set(key, value);
				for (const path of movedFolders) folders.add(path);
				gone.push(from);
				break;
			}
		}

	const implied = new Set([...files].flatMap(ancestorsOf));
	for (const path of removed)
		for (const folder of ancestorsOf(path))
			if (
				!implied.has(folder) &&
				!files.has(folder.slice(0, -1)) &&
				!gone.some((root) => below(folder, root) !== undefined)
			)
				folders.add(folder);

	const known = new Set([...files, ...[...files].map((path) => toKey(path, false))]);
	for (const key of meta.keys()) if (!known.has(key)) meta.delete(key);
	return {
		files: Object.fromEntries(meta),
		folders: [...folders].filter((folder) => !implied.has(folder)),
		version: 1,
	};
}

/**
 * Plans one commit attempt of a batch against `head`: checks each change (Decision 11), expands
 * folder changes, resolves overlaps inside the batch, and patches the manifest of this head. It is
 * pure, so every retry plans again from scratch on the new head.
 */
export function planBatch<G extends ChangeGroup>(groups: Array<G>, head: Snapshot): BatchPlan<G> {
	const rejected = new Map<G, Error>();
	const checked = new Map<G, Array<Change>>();
	for (const group of groups) {
		const changes: Array<Change> = [];
		for (const change of group.changes) {
			const result = checkChange(change, head);
			if (result instanceof Error) {
				rejected.set(group, result);
				break;
			}
			changes.push(result);
		}
		if (!rejected.has(group)) checked.set(group, changes);
	}

	const ops: Array<Op<G>> = [];
	for (const [group, changes] of checked) expand(group, changes, head, ops);
	const { paths, manifest } = resolveOverlaps(ops, head, checked, rejected);

	const entries: Array<TreeEntry> = [];
	const applied = new Map<string, AppliedEntry | undefined>();
	for (const [path, list] of paths) {
		const last = lastOf(list);
		const current = head.entries.get(path);
		if (last.remove) {
			if (!current) continue;
			// oxlint-disable-next-line unicorn/no-null
			entries.push({ mode: '100644', path, sha: null, type: 'blob' });
			applied.set(path, undefined);
			continue;
		}
		if (current?.sha === last.sha) continue;
		const content = list.find((op) => op.content !== undefined)?.content;
		entries.push(
			content === undefined
				? { mode: '100644', path, sha: last.sha, type: 'blob' }
				: { content, mode: '100644', path, type: 'blob' },
		);
		applied.set(path, { sha: last.sha, size: last.size });
	}

	const accepted = new Map<G, UpsertChange | undefined>();
	for (const [group, changes] of checked) {
		if (rejected.has(group)) continue;
		accepted.set(
			group,
			changes.find((change): change is UpsertChange => change.kind === 'upsert'),
		);
	}
	const manifestContent = serializeManifest(manifest);
	return {
		accepted,
		applied,
		entries,
		manifest,
		manifestChanged: manifestContent !== serializeManifest(head.manifest),
		manifestContent,
		rejected,
	};
}
