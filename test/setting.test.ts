import { clampFileSizeMb, githubStorageSetting, parseOwnerInput } from '@/setting';
import { testKit } from '@hesprs/sync-engine-sdk/dev';
import { expect, test } from 'bun:test';
import type { Settings } from '@hesprs/sync-engine-sdk';
import type { Setting, SettingDefinitionRender, ToggleComponent } from 'obsidian';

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

function storageToggle(remoteFs: string, asymmetricStorage = false) {
	const settings = { asymmetricStorage, remoteFs } as Settings;
	let saves = 0;
	let checks = 0;
	let value = false;
	let onChange: ((next: boolean) => void) | undefined;
	const records = testKit.deferred<boolean>();
	const tree = githubStorageSetting({
		app: {} as never,
		matchLabel: () => ({ text: 'match', tooltip: '' }),
		recordStoreExists: () => {
			checks++;
			return records.promise;
		},
		saveSettings: () => {
			saves++;
			return Promise.resolve();
		},
		settings,
		speedLabel: () => ({ text: 'speed', tooltip: '' }),
		translate: ((key: string) => key) as never,
	});
	const group = tree[1000];
	const node = group[6000];
	if (typeof node !== 'function') throw new TypeError('Expected the asymmetric storage setting');
	const item = node(node as never) as SettingDefinitionRender;
	const toggle = {
		onChange: (callback: (next: boolean) => void) => {
			onChange = callback;
		},
		setValue: (next: boolean): ToggleComponent => {
			const changed = value !== next;
			value = next;
			if (changed) onChange?.(next);
			return toggle as unknown as ToggleComponent;
		},
	};
	item.render(
		{
			addToggle: (render: (toggle: ToggleComponent) => void) => render(toggle as never),
		} as unknown as Setting,
		{} as never,
	);
	return {
		checks: () => checks,
		item,
		records,
		saves: () => saves,
		settings,
		toggle: (next: boolean) => toggle.setValue(next),
		value: () => value,
	};
}

test('asymmetric storage cannot be enabled for GitHub and does not start a migration', () => {
	const control = storageToggle('github');
	control.toggle(true);
	expect(control.value()).toBe(false);
	expect(control.settings.asymmetricStorage).toBe(false);
	expect(control.saves()).toBe(0);
	expect(control.checks()).toBe(0);
	expect(control.item.desc).toBe('asymmetricStorageUnsupported');
});

test('an existing asymmetric setting is preserved until the official migration check completes', async () => {
	const control = storageToggle('github', true);
	expect(control.settings.asymmetricStorage).toBe(true);
	expect(control.value()).toBe(true);
	control.toggle(false);
	expect(control.checks()).toBe(1);
	expect(control.settings.asymmetricStorage).toBe(true);
	expect(control.saves()).toBe(0);
	control.records.resolve(false);
	await testKit.flush();
	expect(control.settings.asymmetricStorage).toBe(false);
	expect(control.saves()).toBe(1);
});

test('other backends retain the migration check, and switching to GitHub blocks activation', async () => {
	const control = storageToggle('webdav');
	expect(control.item.desc).toBe('asymmetricStorageDescription');
	control.toggle(true);
	expect(control.checks()).toBe(1);
	control.records.resolve(false);
	await testKit.flush();
	expect(control.settings.asymmetricStorage).toBe(true);
	expect(control.saves()).toBe(1);
	control.toggle(false);
	await testKit.flush();
	control.settings.remoteFs = 'github';
	control.toggle(true);
	expect(control.value()).toBe(false);
	expect(control.settings.asymmetricStorage).toBe(false);
	expect(control.saves()).toBe(2);
});
