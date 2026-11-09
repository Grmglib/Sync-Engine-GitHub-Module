// Copied from hesprs/sync-engine packages/shared/src/path.ts at 5fd0028, MIT License, Copyright (c) Hēsperus.
// #region Normalize Path
export function normalizeKey(path: string, isDir: boolean) {
	const noSlashes = path
		.normalize('NFC')
		.split('/')
		.filter((segment) => segment !== '')
		.join('/');
	return isDir ? `${noSlashes}/` : noSlashes;
}
// #endregion ======================================================================

// #region File key potations
export function dirname(key: string) {
	if (key === '/') return '/';
	if (key.endsWith('/')) key = key.slice(0, -1);
	const lastSlashIndex = key.lastIndexOf('/');
	return lastSlashIndex <= 0 ? '/' : key.slice(0, lastSlashIndex + 1);
}

export function basename(key: string): string {
	if (key === '/') return '';
	if (key.endsWith('/')) key = key.slice(0, -1);
	const lastSlashIndex = key.lastIndexOf('/');
	return key.slice(lastSlashIndex + 1);
}

export function stripEndSlash(key: string) {
	if (key.endsWith('/')) return key.slice(0, -1);
	return key;
}

export function isSub(parent: string, sub: string, include = false) {
	if (sub === parent) return include;
	return parent === '/' || (sub.startsWith(parent) && sub.length > parent.length);
}

export function isFolder(key: string) {
	return key.endsWith('/');
}
