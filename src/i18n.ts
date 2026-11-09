import type { Snippet } from '@hesprs/sync-engine-sdk';

export type GitHubTranslations = {
	asymmetricStorageUnsupported: string;
	github: string;
	owner: string;
	ownerDescription: string;
	repo: string;
	repoDescription: string;
	branch: string;
	branchDescription: string;
	token: string;
	tokenDescription: string;
	baseDirectory: string;
	baseDirectoryDescription: string;
	commitMessage: string;
	commitMessageDescription: string;
	deviceName: string;
	deviceNameDescription: string;
	pleaseConfigureAccount: string;
	invalidToken: string;
	repoNotFound: string;
	noWriteAccess: string;
	branchNotFound: string;
	fileTooLarge: Snippet<{ key: string; mb: number }>;
};

export const en: GitHubTranslations = {
	asymmetricStorageUnsupported:
		'GitHub requires symmetric storage. Turn off Asymmetric storage in Features before syncing. If the remote was already converted, follow the storage migration instructions first.',
	baseDirectory: 'Base directory',
	baseDirectoryDescription:
		'The folder in the repository that your vault will be synced to. "/" stands for the root of the repository.',
	branch: 'Branch',
	branchDescription: 'The branch to sync to. The branch must already exist.',
	branchNotFound: 'The branch does not exist in the repository.',
	commitMessage: 'Commit message',
	commitMessageDescription:
		'Use {device} for the device name, {changes} for the number of changes, {date} for YYYY-MM-DD and {time} for HH:mm:ss (24-hour). Date and time use the device local time when creating each commit. Leave empty to use the default message.',
	deviceName: 'Device name',
	deviceNameDescription:
		'An optional name for this device, such as Desktop or Phone. Included in commit messages through {device}.',
	fileTooLarge: ({ key, mb }) => `GitHub cannot upload "${key}": it is larger than ${mb} MiB`,
	github: 'GitHub',
	invalidToken: 'The token is invalid or has expired.',
	noWriteAccess: 'The token has no write access to the repository.',
	owner: 'Owner',
	ownerDescription:
		'The user or organization that owns the repository. You can paste the repository URL here to fill both the owner and the repository.',
	pleaseConfigureAccount: 'Please configure the GitHub repository and token first.',
	repo: 'Repository',
	repoDescription: 'The name of the repository, without the owner.',
	repoNotFound: 'The repository was not found, or the token has no access to it.',
	token: 'Token',
	tokenDescription:
		'A fine-grained personal access token limited to this repository, with "Contents: read and write" and "Metadata: read" permissions. The token is stored in the Obsidian keychain.',
};
