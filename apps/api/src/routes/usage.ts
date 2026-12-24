import { SubscriptionUsageService } from '../usage/subscription-usage';

import type { FastifyPluginCallback } from 'fastify';

const plugin: FastifyPluginCallback = (app, _options, done) => {
	const service = new SubscriptionUsageService();
	app.get('/usage', () => service.read());
	app.post<{ Querystring: { force?: string } }>('/usage/refresh', (request) =>
		service.read(true, request.query.force === 'true')
	);
	done();
};
export default plugin;
