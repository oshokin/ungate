/* eslint-disable @typescript-eslint/unbound-method -- These methods are replaced with vi.fn mocks above. */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('src/database/provider-settings', () => ({ ProviderSettings: { get: vi.fn() } }));
vi.mock('src/auth/oauth', () => ({ OAuth: { getValidToken: vi.fn() } }));
vi.mock('src/auth/openai', () => ({ OpenAIOAuthService: { getValidToken: vi.fn() } }));

import { OAuth } from 'src/auth/oauth';
import { ProviderSettings } from 'src/database/provider-settings';
import { SubscriptionUsageService } from 'src/usage/subscription-usage';
import { mergeUsageWindows, parseClaudeUsage, parseOpenAiUsage } from 'src/usage/parsers';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('account-bound usage snapshots', () => {
	it('applies partial endpoint updates and clears all explicitly retired windows', async () => {
		vi.mocked(ProviderSettings.get).mockImplementation((provider) => provider === 'claude' ? ({ accessToken: 'secret' } as ReturnType<typeof ProviderSettings.get>) : undefined);
		vi.mocked(OAuth.getValidToken).mockResolvedValue({ accessToken: 'secret', refreshToken: '', expiresAt: Date.now() + 3600000, isExpired: false });
		vi.stubGlobal('fetch', vi.fn()
			.mockResolvedValueOnce(Response.json({ five_hour: { utilization: 20 }, seven_day: { utilization: 40 } }))
			.mockResolvedValueOnce(Response.json({ five_hour: { utilization: 30 } }))
			.mockResolvedValueOnce(Response.json({ five_hour: null, seven_day: { utilization: null } })));
		const service = new SubscriptionUsageService();
		await service.read(true);
		expect((await service.read(true, true)).providers[0].windows.map((window) => window.usedPercent)).toEqual([30, 40]);
		expect((await service.read(true, true)).providers[0]).toMatchObject({ status: 'unavailable', windows: [], stale: false });
	});

	it.each(['claude', 'openai'] as const)('distinguishes omitted and null %s windows', (provider) => {
		const payload = provider === 'claude'
			? { five_hour: { utilization: 20 }, seven_day_sonnet: { utilization: 40 } }
			: { rate_limit: { primary_window: { used_percent: 20 }, secondary_window: { used_percent: 40 } } };
		const parse = provider === 'claude' ? parseClaudeUsage : parseOpenAiUsage;
		const previous = parse(payload);
		expect(mergeUsageWindows(provider, {}, previous, [])).toEqual(previous);
		const cleared = provider === 'claude' ? { seven_day_sonnet: null } : { rate_limit: { secondary_window: null } };
		expect(mergeUsageWindows(provider, cleared, previous, [])).toEqual([previous[0]]);
		const nullPercent = provider === 'claude' ? { five_hour: { utilization: null } } : { rate_limit: { primary_window: { used_percent: null } } };
		expect(mergeUsageWindows(provider, nullPercent, previous, [])).toEqual([previous[1]]);
		if (provider === 'openai') expect(mergeUsageWindows(provider, { rate_limit: null }, previous, [])).toEqual([]);
		expect(parseClaudeUsage({ overage: { utilization: 99 }, extra_usage: { utilization: 99 } })).toEqual([]);
	});

	it('forces manual reads past TTL and retry throttles while sharing active requests', async () => {
		vi.mocked(ProviderSettings.get).mockImplementation((provider) => provider === 'minimax' ? ({ accessToken: 'secret' } as ReturnType<typeof ProviderSettings.get>) : undefined);
		const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ model_remains: [{ model_name: 'M', current_interval_remaining_percent: 90 }] }))
			.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '120' } }))
			.mockResolvedValueOnce(Response.json({ model_remains: [{ model_name: 'M', current_interval_remaining_percent: 80 }] }));
		vi.stubGlobal('fetch', fetcher);
		const service = new SubscriptionUsageService();
		await service.read(true);
		await service.read(true);
		expect(fetcher).toHaveBeenCalledTimes(1);
		await service.read(true, true);
		await service.read(true);
		expect(fetcher).toHaveBeenCalledTimes(2);
		const [a, b] = await Promise.all([service.read(true, true), service.read(true, true)]);
		expect(a).toEqual(b);
		expect(a.providers[2].windows[0].remainingPercent).toBe(80);
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it('publishes fast provider snapshots without waiting for slow providers and rechecks logout', async () => {
		let connected = true;
		vi.mocked(ProviderSettings.get).mockImplementation((provider) =>
			provider === 'claude' || (provider === 'minimax' && connected) ? ({ accessToken: 'secret' } as ReturnType<typeof ProviderSettings.get>) : undefined);
		let resolve!: (response: Response) => void;
		vi.mocked(OAuth.getValidToken).mockResolvedValue({ accessToken: 'secret', refreshToken: '', expiresAt: Date.now() + 3600000, isExpired: false });
		vi.stubGlobal('fetch', vi.fn((url: string) => url.includes('anthropic')
			? new Promise<Response>((done) => { resolve = done; })
			: Promise.resolve(Response.json({ model_remains: [{ model_name: 'M', current_interval_remaining_percent: 80 }] }))));
		const service = new SubscriptionUsageService();
		const pending = service.read(true);
		await vi.waitFor(async () => expect((await service.read()).providers[2].windows).toHaveLength(1));
		connected = false;
		resolve(Response.json({ five_hour: { utilization: 20 } }));
		expect((await pending).providers[2]).toMatchObject({ status: 'not_connected', windows: [] });
	});

	it.each(['success', 'logout', 'replacement'] as const)('handles token refresh followed by %s', async (change) => {
		let credentials = { accessToken: 'old-secret', accountId: 'account' } as ReturnType<typeof ProviderSettings.get>;
		vi.mocked(ProviderSettings.get).mockImplementation((provider) => (provider === 'claude' ? credentials : undefined));
		vi.mocked(OAuth.getValidToken).mockImplementation(() => {
			credentials = { ...credentials!, accessToken: 'refreshed-secret' };

			return Promise.resolve({
				accessToken: credentials.accessToken,
				refreshToken: 'refresh-secret',
				expiresAt: Date.now() + 3600_000,
				isExpired: false
			});
		});
		const fetcher = vi.fn(() => {
			if (change === 'logout') credentials = undefined;
			if (change === 'replacement') credentials = { ...credentials!, accessToken: 'other-secret', accountId: 'other' };

			return Promise.resolve(Response.json({ five_hour: { utilization: 20 } }));
		});
		vi.stubGlobal('fetch', fetcher);
		const service = new SubscriptionUsageService();
		const result = await service.read(true);
		expect(result.providers[0].windows).toHaveLength(change === 'success' ? 1 : 0);
		const cached = await service.read();
		expect(cached.providers[0].windows).toHaveLength(change === 'success' ? 1 : 0);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(result)).not.toContain('secret');
	});

	it('leaves cache-only age policy to the extension without fetching', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-11-07T12:00:00Z'));
		vi.mocked(ProviderSettings.get).mockImplementation((provider) =>
			provider === 'minimax'
				? ({ accessToken: 'secret', baseUrl: 'https://api.minimax.io/v1' } as ReturnType<typeof ProviderSettings.get>)
				: undefined
		);
		const fetcher = vi.fn(() =>
			Promise.resolve(Response.json({ model_remains: [{ model_name: 'M', current_interval_remaining_percent: 90 }] }))
		);
		vi.stubGlobal('fetch', fetcher);
		const service = new SubscriptionUsageService();
		await service.read(true);
		vi.advanceTimersByTime(60_000);
		const old = await service.read();
		expect(old.providers[2].stale).toBe(false);
		vi.setSystemTime(new Date('2026-11-07T11:00:00Z'));
		const rollback = await service.read();
		expect(rollback.providers[2].stale).toBe(false);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
