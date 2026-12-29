import type { FastifyInstance } from 'fastify';

// Leave room for extension polling within its ten-second authenticated stop deadline.
const DRAIN_MS = 8_000;
const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;

export function installShutdown(app: FastifyInstance): () => void {
	let draining = false;
	const force = () => {
		app.server.closeAllConnections();
		process.exit(0);
	};
	const shutdown = () => {
		if (draining) return;
		draining = true;
		setTimeout(force, DRAIN_MS).unref();
		void app.close().then(
			() => process.exit(0),
			() => process.exit(1)
		);
	};
	const onSignal = () => (draining ? force() : shutdown());
	for (const signal of signals) process.on(signal, onSignal);

	return shutdown;
}
