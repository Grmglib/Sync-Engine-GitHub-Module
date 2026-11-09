import { normalizeKey } from '@/shared/path';
import { setNeedMigration, settingEntry as s } from '@hesprs/sync-engine-sdk';
import { Notice, SecretComponent } from 'obsidian';
import type { GitHubSettings } from '@';
import type { GitHubTranslations } from '@/i18n';
import type {
	CallableOrObjectTree,
	LabelDefinition,
	MaybePromise,
	SelectFromContext,
	Settings,
	Translate,
	Translations,
} from '@hesprs/sync-engine-sdk';
import type { App, SettingGroupItem, TextComponent } from 'obsidian';

export const MIN_FILE_SIZE_MB = 1;
export const MAX_FILE_SIZE_MB = 95;

/** Splits a pasted repository URL such as `https://github.com/o/r.git` into owner and repo. */
export function parseOwnerInput(input: string): { owner: string; repo?: string } {
	const value = input.trim();
	const match =
		/^(?:https?:\/\/)?(?:www\.)?github\.com\/(?<owner>[^/\s?#]+)(?:\/(?<repo>[^/\s?#]+))?/iu.exec(
			value,
		);
	if (!match) return { owner: value };
	const { owner = '', repo: rawRepo } = match.groups ?? {};
	const repo = rawRepo?.replace(/\.git$/iu, '');
	return repo ? { owner, repo } : { owner };
}

/** Clamps the size setting to 1-95 MB; unparsable input falls back to `fallback`. */
export function clampFileSizeMb(input: string | number, fallback: number): number {
	const value = typeof input === 'number' ? input : Number(input.trim());
	if (input === '' || !Number.isFinite(value)) return fallback;
	return Math.min(MAX_FILE_SIZE_MB, Math.max(MIN_FILE_SIZE_MB, Math.round(value)));
}

/** Patches the core toggle without bypassing its migration checks for existing storage. */
export function githubStorageSetting(
	ctx: SelectFromContext<{
		app: App;
		settings: Settings;
		translate: Translate<Translations & GitHubTranslations>;
		saveSettings: () => Promise<void>;
		recordStoreExists: () => MaybePromise<boolean>;
		matchLabel: () => LabelDefinition;
		speedLabel: () => LabelDefinition;
	}>,
): CallableOrObjectTree {
	const { settings, translate, saveSettings, recordStoreExists, matchLabel, speedLabel } = ctx;
	return {
		1000: {
			6000: s(() => ({
				desc:
					settings.remoteFs === 'github'
						? translate('asymmetricStorageUnsupported')
						: translate('asymmetricStorageDescription'),
				labels: [matchLabel(), speedLabel()],
				name: translate('asymmetricStorage'),
				render: (setting) => {
					setting.addToggle((toggle) =>
						setNeedMigration(ctx, {
							apply: (value) => {
								if (value && settings.remoteFs === 'github') {
									toggle.setValue(settings.asymmetricStorage);
									new Notice(translate('asymmetricStorageUnsupported'));
									return;
								}
								if (settings.asymmetricStorage === value) return;
								settings.asymmetricStorage = value;
								return saveSettings();
							},
							content: (value) => translate('asymmetricStorageMigration', value),
							needMigration: (value) =>
								settings.asymmetricStorage !== value &&
								!(value && settings.remoteFs === 'github') &&
								recordStoreExists(),
							toggle: toggle.setValue(settings.asymmetricStorage),
						}),
					);
				},
			})),
		},
	};
}

export default function githubSetting(
	{
		translate,
		saveSettings,
		app,
	}: { translate: Translate<GitHubTranslations>; saveSettings: () => Promise<void>; app: App },
	settings: GitHubSettings,
): CallableOrObjectTree {
	let repoText: TextComponent | undefined;
	/** Shows the current value, and on blur applies the input and shows the stored result. */
	const bindText = (
		text: TextComponent,
		current: () => string,
		apply: (value: string) => string,
	) => {
		text.setValue(current());
		text.inputEl.addEventListener('blur', () => {
			text.setValue(apply(text.getValue()));
			void saveSettings();
		});
		return text;
	};
	return {
		838: s(
			(self) => ({
				heading: translate('github'),
				items: Object.values(self).map((node) => node(node) as SettingGroupItem),
				type: 'group',
			}),
			{
				1000: s(() => ({
					desc: translate('ownerDescription'),
					name: translate('owner'),
					render: (setting) => {
						setting.addText((text) =>
							bindText(
								text,
								() => settings.owner,
								(value) => {
									const { owner, repo } = parseOwnerInput(value);
									settings.owner = owner;
									if (repo !== undefined) {
										settings.repo = repo;
										repoText?.setValue(repo);
									}
									return owner;
								},
							),
						);
					},
				})),
				2000: s(() => ({
					desc: translate('repoDescription'),
					name: translate('repo'),
					render: (setting) => {
						setting.addText((text) => {
							repoText = bindText(
								text,
								() => settings.repo,
								(value) => (settings.repo = value.trim()),
							);
						});
					},
				})),
				3000: s(() => ({
					desc: translate('branchDescription'),
					name: translate('branch'),
					render: (setting) => {
						setting.addText((text) =>
							bindText(
								text,
								() => settings.branch,
								(value) => (settings.branch = value.trim()),
							),
						);
					},
				})),
				4000: s(() => ({
					desc: translate('tokenDescription'),
					name: translate('token'),
					render: (setting) => {
						setting.addComponent((element) =>
							new SecretComponent(app, element)
								.setValue(settings.token)
								.onChange((token) => {
									settings.token = token ?? '';
									void saveSettings();
								}),
						);
					},
				})),
				5000: s(() => ({
					desc: translate('baseDirectoryDescription'),
					name: translate('baseDirectory'),
					render: (setting) => {
						setting.addText((text) =>
							bindText(
								text,
								() => settings.baseDirectory,
								(value) =>
									(settings.baseDirectory =
										normalizeKey(value.trim(), true) || '/'),
							),
						);
					},
				})),
				6000: s(() => ({
					desc: translate('maxFileSizeDescription'),
					name: translate('maxFileSize'),
					render: (setting) => {
						setting.addText((text) => {
							text.inputEl.type = 'number';
							text.inputEl.min = String(MIN_FILE_SIZE_MB);
							text.inputEl.max = String(MAX_FILE_SIZE_MB);
							bindText(
								text,
								() => String(settings.maxFileSizeMb),
								(value) =>
									String(
										(settings.maxFileSizeMb = clampFileSizeMb(
											value,
											settings.maxFileSizeMb,
										)),
									),
							);
						});
					},
				})),
			},
		),
	};
}
