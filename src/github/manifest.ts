import type { Binary } from '@hesprs/sync-engine-sdk';

export const MANIFEST_PATH = '.sync-engine-github/manifest.json';

export type ManifestFileMeta = { mtime?: string; ctime?: string };
export type Manifest = {
	version: 1;
	files: Record<string, ManifestFileMeta>;
	folders: Array<string>;
};

const decoder = new TextDecoder();

export function emptyManifest(): Manifest {
	return { files: {}, folders: [], version: 1 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanMeta(value: unknown): ManifestFileMeta {
	const meta: ManifestFileMeta = {};
	if (!isRecord(value)) return meta;
	if (typeof value.mtime === 'string') meta.mtime = value.mtime;
	if (typeof value.ctime === 'string') meta.ctime = value.ctime;
	return meta;
}

/**
 * Parses the bytes of the manifest blob. Missing or invalid input gives an empty manifest and a
 * `console.warn`; it never throws, so a broken manifest falls back to commit dates.
 */
export function parseManifest(bytes: Binary | undefined): Manifest {
	if (!bytes) {
		// oxlint-disable-next-line eslint/no-console
		console.warn('GitHub manifest is missing, falling back to commit dates');
		return emptyManifest();
	}
	try {
		const parsed: unknown = JSON.parse(decoder.decode(bytes));
		if (!isRecord(parsed) || parsed.version !== 1) throw new Error('Unsupported manifest');
		const files = isRecord(parsed.files) ? parsed.files : {};
		const folders = Array.isArray(parsed.folders) ? parsed.folders : [];
		return {
			// `fromEntries` defines own properties, so a path named `__proto__` is safe.
			files: Object.fromEntries(
				Object.entries(files).map(([path, meta]) => [path, cleanMeta(meta)]),
			),
			folders: folders.filter((folder): folder is string => typeof folder === 'string'),
			version: 1,
		};
	} catch (error) {
		// oxlint-disable-next-line eslint/no-console
		console.warn('GitHub manifest is invalid, falling back to commit dates', error);
		return emptyManifest();
	}
}

/**
 * Serializes the manifest with a stable key order and one file per line, so an unchanged manifest
 * always produces the same blob.
 */
export function serializeManifest({ files, folders }: Manifest): string {
	const fileLines = Object.keys(files)
		.sort()
		.map((path) => {
			const { mtime, ctime } = files[path] ?? {};
			const meta = {
				...(mtime === undefined ? {} : { mtime }),
				...(ctime === undefined ? {} : { ctime }),
			};
			return `    ${JSON.stringify(path)}: ${JSON.stringify(meta)}`;
		});
	const folderLines = [...new Set(folders)].sort().map((path) => `    ${JSON.stringify(path)}`);
	const block = (lines: Array<string>, open: string, close: string) =>
		lines.length ? `${open}\n${lines.join(',\n')}\n  ${close}` : `${open}${close}`;
	return `{\n  "version": 1,\n  "files": ${block(fileLines, '{', '}')},\n  "folders": ${block(folderLines, '[', ']')}\n}\n`;
}

/** Looks up the metadata of one repository path, ignoring inherited object properties. */
export function getFileMeta(manifest: Manifest, path: string): ManifestFileMeta | undefined {
	return Object.hasOwn(manifest.files, path) ? manifest.files[path] : undefined;
}

/** Parses a manifest time (a millisecond integer as a string); invalid values give `undefined`. */
export function parseTime(value: string | undefined): number | undefined {
	if (value === undefined) return;
	const time = Number(value);
	return Number.isFinite(time) && time > 0 ? time : undefined;
}
