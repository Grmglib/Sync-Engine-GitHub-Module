import { clampFileSizeMb, parseOwnerInput } from '@/setting';
import { expect, test } from 'bun:test';

test('owner input: a plain name stays the owner', () => {
	expect(parseOwnerInput('  octo ')).toEqual({ owner: 'octo' });
});

test('owner input: repository URLs fill owner and repo', () => {
	for (const input of [
		'https://github.com/o/r',
		'github.com/o/r',
		'https://github.com/o/r.git',
		'github.com/o/r.git',
		' https://www.github.com/o/r/tree/main ',
	])
		expect(parseOwnerInput(input)).toEqual({ owner: 'o', repo: 'r' });
});

test('owner input: an owner-only URL fills just the owner', () => {
	expect(parseOwnerInput('https://github.com/o')).toEqual({ owner: 'o' });
});

test('size is clamped to 1-95', () => {
	expect(clampFileSizeMb('0', 50)).toBe(1);
	expect(clampFileSizeMb('-5', 50)).toBe(1);
	expect(clampFileSizeMb('500', 50)).toBe(95);
	expect(clampFileSizeMb('42', 50)).toBe(42);
	expect(clampFileSizeMb(10.4, 50)).toBe(10);
});

test('unparsable size keeps the fallback', () => {
	expect(clampFileSizeMb('abc', 30)).toBe(30);
	expect(clampFileSizeMb('', 30)).toBe(30);
});
