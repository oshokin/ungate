import { afterEach, describe, expect, it, vi } from 'vitest';

import { OAuth } from 'src/auth/oauth';
import { ProviderSettings } from 'src/database/provider-settings';

describe('auth-oauth-lifecycle', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it.each(['network', 'server', 'rate-limit', 'invalid-response'])(
		'preserves unexpired access on transient %s refresh failure',
		async (failure) => {
			vi.useFakeTimers();
			vi.setSystemTime(1_000_000);
			ProviderSettings.upsertOAuth('claude', { accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 60_000 });
			const fetchMock = vi.fn();
			if (failure === 'network') fetchMock.mockRejectedValue(new TypeError('offline'));
			else
				fetchMock.mockResolvedValue(
					new Response(failure === 'invalid-response' ? '{}' : 'unavailable', {
						status: failure === 'server' ? 503 : failure === 'rate-limit' ? 429 : 200
					})
				);
			vi.stubGlobal('fetch', fetchMock);
			const preserved = await OAuth.getValidToken();
			expect(preserved?.accessToken).toBe('access');
			vi.advanceTimersByTime(60_000);
			const expired = await OAuth.getValidToken();
			expect(expired).toBeNull();
		}
	);

	it.each([401, 400])('does not fall back after credential rejection %s', async (status) => {
		ProviderSettings.upsertOAuth('claude', { accessToken: 'access', refreshToken: 'refresh', expiresAt: Date.now() + 60_000 });
		vi.stubGlobal(
			'fetch',
			vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status })))
		);
		const proactive = await OAuth.getValidToken();
		const forced = await OAuth.refreshToken('refresh');
		expect(proactive).toBeNull();
		expect(forced).toBeNull();
	});

	it.each(['logout', 'relogin', 'expiry'])('rechecks credentials after a shared refresh flight races %s', async (race) => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		ProviderSettings.upsertOAuth('claude', { accessToken: 'old', refreshToken: 'refresh', expiresAt: Date.now() + 60_000 });
		let resolve!: (response: Response) => void;
		const fetchMock = vi.fn(
			() =>
				new Promise<Response>((done) => {
					resolve = done;
				})
		);
		vi.stubGlobal('fetch', fetchMock);
		const first = OAuth.getValidToken();
		const second = OAuth.getValidToken();
		expect(fetchMock).toHaveBeenCalledTimes(1);
		if (race === 'logout') OAuth.logout();
		if (race === 'relogin')
			ProviderSettings.upsertOAuth('claude', {
				accessToken: 'new',
				refreshToken: 'new-refresh',
				expiresAt: Date.now() + 600_000
			});
		if (race === 'expiry') vi.advanceTimersByTime(60_000);
		resolve(new Response('unavailable', { status: 503 }));
		const tokens = await Promise.all([first, second]);
		expect(tokens.map((token) => token?.accessToken ?? null)).toEqual([null, null]);
		// A settled flight must not suppress a later attempt.
		ProviderSettings.upsertOAuth('claude', { accessToken: 'retry', refreshToken: 'refresh', expiresAt: Date.now() - 1 });
		const retry = OAuth.getValidToken();
		expect(fetchMock).toHaveBeenCalledTimes(2);
		resolve(new Response('unavailable', { status: 503 }));
		const retried = await retry;
		expect(retried).toBeNull();
	});

	it.each(['logout', 'relogin'])('does not overwrite credentials when successful refresh races %s', async (race) => {
		ProviderSettings.upsertOAuth('claude', { accessToken: 'old', refreshToken: 'refresh', expiresAt: Date.now() + 60_000 });
		let resolve!: (response: Response) => void;
		const fetchMock = vi.fn(
			() =>
				new Promise<Response>((done) => {
					resolve = done;
				})
		);
		vi.stubGlobal('fetch', fetchMock);
		const first = OAuth.getValidToken();
		const second = OAuth.getValidToken();
		if (race === 'logout') OAuth.logout();
		else
			ProviderSettings.upsertOAuth('claude', {
				accessToken: 'new',
				refreshToken: 'new-refresh',
				expiresAt: Date.now() + 600_000
			});
		resolve(new Response(JSON.stringify({ access_token: 'stale', refresh_token: 'stale-refresh', expires_in: 3600 })));
		const tokens = await Promise.all([first, second]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(tokens.map((token) => token?.accessToken ?? null)).toEqual([null, null]);
		expect(ProviderSettings.get('claude')?.accessToken ?? null).toBe(race === 'relogin' ? 'new' : null);
	});

	it('returns unauthenticated status when row missing', () => {
		expect(OAuth.getAuthStatus()).toEqual({ authenticated: false });
	});

	it('returns authenticated status with email and can logout', () => {
		ProviderSettings.upsertOAuth('claude', {
			accessToken: 'access',
			refreshToken: 'refresh',
			expiresAt: Date.now() + 10 * 60_000,
			email: 'user@example.com'
		});
		expect(OAuth.getAuthStatus()).toEqual({ authenticated: true, email: 'user@example.com' });

		OAuth.logout();
		expect(ProviderSettings.get('claude')).toBeUndefined();
	});

	it('returns valid token when not expired and null when no row', async () => {
		const now = Date.now();
		ProviderSettings.upsertOAuth('claude', {
			accessToken: 'a',
			refreshToken: 'r',
			expiresAt: now + 10 * 60_000
		});

		const token = await OAuth.getValidToken();
		expect(token?.accessToken).toBe('a');

		ProviderSettings.remove('claude');
		const missing = await OAuth.getValidToken();
		expect(missing).toBeNull();
	});
});
