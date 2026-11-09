import { planBatch } from '@/github/batch';
import { MANIFEST_PATH } from '@/github/manifest';
import { toKey } from '@/github/paths';
import Snapshot from '@/github/snapshot';
import { toError } from '@/shared/error';
import type GitHubApi from '@/github/api';
import type { TreeEntry } from '@/github/api';
import type { AppliedEntry, BatchPlan, Change, ChangeGroup, UpsertChange } from '@/github/batch';
import type SnapshotLoader from '@/github/loader';
import type { Manifest } from '@/github/manifest';

export type { Change } from '@/github/batch';

/** A commit runs after this long without a new change. */
const QUIET_MS = 250;
/** A commit runs at the latest this long after the first queued change. */
const MAX_WAIT_MS = 2000;
/** A commit runs as soon as this many changes are queued, and takes at most this many. */
export const COMMIT_MAX_CHANGES = 2000;
/** A commit runs as soon as this much inline content is queued, and takes at most this much. */
export const COMMIT_MAX_INLINE_BYTES = 32 * 1024 ** 2;
/** Entry limit of one `createTree` request; a commit chains several requests. */
export const TREE_MAX_ENTRIES = 300;
/** Inline content limit of one `createTree` request. */
export const TREE_MAX_INLINE_BYTES = 8 * 1024 ** 2;
const MAX_ATTEMPTS = 3;
export const DEFAULT_COMMIT_MESSAGE = 'Sync Engine: {device} - {changes} change(s) - {date} {time}';

const encoder = new TextEncoder();

export type CommitResult = {
	headSha: string;
	treeSha: string;
	/** Committer date of the new commit in milliseconds, or `undefined` when it could not be read. */
	commitDate: number | undefined;
	manifest: Manifest;
	/** The final blob of every changed path, or `undefined` once removed. */
	applied: Map<string, AppliedEntry | undefined>;
};

export type CommitterOptions = {
	api: GitHubApi;
	loader: SnapshotLoader;
	branch: string;
	commitMessage?: string;
	deviceName?: string;
	/** Called once per landed commit, before any of its changes resolves. */
	onCommit?: (result: CommitResult) => void;
	/** Reports each landed or failed commit. */
	log?: (message: string) => void;
};

type QueuedGroup = ChangeGroup & {
	resolve: (sha?: string) => void;
	reject: (error: Error) => void;
};

type Attempt = {
	/** The snapshot the attempt's plan was made against; its commit is the parent. */
	head: Snapshot;
	commitSha: string;
	/** Committer date from the `createCommit` response, or `undefined` when it had none. */
	commitDate: number | undefined;
	treeSha: string;
	plan: BatchPlan<QueuedGroup>;
};

function unloaded(): Error {
	return new Error('GitHub module unloaded');
}

function parseDate(value: string | undefined): number | undefined {
	const date = Date.parse(value ?? '');
	return Number.isFinite(date) ? date : undefined;
}

function inlineBytes(changes: Array<Change>): number {
	let bytes = 0;
	for (const change of changes)
		if (change.kind === 'upsert' && change.content !== undefined) bytes += change.size;
	return bytes;
}

/** Splits tree entries into `createTree` requests of at most 300 entries or 8 MiB of inline content. */
function chunk(entries: Array<TreeEntry>): Array<Array<TreeEntry>> {
	const chunks: Array<Array<TreeEntry>> = [];
	let current: Array<TreeEntry> = [];
	let bytes = 0;
	for (const entry of entries) {
		const size = 'content' in entry ? encoder.encode(entry.content).byteLength : 0;
		if (
			current.length &&
			(current.length >= TREE_MAX_ENTRIES || bytes + size > TREE_MAX_INLINE_BYTES)
		) {
			chunks.push(current);
			current = [];
			bytes = 0;
		}
		current.push(entry);
		bytes += size;
	}
	if (current.length) chunks.push(current);
	return chunks;
}

/**
 * Settles every group of a batch: rejected groups with their error, accepted ones with the SHA that
 * `shaOf` reports for their upsert.
 */
function settle(
	groups: Array<QueuedGroup>,
	{ accepted, rejected }: BatchPlan<QueuedGroup>,
	shaOf: (upsert: UpsertChange) => string | undefined,
) {
	for (const group of groups) {
		const error = rejected.get(group);
		if (error) {
			group.reject(error);
			continue;
		}
		const upsert = accepted.get(group);
		if (!upsert) {
			group.resolve();
			continue;
		}
		const sha = shaOf(upsert);
		if (sha === undefined) {
			group.reject(new Error(`GitHub commit is missing "${toKey(upsert.path, false)}"`));
			continue;
		}
		group.resolve(sha);
	}
}

/**
 * Coalesces mutations into commits (Decision 3).
 *
 * Changes wait in a queue until 250 ms pass without a new one, 2 s pass since the first one, or
 * 2000 changes or 32 MiB of inline content are queued. At most one commit is in flight; changes
 * queued meanwhile go into the next one. A change resolves only after the ref update that contains
 * it succeeded (F1).
 */
export default class Committer {
	/** The latest known snapshot of the branch head, or `undefined` when it must be reloaded. */
	head?: Snapshot;
	private readonly pending: Array<QueuedGroup> = [];
	private pendingChanges = 0;
	private pendingBytes = 0;
	private quietTimer?: ReturnType<typeof setTimeout>;
	private maxTimer?: ReturnType<typeof setTimeout>;
	private running = false;
	private due = false;
	private disposed = false;

	constructor(private readonly options: CommitterOptions) {}

	/**
	 * Queues a group of changes that land in the same commit. It resolves to the server's blob SHA
	 * of the group's upsert, or to `undefined` when the group has none.
	 */
	enqueue(changes: Change | Array<Change>): Promise<string | undefined> {
		if (this.disposed) return Promise.reject(unloaded());
		const group = Array.isArray(changes) ? changes : [changes];
		return new Promise((resolve, reject) => {
			this.pending.push({ changes: group, reject, resolve });
			this.pendingChanges += group.length;
			this.pendingBytes += inlineBytes(group);
			if (
				this.pendingChanges >= COMMIT_MAX_CHANGES ||
				this.pendingBytes >= COMMIT_MAX_INLINE_BYTES
			) {
				this.flush();
				return;
			}
			clearTimeout(this.quietTimer);
			this.quietTimer = setTimeout(() => this.flush(), QUIET_MS);
			this.maxTimer ??= setTimeout(() => this.flush(), MAX_WAIT_MS);
		});
	}

	/** Rejects every queued change (F7). A commit already in flight stops before its next request. */
	dispose() {
		this.disposed = true;
		this.clearTimers();
		const groups = this.pending.splice(0);
		this.pendingChanges = 0;
		this.pendingBytes = 0;
		for (const group of groups) group.reject(unloaded());
	}

	private clearTimers() {
		clearTimeout(this.quietTimer);
		clearTimeout(this.maxTimer);
		this.quietTimer = undefined;
		this.maxTimer = undefined;
	}

	private flush() {
		this.clearTimers();
		if (this.running) {
			this.due = true;
			return;
		}
		const groups = this.take();
		if (!groups.length) return;
		this.running = true;
		void this.commit(groups).finally(() => {
			this.running = false;
			if (!this.due) return;
			this.due = false;
			this.flush();
		});
	}

	/**
	 * Takes the queued groups of the next commit: at most 2000 changes and 32 MiB of inline
	 * content, but always at least one group. The rest stays queued and commits right after this
	 * one.
	 */
	private take(): Array<QueuedGroup> {
		let count = 0;
		let changes = 0;
		let bytes = 0;
		for (const { changes: group } of this.pending) {
			const size = inlineBytes(group);
			const full =
				changes + group.length > COMMIT_MAX_CHANGES ||
				bytes + size > COMMIT_MAX_INLINE_BYTES;
			if (count && full) break;
			count++;
			changes += group.length;
			bytes += size;
		}
		const groups = this.pending.splice(0, count);
		this.pendingChanges -= changes;
		this.pendingBytes -= bytes;
		if (this.pending.length) this.due = true;
		return groups;
	}

	private assertAlive() {
		if (this.disposed) throw unloaded();
	}

	private async commit(groups: Array<QueuedGroup>): Promise<void> {
		const { log } = this.options;
		const start = Date.now();
		const count = groups.reduce((sum, { changes }) => sum + changes.length, 0);
		try {
			let previous: Attempt | undefined;
			for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
				previous = await this.attempt(groups, previous);
				if (!previous) {
					log?.(`GitHub: ${count} change(s) settled in ${Date.now() - start} ms.`);
					return;
				}
				log?.(
					`GitHub: the branch moved past ${previous.head.headSha.slice(0, 7)} (attempt ${attempt + 1}/${MAX_ATTEMPTS}).`,
				);
			}
			const error = new Error('GitHub branch kept moving; try again');
			log?.(`GitHub: ${count} change(s) failed: ${error.message}`);
			for (const group of groups) group.reject(error);
		} catch (error) {
			// F4 and F6: nothing of this batch is known to have landed, so all of it is rejected.
			const reason = toError(error);
			log?.(
				`GitHub: ${count} change(s) failed after ${Date.now() - start} ms: ${reason.message}`,
			);
			for (const group of groups) group.reject(reason);
		}
	}

	/**
	 * Runs one commit attempt. It returns the attempt when the ref update was not a fast-forward,
	 * so the caller retries, and `undefined` once every group is settled.
	 */
	private async attempt(
		groups: Array<QueuedGroup>,
		previous: Attempt | undefined,
	): Promise<Attempt | undefined> {
		const { api, branch, loader } = this.options;
		this.assertAlive();
		const headSha = await loader.getHead();
		// The previous attempt's ref update may have landed although it was reported as failed (F5).
		if (previous?.commitSha === headSha) {
			await this.finish(groups, previous);
			return;
		}
		const head = this.head?.headSha === headSha ? this.head : await loader.loadAt(headSha);
		this.head = head;

		const plan = planBatch(groups, head);
		// F10: nothing to commit, either because every group was rejected or because the head already matches.
		if (!plan.accepted.size || (!plan.entries.length && !plan.manifestChanged)) {
			settle(groups, plan, ({ path }) => head.entries.get(path)?.sha);
			return;
		}

		const manifest: TreeEntry = {
			content: plan.manifestContent,
			mode: '100644',
			path: MANIFEST_PATH,
			type: 'blob',
		};
		let treeSha = head.treeSha;
		for (const entries of chunk([...plan.entries, manifest])) {
			this.assertAlive();
			({ sha: treeSha } = await api.createTree(treeSha, entries));
		}
		this.assertAlive();
		const { commitMessage, deviceName } = this.options;
		const now = new Date();
		const pad = (value: number) => String(value).padStart(2, '0');
		const fields: Record<string, string> = {
			'{changes}': String(plan.accepted.size),
			'{date}': `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`,
			'{device}': deviceName?.trim() ?? '',
			'{time}': `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
		};
		const format = (template: string) =>
			template
				.replaceAll(
					/\{(?:device|changes|date|time)\}/gu,
					(placeholder) => fields[placeholder] ?? placeholder,
				)
				.trim();
		const message =
			format(commitMessage?.trim() || DEFAULT_COMMIT_MESSAGE) ||
			format(DEFAULT_COMMIT_MESSAGE);
		const created = await api.createCommit(message, treeSha, [headSha]);
		this.assertAlive();

		const commitDate = parseDate(created.committer?.date);
		const current: Attempt = { commitDate, commitSha: created.sha, head, plan, treeSha };
		const { commitSha } = current;
		let outcome: 'ok' | 'not-fast-forward';
		try {
			outcome = await api.updateRef(branch, commitSha);
		} catch (error) {
			// F5: the update may have landed even though its response was lost.
			let landed = false;
			try {
				landed = (await api.getRef(branch))?.object.sha === commitSha;
			} catch {
				// The original error explains the failure better than this check.
			}
			if (!landed) throw error;
			outcome = 'ok';
		}
		if (outcome === 'not-fast-forward') return current;
		await this.finish(groups, current);
	}

	/**
	 * Completes a landed commit. The new snapshot is the attempt's head patched with the applied
	 * changes, without reading the committed tree back: the local SHAs equal the server's (Decision
	 * 4).
	 */
	private async finish(groups: Array<QueuedGroup>, attempt: Attempt) {
		const { commitSha, treeSha, plan, head } = attempt;
		let { commitDate } = attempt;
		// The date is read from the commit only when the createCommit response had none.
		if (commitDate === undefined && !this.disposed)
			try {
				const { committer } = await this.options.api.getCommit(commitSha);
				commitDate = parseDate(committer.date);
			} catch (error) {
				// oxlint-disable-next-line eslint/no-console
				console.warn('GitHub: could not read the commit date', error);
			}
		const result: CommitResult = {
			applied: plan.applied,
			commitDate,
			headSha: commitSha,
			manifest: plan.manifest,
			treeSha,
		};
		const snapshot = Snapshot.patched(head, { ...result, commitDate: commitDate ?? 0 });
		this.head = snapshot;
		try {
			this.options.onCommit?.(result);
		} catch (error) {
			// oxlint-disable-next-line eslint/no-console
			console.warn('GitHub: commit callback failed', error);
		}
		settle(groups, plan, ({ path }) => snapshot.entries.get(path)?.sha);
	}
}
