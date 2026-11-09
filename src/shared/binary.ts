// Copied from hesprs/sync-engine packages/shared/src/binary.ts at 5fd0028, MIT License, Copyright (c) Hēsperus.
import type { Binary } from '@hesprs/sync-engine-sdk';

/**
 * Concatenates the given binaries; a lone `Uint8Array` is returned as-is, so the result may alias
 * the input.
 */
export function concatBinary(arrays: ReadonlyArray<BufferSource>): Binary {
	if (arrays.length === 1) {
		const [only] = arrays;
		if (only instanceof Uint8Array) return only as Binary;
		if (only instanceof ArrayBuffer) return new Uint8Array(only);
	}
	const totalLength = arrays.reduce((sum, array) => sum + array.byteLength, 0);
	const result = new Uint8Array(totalLength);
	let offset = 0;
	for (const array of arrays) {
		const view =
			array instanceof ArrayBuffer
				? new Uint8Array(array)
				: new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
		result.set(view, offset);
		offset += array.byteLength;
	}
	return result;
}

/** Bytes per `String.fromCodePoint` call; small enough for the argument limit of `apply`. */
const BASE64_CHUNK = 0x80_00;

/**
 * Encodes in chunks, because one string per byte of a large file blocks the UI thread and exhausts
 * memory.
 */
export function encodeBase64(bytes: Binary): string {
	let binary = '';
	for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK)
		binary += String.fromCodePoint.apply(
			undefined,
			bytes.subarray(offset, offset + BASE64_CHUNK) as unknown as Array<number>,
		);
	return btoa(binary);
}
export function decodeBase64(value: string): Binary {
	const binary = atob(value);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++)
		bytes[index] = binary.codePointAt(index) as number;
	return bytes;
}

/** Collects every chunk of a stream into one Binary, releasing the reader lock when done. */
export async function collectStreamToBinary(source: ReadableStream<Binary>): Promise<Binary> {
	const reader = source.getReader();
	const chunks: Array<Binary> = [];
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			chunks.push(value);
		}
		return concatBinary(chunks);
	} finally {
		reader.releaseLock();
	}
}
