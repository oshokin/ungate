import { describe, expect, it } from 'vitest';

import { apiKeyAuth } from 'src/plugins/auth';

import { createTestApp } from '../test-harness';

describe('plugins-auth', () => {
	it('accepts case-insensitive Bearer schemes while preserving header priority and key case', async () => {
		const app = createTestApp({ apiKey: 'secret' });
		app.get('/x', { onRequest: apiKeyAuth(app.config) }, () => ({ ok: true }));
		await app.ready();
		try {
			for (const scheme of ['Bearer', 'bearer', 'BEARER', 'bEaReR']) {
				const response = await app.inject({ url: '/x', headers: { authorization: `${scheme} secret`, 'x-api-key': 'wrong' } });
				expect(response.statusCode).toBe(200);
			}
			for (const key of ['wrong', 'SECRET', '秘密']) {
				const response = await app.inject({ url: '/x', headers: { authorization: `bearer ${key}`, 'x-api-key': 'secret' } });
				expect(response.statusCode).toBe(403);
			}
			const fallback = await app.inject({ url: '/x', headers: { authorization: 'Basic ignored', 'x-api-key': 'secret' } });
			expect(fallback.statusCode).toBe(200);
			const missing = await app.inject('/x');
			expect(missing.statusCode).toBe(403);
		} finally {
			await app.close();
		}
	});

	it('rejects requests when no server key is configured', async () => {
		const app = createTestApp({});
		app.get('/x', { onRequest: apiKeyAuth({ port: 0, quietMode: true }) }, () => ({ ok: true }));
		await app.ready();

		const response = await app.inject({ method: 'GET', url: '/x' });
		expect(response.statusCode).toBe(503);
		expect(response.json<{ error: { type: string } }>().error.type).toBe('configuration_error');
		await app.close();
	});

	it('rejects request with invalid key and accepts valid key', async () => {
		const app = createTestApp({ apiKey: 'secret' });
		app.get('/x', { onRequest: apiKeyAuth({ port: 0, apiKey: 'secret', quietMode: true }) }, () => ({ ok: true }));
		await app.ready();

		const bad = await app.inject({ method: 'GET', url: '/x', headers: { 'x-api-key': 'wrong' } });
		expect(bad.statusCode).toBe(403);
		expect(bad.json<{ error: { type: string } }>().error.type).toBe('authentication_error');

		const good = await app.inject({
			method: 'GET',
			url: '/x',
			headers: { authorization: 'Bearer secret' }
		});
		expect(good.statusCode).toBe(200);
		await app.close();
	});
});
