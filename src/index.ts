import githubAuthMiddleware from '@/github/auth';
import { checkConnection } from '@/github/check-connection';
import { DEFAULT_COMMIT_MESSAGE } from '@/github/committer';
import GitHubFs from '@/github/fs';
import githubRateLimitMiddleware from '@/github/rate-limit';
import { en } from '@/i18n';
import githubSetting, { githubStorageSetting } from '@/setting';
import { normalizeKey } from '@/shared/path';
import { digOriginal, prefixWrapper } from '@hesprs/sync-engine-sdk';
import type { GitHubTranslations } from '@/i18n';
import type {
	Dispatch,
	Events,
	FsWrapperEntry,
	LabelDefinition,
	MaybePromise,
	On,
	ObsidianLanguageCode,
	RemoteFsEntry,
	RemoteRequestMiddlewareEntry,
	SelectFromContext,
	SettingEntry,
	Settings,
	Translate,
	TranslationResource,
	Translations,
} from '@hesprs/sync-engine-sdk';
import type { App } from 'obsidian';

export type GitHubSettings = {
	owner: string;
	repo: string;
	branch: string;
	/** The name of the secret in the secret storage, not the token itself. */
	token: string;
	baseDirectory: string;
	commitMessage: string;
	deviceName: string;
};

export default class GitHub {
	private readonly cleanup: Array<() => void> = [];
	/** Weak, so instances of finished syncs can be collected. */
	private readonly instances = new Set<WeakRef<GitHubFs>>();
	/** Aborters of the rate limit waits in progress, ended when a sync is cancelled. */
	private readonly waits = new Set<() => void>();

	constructor(
		private readonly ctx: SelectFromContext<{
			translate: Translate<Translations & GitHubTranslations>;
			registerRemoteFs: (id: string, entry: RemoteFsEntry) => () => void;
			app: App;
			registerRemoteFsWrapper: (entry: FsWrapperEntry) => () => void;
			registerSetting: (entry: SettingEntry) => () => void;
			registerI18n: (lang: ObsidianLanguageCode, translations: TranslationResource) => void;
			registerRemoteRequestMiddleware: (entry: RemoteRequestMiddlewareEntry) => () => void;
			settings: Settings;
			saveSettings: () => Promise<void>;
			recordStoreExists: () => MaybePromise<boolean>;
			matchLabel: () => LabelDefinition;
			speedLabel: () => LabelDefinition;
			on?: On<Events>;
			dispatch?: Dispatch<Events>;
		}>,
	) {
		ctx.registerI18n('en', en);
	}

	readonly moduleSettings: GitHubSettings = {
		baseDirectory: '/',
		branch: 'main',
		commitMessage: DEFAULT_COMMIT_MESSAGE,
		deviceName: '',
		owner: '',
		repo: '',
		token: '',
	};

	declare settings: Settings;

	readonly start = () => {
		const {
			translate,
			registerRemoteFs,
			app: { secretStorage },
			registerRemoteFsWrapper,
			registerSetting,
			registerRemoteRequestMiddleware,
			on,
			dispatch,
		} = this.ctx;
		const log = (message: string) => {
			// oxlint-disable-next-line eslint/no-console
			console.info(message);
			dispatch?.('logSync', message);
		};
		const stopCancelled = on?.('syncCanceled', () => {
			for (const abort of this.waits) abort();
		});
		if (stopCancelled) this.cleanup.push(stopCancelled);
		const assertCompatible = () => {
			if (this.settings.asymmetricStorage)
				throw new Error(translate('asymmetricStorageUnsupported'));
		};
		const guard = () => {
			const { owner, repo, token } = this.moduleSettings;
			if (!owner || !repo || !token) throw new Error(translate('pleaseConfigureAccount'));
			return this.moduleSettings;
		};
		this.cleanup.push(
			registerRemoteFs('github', {
				checkConnection: (request) => {
					assertCompatible();
					const { owner, repo, branch } = guard();
					return checkConnection({ branch, owner, repo }, request, translate);
				},
				instantiate: (request) => {
					const { owner, repo, branch, commitMessage, deviceName } = guard();
					const fs = new GitHubFs({
						branch,
						commitMessage,
						deviceName,
						fileTooLarge: (key, mb) => translate('fileTooLarge', { key, mb }),
						log,
						owner,
						repo,
						// Keep getUid available for the core's migration checks, but block incompatible I/O.
						request: (url, params) => {
							assertCompatible();
							return request(url, params);
						},
					});
					for (const ref of this.instances) if (!ref.deref()) this.instances.delete(ref);
					this.instances.add(new WeakRef(fs));
					return fs;
				},
				prettyName: () => translate('github'),
			}),
			registerRemoteRequestMiddleware({
				apply: (request) => {
					if (this.settings.remoteFs !== 'github') return;
					const { token: name } = this.moduleSettings;
					const token = name ? secretStorage.getSecret(name) : undefined;
					if (!token) throw new Error(translate('pleaseConfigureAccount'));
					return githubAuthMiddleware(request, token);
				},
				priority: 307,
			}),
			registerRemoteRequestMiddleware({
				apply: (request) => {
					if (this.settings.remoteFs !== 'github') return;
					return githubRateLimitMiddleware(request, { log, waits: this.waits });
				},
				priority: 309,
			}),
			registerRemoteFsWrapper({
				apply: (fs) => {
					if (digOriginal(fs) instanceof GitHubFs)
						return prefixWrapper(
							fs,
							normalizeKey(this.moduleSettings.baseDirectory, true) || '/',
						);
				},
				priority: 6338,
			}),
			registerSetting({ apply: githubSetting(this.ctx, this.moduleSettings), priority: 838 }),
			registerSetting({ apply: githubStorageSetting(this.ctx), priority: 1001 }),
		);
	};

	readonly dispose = () => {
		this.cleanup.forEach((fn) => fn());
		this.cleanup.length = 0;
		for (const abort of this.waits) abort();
		for (const ref of this.instances) ref.deref()?.dispose();
		this.instances.clear();
	};
}
