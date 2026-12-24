import { getAdminToken } from '@ungate/shared';

import { apiKeyAuth } from './auth';

import type { FastifyInstance } from 'fastify';

export function protectAdministration(app: FastifyInstance, token = getAdminToken()): void {
	const authenticate = apiKeyAuth({ ...app.config, apiKey: token });
	app.addHook('onRequest', async (request, reply) => {
		const pathname = request.url.split('?')[0];
		if (pathname === '/health' || pathname.startsWith('/v1/')) return;

		// Administration is reached through the extension's token-authenticated Node
		// bridge, never directly from a browser (including a dashboard webview) or proxy.
		const indirect = Object.keys(request.headers).some(
			(header) =>
				header === 'origin' ||
				header === 'forwarded' ||
				header.startsWith('x-forwarded-') ||
				header === 'x-real-ip' ||
				header === 'cf-connecting-ip' ||
				header === 'cf-ray'
		);
		if (indirect) {
			return reply.code(403).send({
				type: 'error',
				error: { type: 'authentication_error', message: 'Administration requires a direct extension bridge request' }
			});
		}

		return authenticate.call(app, request, reply);
	});
}
