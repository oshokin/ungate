import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';

import { installShutdown } from '../../src/server-shutdown';

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function setup() {
	vi.useFakeTimers();
	const app = Fastify();
	const close = vi.spyOn<{ close(): Promise<void> }, 'close'>(app, 'close').mockReturnValue(new Promise<void>(() => {}));
	const force = vi.spyOn(app.server, 'closeAllConnections');
	const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
	const on = vi.spyOn(process, 'on').mockReturnValue(process);
	const shutdown = installShutdown(app);
	const signal = on.mock.calls.find(([name]) => name === 'SIGTERM')?.[1];
	on.mockRestore();

	return { close, force, exit, shutdown, signal };
}

it('shortens the drain on a second signal', () => {
	const { close, force, signal } = setup();
	signal?.('SIGTERM');
	expect(close).toHaveBeenCalledOnce();
	expect(force).not.toHaveBeenCalled();
	signal?.('SIGTERM');
	expect(force).toHaveBeenCalledOnce();
});

it('allows a response to finish beyond the former one-second cutoff', async () => {
	const { close, force, exit, shutdown } = setup();
	close.mockReturnValue(new Promise<void>((resolve) => setTimeout(resolve, 2000)));
	shutdown();
	await vi.advanceTimersByTimeAsync(2000);
	expect(exit).toHaveBeenCalledWith(0);
	expect(force).not.toHaveBeenCalled();
});

it('bounds a stuck close without repeated admin requests shortening the drain', () => {
	const { close, force, exit, shutdown } = setup();
	shutdown();
	shutdown();
	expect(close).toHaveBeenCalledTimes(1);
	expect(exit).not.toHaveBeenCalled();
	vi.advanceTimersByTime(8000);
	expect(force).toHaveBeenCalledOnce();
	expect(exit).toHaveBeenCalledWith(0);
});
