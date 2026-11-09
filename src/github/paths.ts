import { normalizeKey } from '@/shared/path';

export const RESERVED_DIR = '.sync-engine-github';

/**
 * Converts a unified key to a repository path with no trailing slash; the root becomes an empty
 * string.
 */
export function toRepoPath(key: string): string {
	return normalizeKey(key, false);
}

/** Converts a repository path to a unified, NFC-normalized key. */
export function toKey(path: string, isDir: boolean): string {
	return normalizeKey(path, isDir);
}

/** Whether a key or repository path is the reserved folder (or a child of it). */
export function isReserved(pathOrKey: string): boolean {
	return pathOrKey === RESERVED_DIR || pathOrKey.startsWith(`${RESERVED_DIR}/`);
}
