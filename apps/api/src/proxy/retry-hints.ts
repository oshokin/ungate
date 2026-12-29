export function retryHeaders(response: Response, provider: 'claude' | 'openai'): Record<string, string> {
	const result: Record<string, string> = {};
	const retry = response.headers.get('retry-after');
	if (retry && (/^\d{1,10}$/.test(retry) || (new Date(retry).toUTCString() === retry && retry.endsWith(' GMT')))) {
		result['retry-after'] = retry;
	}
	if (response.status !== 429) return result;

	const copy = (key: string, pattern: RegExp): void => {
		const value = response.headers.get(key);
		if (value && pattern.test(value)) result[key] = value;
	};
	copy('retry-after-ms', /^\d{1,13}$/);
	copy('x-should-retry', /^(true|false)$/);
	if (provider === 'claude') {
		copy('anthropic-ratelimit-unified-status', /^rejected$/);
		copy('anthropic-ratelimit-unified-reset', /^[1-9]\d{0,9}$/);
		copy('anthropic-ratelimit-unified-representative-claim', /^(5h|7d|7d_opus|7d_sonnet|overage)$/);
	}

	return result;
}

export function codexLimitError(text: string): { message: string; type: string; resets_at?: number } {
	try {
		const error = (JSON.parse(text) as { error?: { type?: unknown; resets_at?: unknown } })?.error;
		if (error?.type === 'usage_limit_reached') {
			const reset = error.resets_at;

			return {
				message: 'ChatGPT usage limit reached',
				type: 'usage_limit_reached',
				...(typeof reset === 'number' && Number.isInteger(reset) && reset > 0 && reset < 1e10 ? { resets_at: reset } : {})
			};
		}
	} catch {
		// A gateway may return HTML. Never echo it or infer a subscription reset.
	}

	return { message: 'Rate limited', type: 'rate_limit_error' };
}
