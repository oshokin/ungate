import { afterEach, describe, expect, it, vi } from 'vitest';

import { ProviderSettings } from 'src/database/provider-settings';
import { proxyRequest } from 'src/proxy/anthropic-client';
import { OpenAiClient } from 'src/proxy/openai-client';

describe.each(['claude', 'openai'] as const)('%s HTTP failures', (provider) => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	function send() {
		const body = { model: 'test', messages: [{ role: 'user' as const, content: 'hello' }], max_tokens: 100 };
		ProviderSettings.upsertOAuth(provider, {
			accessToken: 'access',
			refreshToken: 'refresh',
			accountId: 'account',
			expiresAt: Date.now() + 3600000
		});

		return provider === 'claude' ? proxyRequest('/v1/messages', body, {}) : OpenAiClient.proxy(body);
	}

	it.each([true, false])('only forwards validated hints, valid=%s', async (valid) => {
		const fetch = vi.fn().mockResolvedValue(
			Response.json(
				{ error: { type: 'usage_limit_reached', resets_at: valid ? 1900000000 : 1900000000000, message: 'secret' } },
				{
					status: 429,
					headers: {
						'retry-after': valid ? '90' : 'secret',
						'set-cookie': 'secret',
						'x-should-retry': 'false',
						'anthropic-ratelimit-unified-status': 'rejected',
						'anthropic-ratelimit-unified-reset': valid ? '1900000000' : 'secret',
						'anthropic-ratelimit-unified-representative-claim': valid ? '7d_opus' : 'secret'
					}
				}
			)
		);
		vi.stubGlobal('fetch', fetch);
		const { response } = await send();
		expect(response.status).toBe(429);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(response.headers.get('retry-after')).toBe(valid ? '90' : null);
		expect(response.headers.get('x-should-retry')).toBe('false');
		expect(response.headers.get('anthropic-ratelimit-unified-representative-claim')).toBe(
			provider === 'claude' && valid ? '7d_opus' : null
		);
		const body: { error: { resets_at?: number } } = await response.json();
		expect(body.error.resets_at).toBe(provider === 'openai' && valid ? 1900000000 : undefined);
		expect(JSON.stringify([body, Object.fromEntries(response.headers)])).not.toContain('secret');
	});

	it('retains refreshed credentials after a second 401', async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 401 }))
			.mockResolvedValueOnce(Response.json({ access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }))
			.mockResolvedValueOnce(new Response('secret', { status: 401 }));
		vi.stubGlobal('fetch', fetch);
		const { response } = await send();
		expect(response.status).toBe(401);
		const message = await response.text();
		expect(message).not.toContain('secret');
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(ProviderSettings.get(provider)?.accessToken).toBe('fresh');
	});
});
