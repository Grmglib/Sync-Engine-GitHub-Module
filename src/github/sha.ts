import { concatBinary } from '@/shared/binary';
import type { Binary } from '@hesprs/sync-engine-sdk';

const encoder = new TextEncoder();

/**
 * Computes the git blob SHA-1 of a file: `SHA-1("blob " + byteLength + "\0" + bytes)`, lowercase
 * hex.
 */
export default async function gitBlobSha(bytes: Binary): Promise<string> {
	const header = encoder.encode(`blob ${bytes.byteLength}\0`);
	const digest = await crypto.subtle.digest('SHA-1', concatBinary([header, bytes]));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
		'',
	);
}
