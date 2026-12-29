import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiServer } from '../../src/api-server';
import { readApiHealth } from '../../src/local-api';
import { ManagedProcess } from '../../src/utils/managed-process';

import { TestHelper } from './helpers/test-helper';

import type { RuntimeState } from '@ungate/shared/frontend';

const {
	runtimeReadMock,
	runtimeHasLiveClientsMock,
	runtimeMutateMock,
	sleepMock,
	ensureInstalledMock,
	spawnSyncMock,
	spawnMock
} = vi.hoisted(() => {
	const runtimeReadMock = vi.fn<() => RuntimeState>();
	const runtimeHasLiveClientsMock = vi.fn<(state: RuntimeState) => boolean>();
	const runtimeMutateMock = vi.fn<(mutator: (current: RuntimeState) => RuntimeState) => Promise<RuntimeState>>();
	const sleepMock = vi.fn<(ms: number) => Promise<void>>();
	const ensureInstalledMock = vi.fn<() => Promise<void>>();
	const spawnSyncMock = vi.fn();
	const spawnMock = vi.fn(() => {
		const handlers = new Map<string, ((value?: unknown) => void)[]>();
		const child = {
			stderr: { on: vi.fn() },
			stdout: { on: vi.fn() },
			on(event: string, handler: (value?: unknown) => void) {
				const queue = handlers.get(event) ?? [];
				queue.push(handler);
				handlers.set(event, queue);

				return child;
			},
			unref: vi.fn(),
			kill: vi.fn()
		};

		return child;
	});

	return {
		runtimeReadMock,
		runtimeHasLiveClientsMock,
		runtimeMutateMock,
		sleepMock,
		ensureInstalledMock,
		spawnSyncMock,
		spawnMock
	};
});

vi.mock('node:child_process', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:child_process')>();

	return {
		...actual,
		spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
		spawn: spawnMock
	};
});

vi.mock('../../src/utils/better-sqlite3-installer', () => {
	return {
		BetterSqlite3Installer: {
			ensureInstalled: ensureInstalledMock,
			resolveBindingPath: vi.fn(() => '/tmp/ungate-extension/bundled/api/node_modules/better-sqlite3/prebuilds/linux-x64.node')
		}
	};
});

vi.mock('@ungate/shared', async (original) => {
	const actual = await original<typeof import('@ungate/shared')>();

	return { ...actual, sleep: sleepMock, getAdminToken: () => 'test-admin' };
});

vi.mock('../../src/local-api', () => ({
	assertCompatibleApi: vi.fn().mockResolvedValue(undefined),
	readApiHealth: vi.fn().mockResolvedValue({ service: 'ungate', pid: 1234, version: '1.7.18', protocolVersion: 3 })
}));

vi.mock('../../src/utils/cross-process-lock', () => ({ CrossProcessLock: { acquire: () => Promise.resolve(() => {}) } }));

vi.mock('vscode', () => {
	return {
		workspace: { getConfiguration: () => ({ inspect: () => undefined }) },
		ExtensionMode: {
			Development: 1,
			Production: 2
		}
	};
});

const isApiStartSuppressedMock = vi.fn<() => boolean>(() => false);
const suppressApiAutoStartMock = vi.fn<() => Promise<void>>(() => Promise.resolve());
const resetApiForRestartMock = vi.fn<() => Promise<void>>(() => Promise.resolve());

vi.mock('../../src/runtime-state', () => {
	return {
		RuntimeStateStore: {
			read: runtimeReadMock,
			getLiveClientIds: (state: RuntimeState) => Object.keys(state.clients),
			hasLiveClients: runtimeHasLiveClientsMock,
			mutate: runtimeMutateMock,
			isApiStartSuppressed: () => isApiStartSuppressedMock(),
			suppressApiAutoStart: () => suppressApiAutoStartMock(),
			resetApiForRestart: () => resetApiForRestartMock()
		}
	};
});

interface ApiServerInternals {
	port: number | null;
	process: null;
	lastStatus: 'starting' | 'running' | 'stopped' | 'error' | null;
	restartInProgress: boolean;
	shutDownDeliberately: boolean;
	startPromise: Promise<void> | null;
	runHealthCheckCycle(): Promise<void>;
	onExit(code: number | null, signal: NodeJS.Signals | null): void;
	spawn(): void;
	ensureNativeDeps(): Promise<void>;
	checkPortHealth(port: number): Promise<boolean>;
	isPortListening(port: number): Promise<boolean>;
	stopAuthenticatedApiProcess(port: number): Promise<void>;
	startHealthCheck(): void;
	shouldRespawn(): boolean;
	stopLocked(): Promise<void>;
	startLocked(): Promise<void>;
}

function createRuntimeState(windowIds: string[] = [], port: number | null = 4783): RuntimeState {
	const runtimeState = TestHelper.createRuntimeState(windowIds, port);

	return runtimeState;
}

async function flushPromises(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function getInternals(server: InstanceType<typeof ApiServer>): ApiServerInternals {
	return server as unknown as ApiServerInternals;
}

function createServer(options?: { isLeaderWindow?: boolean; isExtensionHostActive?: boolean }): {
	server: InstanceType<typeof ApiServer>;
	onStatusChange: ReturnType<typeof vi.fn>;
	onPortDetected: ReturnType<typeof vi.fn>;
	onLog: ReturnType<typeof vi.fn>;
} {
	const onStatusChange = vi.fn();
	const onPortDetected = vi.fn();
	const onLog = vi.fn();
	const server = new ApiServer(
		{
			extensionMode: 1,
			extensionPath: '/tmp/ungate-extension'
		} as never,
		{
			onLog,
			onPortDetected,
			onStatusChange,
			isLeaderWindow() {
				return options?.isLeaderWindow ?? true;
			},
			isExtensionHostActive() {
				return options?.isExtensionHostActive ?? true;
			},
			getWindowId() {
				return 'test-window';
			}
		}
	);

	return { server, onStatusChange, onPortDetected, onLog };
}

describe('ApiServer.runHealthCheckCycle', () => {
	beforeEach(() => {
		runtimeReadMock.mockReset();
		runtimeHasLiveClientsMock.mockReset();
		runtimeMutateMock.mockReset();
		isApiStartSuppressedMock.mockReset();
		isApiStartSuppressedMock.mockReturnValue(false);
		suppressApiAutoStartMock.mockReset();
		resetApiForRestartMock.mockReset();
		sleepMock.mockReset();
		sleepMock.mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 1)));
		ensureInstalledMock.mockReset();
		spawnSyncMock.mockReset();
		spawnSyncMock.mockReturnValue({
			error: undefined,
			status: 0,
			stdout: JSON.stringify({
				version: '24.22.1',
				napi: 10,
				abi: '137',
				platform: process.platform,
				arch: process.arch,
				execPath: process.execPath
			}),
			stderr: ''
		});
		ensureInstalledMock.mockResolvedValue(undefined);
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('does not rewrite runtime state while the api stays running', async () => {
		const runtimeState = createRuntimeState(['test-window']);
		runtimeState.api.ownerWindowId = 'test-window';
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(true);
		Object.assign(internals, { port: 4783, lastStatus: 'running', process: null });

		await internals.runHealthCheckCycle();

		expect(runtimeMutateMock).not.toHaveBeenCalled();
	});

	it('does not mark attached running api as stopped after a transient health-check failure', async () => {
		const runtimeState = createRuntimeState();
		const { server, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.reject(new Error('temporary network failure'));
			})
		);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		await internals.runHealthCheckCycle();

		expect(onStatusChange).not.toHaveBeenCalledWith('stopped');
	});

	it('attaches to an existing healthy api without spawning a new process', async () => {
		const runtimeState = createRuntimeState();
		const { server, onPortDetected, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { port: 4783, process: {} });
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		await server.start();

		expect(spawnSpy).not.toHaveBeenCalled();
		expect(onPortDetected).toHaveBeenCalledWith(4783);
		expect(onStatusChange).toHaveBeenCalledWith('running');
	});

	it('does not spawn a second process when start is called again during local startup', async () => {
		const runtimeState = createRuntimeState();
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { port: 4783, process: {} });
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);

		Object.assign(internals, {
			process: {}
		});

		await server.start();

		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it('passes the installed better-sqlite3 binary path to the api process', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});

		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		ensureInstalledMock.mockImplementation(() => {
			Object.assign(internals, { port: 4783 });

			return Promise.resolve();
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		await server.start();

		expect(spawnMock).toHaveBeenCalledWith(
			expect.any(String),
			expect.any(Array),
			expect.objectContaining({
				env: expect.objectContaining({
					UNGATE_BETTER_SQLITE3_NATIVE_BINDING: expect.stringContaining('prebuilds/linux-x64.node')
				})
			})
		);
	});

	it('retries startup when shared starting state is stale', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeState.api.status = 'starting';
		runtimeState.api.ownerWindowId = 'other-window';
		runtimeState.api.lastSeenAt = Date.now() - 15000;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { port: 4783, process: {} });
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);

		await server.start();

		expect(ensureInstalledMock).toHaveBeenCalledTimes(1);
		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	it('deduplicates parallel start calls while native deps are pending', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});

		let releaseNative: (() => void) | undefined;
		ensureInstalledMock.mockImplementation(() => {
			return new Promise<void>((resolve) => {
				releaseNative = resolve;
			});
		});

		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { port: 4783, process: {} });
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);

		const first = server.start();
		const second = server.start();

		expect(server.isStartupInProgress()).toBe(true);

		await vi.waitFor(() => {
			expect(ensureInstalledMock).toHaveBeenCalledTimes(1);
		});
		expect(spawnSpy).not.toHaveBeenCalled();

		releaseNative?.();
		await Promise.all([first, second]);

		expect(spawnSpy).toHaveBeenCalledTimes(1);
	});

	it('does not retry start automatically after native dependency installation fails', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server } = createServer();
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		ensureInstalledMock.mockRejectedValue(new Error('[native] better-sqlite3 prebuilt installation failed'));

		await expect(server.start()).rejects.toThrow('[native] better-sqlite3 prebuilt installation failed');
		expect(suppressApiAutoStartMock).toHaveBeenCalled();
		ensureInstalledMock.mockClear();
		isApiStartSuppressedMock.mockReturnValue(true);

		await server.start();

		expect(ensureInstalledMock).not.toHaveBeenCalled();
	});

	it('does not stop api before the no-clients grace period elapses', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);

		const runtimeState = createRuntimeState();
		const { server } = createServer({ isExtensionHostActive: false });
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.resolve({ ok: true });
			})
		);
		const stopSpy = vi.spyOn(server, 'stop').mockResolvedValue(undefined);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		await internals.runHealthCheckCycle();
		vi.setSystemTime(2500);
		await internals.runHealthCheckCycle();

		expect(stopSpy).not.toHaveBeenCalled();
	});

	it('stops api after the no-clients grace period elapses', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);

		const runtimeState = createRuntimeState();
		const { server } = createServer({ isExtensionHostActive: false });
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.resolve({ ok: true });
			})
		);
		const stopSpy = vi.spyOn(server, 'stop').mockResolvedValue(undefined);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		await internals.runHealthCheckCycle();
		vi.setSystemTime(3001);
		await internals.runHealthCheckCycle();

		expect(stopSpy).toHaveBeenCalledTimes(1);
	});

	it('does not stop api when extension host is still active', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);

		const runtimeState = createRuntimeState();
		const { server } = createServer({ isExtensionHostActive: true });
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeHasLiveClientsMock.mockReturnValue(false);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.stubGlobal(
			'fetch',
			vi.fn(() => {
				return Promise.resolve({ ok: true });
			})
		);
		const stopSpy = vi.spyOn(server, 'stop').mockResolvedValue(undefined);

		Object.assign(internals, {
			port: 4783,
			lastStatus: 'running',
			process: null
		});

		vi.setSystemTime(5000);
		await internals.runHealthCheckCycle();

		expect(stopSpy).not.toHaveBeenCalled();
	});
});

describe('ApiServer.onExit', () => {
	beforeEach(() => {
		sleepMock.mockReset();
		sleepMock.mockResolvedValue(undefined);
		ensureInstalledMock.mockReset();
		ensureInstalledMock.mockResolvedValue(undefined);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(createRuntimeState());

			return Promise.resolve(nextState);
		});
	});

	it('performs an explicit stop, reset, and start during restart', async () => {
		const { server } = createServer();
		const internals = getInternals(server);
		const stopSpy = vi.spyOn(internals, 'stopLocked').mockResolvedValue(undefined);
		const startSpy = vi.spyOn(internals, 'startLocked').mockImplementation(() => {
			internals.port = 4783;
			internals.lastStatus = 'running';

			return Promise.resolve();
		});
		runtimeReadMock.mockReturnValue(createRuntimeState([], null));

		await server.restart();

		expect(stopSpy).toHaveBeenCalledTimes(1);
		expect(resetApiForRestartMock).toHaveBeenCalledTimes(1);
		expect(startSpy).toHaveBeenCalledTimes(1);
		expect(internals.restartInProgress).toBe(false);
	});

	it('rejects a blocked startup instead of reporting restart success', async () => {
		const { server } = createServer();
		const internals = getInternals(server);
		vi.spyOn(internals, 'stopLocked').mockResolvedValue(undefined);
		vi.spyOn(internals, 'startLocked').mockResolvedValue(undefined);
		runtimeReadMock.mockReturnValue(createRuntimeState([], null));

		await expect(server.restart()).rejects.toThrow('not ready');
		expect(internals.restartInProgress).toBe(false);
	});

	it('waits for the draining process after its listener releases the port', async () => {
		const runtimeState = createRuntimeState([], 4783);
		runtimeState.api.pid = 1234;
		const { server } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(runtimeState))));
		Object.assign(internals, { attachedPid: 1234 });
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		const alive = vi.spyOn(ManagedProcess, 'isAlive').mockReturnValueOnce(true).mockReturnValue(false);
		const listenerSpy = vi.spyOn(internals, 'isPortListening').mockResolvedValueOnce(true).mockResolvedValue(false);
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));

		await internals.stopLocked();

		expect(listenerSpy).toHaveBeenCalledTimes(3);
		expect(alive).toHaveBeenCalledWith(1234);
		expect(resetApiForRestartMock).not.toHaveBeenCalled();
	});

	it('terminates the same authenticated api when graceful shutdown does not release the port', async () => {
		const runtimeState = createRuntimeState([], 4783);
		const { server, onLog } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		vi.mocked(readApiHealth).mockResolvedValue({ service: 'ungate', pid: 1234, version: '1.7.18', protocolVersion: 3 });
		const listenerSpy = vi.spyOn(internals, 'isPortListening').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);

		await internals.stopAuthenticatedApiProcess(4783);

		expect(killSpy).toHaveBeenCalledWith(expect.any(Number), 'SIGTERM');
		expect(listenerSpy).toHaveBeenCalledTimes(2);
		expect(onLog).toHaveBeenCalledWith('warn', expect.stringContaining('terminating authenticated api'));
	});

	it('does not respawn after a deliberate shutdown', () => {
		const { server } = createServer();
		const internals = getInternals(server);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { port: 4783, process: {} });
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);

		Object.assign(internals, {
			shutDownDeliberately: true,
			process: null
		});

		internals.onExit(0, null);

		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it('uses the locked startup path after a clean exit', async () => {
		const { server } = createServer();
		const internals = getInternals(server);
		const startSpy = vi.spyOn(server, 'start').mockResolvedValue(undefined);
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);

		Object.assign(internals, {
			shutDownDeliberately: false,
			process: null
		});

		internals.onExit(0, null);
		await flushPromises();

		expect(startSpy).toHaveBeenCalledTimes(1);
		expect(sleepMock).toHaveBeenCalledTimes(1);
	});

	it('logs and records a rejected automatic restart without an unhandled rejection', async () => {
		const { server, onLog, onStatusChange } = createServer();
		const internals = getInternals(server);
		vi.spyOn(internals, 'shouldRespawn').mockReturnValue(true);
		vi.spyOn(server, 'start').mockRejectedValue(new Error('restart denied'));
		Object.assign(internals, { shutDownDeliberately: false });
		internals.onExit(0, null);
		await vi.waitFor(() => {
			expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('restart denied'));
			expect(onStatusChange).toHaveBeenCalledWith('error');
		});
	});

	it('marks status as error after a non-zero exit', async () => {
		const runtimeState = createRuntimeState();
		const { server, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});

		Object.assign(internals, {
			shutDownDeliberately: false,
			process: null
		});

		internals.onExit(1, null);
		await flushPromises();

		expect(onStatusChange).toHaveBeenCalledWith('error');
	});

	it('does not respawn after a clean exit when extension host is inactive', async () => {
		const { server } = createServer({ isExtensionHostActive: false });
		const internals = getInternals(server);
		const spawnSpy = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { port: 4783, process: {} });
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);

		Object.assign(internals, {
			shutDownDeliberately: false,
			process: null
		});

		internals.onExit(0, null);
		await flushPromises();

		expect(spawnSpy).not.toHaveBeenCalled();
	});

	it('attaches to an already running api after EADDRINUSE instead of staying in error', async () => {
		const runtimeState = createRuntimeState([], null);
		const { server, onPortDetected, onStatusChange } = createServer();
		const internals = getInternals(server);
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => {
			const nextState = mutator(structuredClone(runtimeState));

			return Promise.resolve(nextState);
		});
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		Object.assign(internals, {
			addressInUsePort: 47821,
			process: null,
			shutDownDeliberately: false
		});

		internals.onExit(1, null);
		await vi.waitFor(() => expect(onStatusChange).toHaveBeenCalledWith('running'));

		expect(onPortDetected).toHaveBeenCalledWith(47821);
		expect(onStatusChange).toHaveBeenCalledWith('running');
		expect(onStatusChange).not.toHaveBeenCalledWith('error');
	});

	it('adopts the API that already owns the port when the new process exits with EADDRINUSE', async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ungate-api-busy-'));
		const logPath = path.join(directory, 'api.log');
		fs.writeFileSync(logPath, 'Error: listen EADDRINUSE: address already in use 127.0.0.1:47821\n');
		try {
			const runtimeState = createRuntimeState([], null);
			runtimeReadMock.mockReturnValue(runtimeState);
			runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(runtimeState))));
			const { server, onStatusChange, onPortDetected } = createServer();
			const internals = getInternals(server);
			vi.spyOn(internals, 'ensureNativeDeps').mockResolvedValue(undefined);
			vi.spyOn(internals, 'spawn').mockImplementation(() => {
				Object.assign(internals, { process: null, logPath });
			});
			vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
			vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

			await internals.startLocked();

			expect(server.getPort()).toBe(47821);
			expect(onPortDetected).toHaveBeenCalledWith(47821);
			expect(onStatusChange).toHaveBeenCalledWith('running');
			expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	it('stops a different Ungate build that owns the port and starts this one', async () => {
		const { assertCompatibleApi, readApiHealth } = await import('../../src/local-api');
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ungate-api-replace-'));
		const logPath = path.join(directory, 'api.log');
		fs.writeFileSync(logPath, 'Error: listen EADDRINUSE: address already in use 127.0.0.1:47821\n');
		try {
			const runtimeState = createRuntimeState([], null);
			runtimeReadMock.mockReturnValue(runtimeState);
			runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(runtimeState))));
			let compatibilityChecks = 0;
			vi.mocked(assertCompatibleApi).mockImplementation(() => {
				compatibilityChecks += 1;
				if (compatibilityChecks === 1) return Promise.reject(new Error('different build'));

				return Promise.resolve();
			});
			vi.mocked(readApiHealth).mockResolvedValue({
				service: 'ungate',
				pid: 46681,
				version: '1.7.18',
				protocolVersion: 3,
				artifactDigest: 'a'.repeat(64)
			});
			const { server, onStatusChange, onLog } = createServer();
			Object.assign(server, { expectedArtifactDigest: 'b'.repeat(64) });
			const internals = getInternals(server);
			let spawned = 0;
			vi.spyOn(internals, 'ensureNativeDeps').mockResolvedValue(undefined);
			const stop = vi.spyOn(internals, 'stopLocked').mockResolvedValue(undefined);
			vi.spyOn(internals, 'isPortListening').mockResolvedValue(false);
			vi.spyOn(internals, 'checkPortHealth').mockImplementation((port: number) => Promise.resolve(port === 47821));
			const nextLog = path.join(directory, 'api-next.log');
			vi.spyOn(internals, 'spawn').mockImplementation(() => {
				spawned += 1;
				if (spawned === 1) {
					Object.assign(internals, { process: null, port: null, logPath });

					return;
				}
				fs.writeFileSync(nextLog, 'listening on localhost:47821\n');
				Object.assign(internals, { process: { pid: 99 }, port: 47821, logPath: nextLog, addressInUsePort: null });
			});
			vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

			await internals.startLocked();

			expect(spawned).toBe(2);
			expect(stop).toHaveBeenCalledOnce();
			expect(onLog).toHaveBeenCalledWith('info', expect.stringContaining('stopping API pid=46681'));
			expect(server.getPort()).toBe(47821);
			expect(onStatusChange).toHaveBeenCalledWith('running');
			expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
		} finally {
			vi.mocked(assertCompatibleApi).mockResolvedValue(undefined);
			vi.mocked(readApiHealth).mockResolvedValue({ service: 'ungate', pid: 1234, version: '1.7.18', protocolVersion: 3 });
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	it('stops a different build even when the second health read fails', async () => {
		const { assertCompatibleApi, readApiHealth } = await import('../../src/local-api');
		const runtimeState = createRuntimeState([], null);
		runtimeState.tunnel.port = 47821;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(runtimeState))));
		let compatibilityChecks = 0;
		vi.mocked(assertCompatibleApi).mockImplementation(() => {
			compatibilityChecks += 1;
			if (compatibilityChecks === 1) {
				return Promise.reject(
					new Error('A different Ungate API build is running. Restart the shared API to apply the installed build.')
				);
			}

			return Promise.resolve();
		});
		vi.mocked(readApiHealth).mockRejectedValue(new Error('admin failed'));
		const { server, onStatusChange } = createServer();
		const internals = getInternals(server);
		vi.spyOn(internals, 'ensureNativeDeps').mockResolvedValue(undefined);
		const stop = vi.spyOn(internals, 'stopLocked').mockResolvedValue(undefined);
		vi.spyOn(internals, 'isPortListening').mockResolvedValue(false);
		vi.spyOn(internals, 'checkPortHealth').mockImplementation(() => {
			Object.assign(internals, { attachedPid: 46681 });

			return Promise.resolve(true);
		});
		const spawn = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { process: { pid: 99 }, port: 47821 });
		});
		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		await internals.startLocked();

		expect(stop).toHaveBeenCalledOnce();
		expect(spawn).toHaveBeenCalledOnce();
		expect(onStatusChange).toHaveBeenCalledWith('running');
		expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
		vi.mocked(assertCompatibleApi).mockResolvedValue(undefined);
		vi.mocked(readApiHealth).mockResolvedValue({ service: 'ungate', pid: 1234, version: '1.7.18', protocolVersion: 3 });
	});

	it('stops the API listening on the tunnel port before spawning a replacement', async () => {
		const { assertCompatibleApi, readApiHealth } = await import('../../src/local-api');
		const runtimeState = createRuntimeState([], null);
		runtimeState.tunnel.port = 47821;
		runtimeReadMock.mockReturnValue(runtimeState);
		runtimeMutateMock.mockImplementation((mutator) => Promise.resolve(mutator(structuredClone(runtimeState))));
		vi.mocked(assertCompatibleApi).mockRejectedValueOnce(new Error('different build'));
		vi.mocked(readApiHealth).mockResolvedValue({
			service: 'ungate',
			pid: 46681,
			version: '1.7.18',
			protocolVersion: 3,
			artifactDigest: 'a'.repeat(64)
		});
		const { server, onStatusChange } = createServer();
		Object.assign(server, { expectedArtifactDigest: 'b'.repeat(64) });
		const internals = getInternals(server);
		vi.spyOn(internals, 'ensureNativeDeps').mockResolvedValue(undefined);
		const stop = vi.spyOn(internals, 'stopLocked').mockResolvedValue(undefined);
		vi.spyOn(internals, 'isPortListening').mockResolvedValue(false);
		vi.spyOn(internals, 'checkPortHealth').mockResolvedValue(true);
		const spawn = vi.spyOn(internals, 'spawn').mockImplementation(() => {
			Object.assign(internals, { process: { pid: 99 }, port: 47821 });
		});
		vi.spyOn(internals, 'startHealthCheck').mockImplementation(() => {});

		await internals.startLocked();

		expect(stop).toHaveBeenCalledOnce();
		expect(spawn).toHaveBeenCalledOnce();
		expect(server.getPort()).toBe(47821);
		expect(onStatusChange).toHaveBeenCalledWith('running');
		expect(suppressApiAutoStartMock).not.toHaveBeenCalled();
		vi.mocked(assertCompatibleApi).mockResolvedValue(undefined);
		vi.mocked(readApiHealth).mockResolvedValue({ service: 'ungate', pid: 1234, version: '1.7.18', protocolVersion: 3 });
	});
});
