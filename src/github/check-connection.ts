import GitHubApi, { GitHubApiError } from '@/github/api';
import { toError } from '@/shared/error';
import type { Request } from '@hesprs/sync-engine-sdk';

export type GitHubConnectionOptions = { owner: string; repo: string; branch: string };

type ConnectionMessage = 'invalidToken' | 'repoNotFound' | 'noWriteAccess' | 'branchNotFound';

export async function checkConnection(
	{ owner, repo, branch }: GitHubConnectionOptions,
	request: Request,
	translate: (key: ConnectionMessage) => string,
): Promise<void | Error> {
	try {
		const api = new GitHubApi({ owner, repo, request });
		let info;
		try {
			info = await api.getRepo();
		} catch (error) {
			if (error instanceof GitHubApiError) {
				if (error.status === 401) return new Error(translate('invalidToken'));
				if (error.status === 404) return new Error(translate('repoNotFound'));
			}
			throw error;
		}
		if (info.permissions?.push === false) return new Error(translate('noWriteAccess'));
		const ref = await api.getRef(branch);
		if (ref) return;
		// An empty repository is initialized by the first sync.
		if (info.size === 0) return;
		return new Error(translate('branchNotFound'));
	} catch (error) {
		return toError(error);
	}
}
