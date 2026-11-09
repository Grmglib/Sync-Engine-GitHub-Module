import type { Request } from '@hesprs/sync-engine-sdk';

export default function githubAuthMiddleware(request: Request, token: string): Request {
	return async (url, params) => {
		const headers = params?.headers ?? {};
		const hasAccept = Object.keys(headers).some((name) => name.toLowerCase() === 'accept');
		return request(url, {
			...params,
			headers: {
				...(hasAccept ? {} : { Accept: 'application/vnd.github+json' }),
				...headers,
				Authorization: `Bearer ${token}`,
				'X-GitHub-Api-Version': '2022-11-28',
			},
		});
	};
}
