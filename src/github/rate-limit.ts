import type { Request } from '@hesprs/sync-engine-sdk';

const MAX_WAIT_SECONDS = 60;
const MAX_WAITS = 2;
/**
 * The core retry repeats a 429 unless its `retry-after` exceeds 180 s, which would restart these
 * waits.
 */
const BEYOND_CORE_RETRY_SECONDS = 181;

export type RateLimitOptions = {
	/** Reports each wait and each give-up, for example to the console and the sync log. */
	log?: (message: string) => void;
	/**
	 * Aborters of the waits in progress; calling one ends its wait at once, as when a sync is
	 * cancelled.
	 */
	waits?: Set<() => void>;
};

function getHeader(headers: Record<string, string>, name: string): string | undefined {
	for (const [key, value] of Object.entries(headers))
		if (key.toLowerCase() === name) return value;
}

/** Waits `ms` milliseconds; resolves `false` when aborted through `waits` before that. */
function wait(ms: number, waits: Set<() => void> | undefined): Promise<boolean> {
	return new Promise((resolve) => {
		const state: { timer?: ReturnType<typeof setTimeout> } = {};
		const done = (completed: boolean) => {
			waits?.delete(abort);
			clearTimeout(state.timer);
			resolve(completed);
		};
		const abort = () => done(false);
		// The aborter is registered first, because a timer may fire synchronously in tests.
		waits?.add(abort);
		state.timer = setTimeout(() => done(true), ms);
	});
}

function describe(url: string, method = 'GET'): string {
	try {
		return `${method} ${new URL(url).pathname}`;
	} catch {
		return `${method} ${url}`;
	}
}

/**
 * Waits for the rate limits of GitHub itself, because the core retry cannot be relied on to wait
 * (it passes `retry-after` seconds to a sleep that takes milliseconds).
 *
 * A 403 or 429 response with `retry-after` or `x-ratelimit-remaining: 0` is a rate limit. When the
 * wait is at most 60 s, the middleware waits and repeats the request, at most 2 waits in total. A
 * wait ends early when it is aborted through `waits`. When the wait is longer, the limit is still
 * active after 2 waits, or a wait was aborted, it gives up with a 429 whose `retry-after` is above
 * 180 s, so the core retry returns it instead of starting these waits again. Other responses pass
 * through.
 */
export default function githubRateLimitMiddleware(
	request: Request,
	{ log, waits }: RateLimitOptions = {},
): Request {
	return async (url, params) => {
		for (let count = 0; ; count++) {
			const response = await request(url, params);
			if (response.status !== 403 && response.status !== 429) return response;
			const { headers } = response;
			const retryAfter = getHeader(headers, 'retry-after');
			const exhausted = getHeader(headers, 'x-ratelimit-remaining') === '0';
			if (retryAfter === undefined && !exhausted) return response;
			let seconds = Number(retryAfter);
			if (retryAfter === undefined || !Number.isFinite(seconds)) {
				const reset = Number(getHeader(headers, 'x-ratelimit-reset'));
				seconds = Number.isFinite(reset)
					? Math.max(1, Math.ceil(reset - Date.now() / 1000))
					: 60;
			}
			const target = describe(url, params?.method);
			const giveUp = (reason: string) => {
				log?.(`GitHub rate limit on ${target}: ${reason}, try again in ${seconds} s.`);
				return {
					...response,
					headers: {
						...headers,
						'retry-after': String(Math.max(seconds, BEYOND_CORE_RETRY_SECONDS)),
					},
					status: 429,
				};
			};
			if (seconds > MAX_WAIT_SECONDS) return giveUp('the wait is too long');
			if (count >= MAX_WAITS) return giveUp(`still limited after ${MAX_WAITS} waits`);
			log?.(
				`GitHub rate limit on ${target}: waiting ${seconds} s (${count + 1}/${MAX_WAITS}).`,
			);
			if (!(await wait(seconds * 1000, waits))) return giveUp('the wait was cancelled');
		}
	};
}
