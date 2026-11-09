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
	maxFileSize: string;
	maxFileSizeDescription: string;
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
	fileTooLarge: ({ key, mb }) => `GitHub cannot upload "${key}": it is larger than ${mb} MB`,
	github: 'GitHub',
	invalidToken: 'The token is invalid or has expired.',
	maxFileSize: 'Maximum file size (MB)',
	maxFileSizeDescription:
		'Files larger than this are not uploaded. Enter a value from 1 to 95, because GitHub rejects files over 100 MB.',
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
