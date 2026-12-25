import * as fs from 'node:fs';
import * as path from 'node:path';

import { PRIVATE_FILE_MODE } from '@ungate/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { baseDir, realRename } = vi.hoisted(() => {
	// Vitest evaluates hoisted factories before static imports.
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const nodeFs = require('node:fs') as typeof import('node:fs');
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const nodeOs = require('node:os') as typeof import('node:os');
	// eslint-disable-next-line @typescript-eslint/no-require-imports
	const nodePath = require('node:path') as typeof import('node:path');

	return { baseDir: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'ungate-runtime-state-')), realRename: nodeFs.renameSync };
});

vi.mock('node:fs', async (importOriginal) => {
	const original = await importOriginal<typeof import('node:fs')>();

	return { ...original, renameSync: vi.fn(realRename) };
});

vi.mock('../../src/runtime-state/config', () => ({
	config: {
		baseDir,
		runtimeState: { lockTimeoutMs: 1500, staleClientMs: 30000 },
		paths: {
			stateFilePath: path.join(baseDir, 'runtime-state.json')
		}
	}
}));

import { RuntimeStateFileStore } from '../../src/runtime-state/file-store';

describe('RuntimeStateFileStore corruption handling', () => {
	beforeEach(() => {
		vi.mocked(fs.renameSync).mockReset().mockImplementation(realRename);
		fs.rmSync(baseDir, { recursive: true, force: true });
		fs.mkdirSync(baseDir, { recursive: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		fs.rmSync(baseDir, { recursive: true, force: true });
	});

	it('uses defaults only when the runtime state file is absent', () => {
		expect(RuntimeStateFileStore.read().api.status).toBe('stopped');
	});

	it('throws on corrupt state instead of silently returning defaults', () => {
		fs.writeFileSync(path.join(baseDir, 'runtime-state.json'), '{not json', { mode: PRIVATE_FILE_MODE });

		expect(() => RuntimeStateFileStore.read()).toThrow('Cannot read runtime state');
	});

	it('quarantines corrupt state under the mutation lock and does not overwrite it', async () => {
		const statePath = path.join(baseDir, 'runtime-state.json');
		fs.writeFileSync(statePath, '{not json', { mode: PRIVATE_FILE_MODE });

		await expect(RuntimeStateFileStore.mutate((state) => state)).rejects.toThrow('Cannot read runtime state');
		expect(fs.existsSync(statePath)).toBe(false);
		expect(fs.readdirSync(baseDir).some((name) => name.startsWith('runtime-state.json.corrupt-'))).toBe(true);
	});

	it.each(['EPERM', 'EACCES', 'EBUSY'])(
		'retries Windows %s without exposing incomplete state or releasing the lock',
		async (code) => {
			vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
			RuntimeStateFileStore.write(RuntimeStateFileStore.read());
			const rename = realRename;
			let failures = 0;
			const observations: { owner: string | null; tickets: number }[] = [];
			vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
				if (destination !== RuntimeStateFileStore.getFilePath()) return rename(source, destination);
				if (failures++ < 3) {
					observations.push({
						owner: RuntimeStateFileStore.read().api.ownerWindowId,
						tickets: fs.readdirSync(path.join(baseDir, 'runtime-state.lock.tickets')).length
					});
					throw Object.assign(new Error('sharing violation'), { code });
				}
				rename(source, destination);
			});
			await Promise.all(
				Array.from({ length: 8 }, (_, index) =>
					RuntimeStateFileStore.mutate((state) => {
						state.clients[`worker-${index}`] = { lastSeenAt: Date.now() };

						return state;
					})
				)
			);
			expect(Object.keys(RuntimeStateFileStore.read().clients)).toHaveLength(8);
			expect(observations).toHaveLength(3);
			expect(observations.every(({ owner, tickets }) => owner === null && tickets > 0)).toBe(true);
			expect(fs.readdirSync(baseDir)).toEqual(['runtime-state.json', 'runtime-state.lock.tickets']);
			expect(fs.readdirSync(path.join(baseDir, 'runtime-state.lock.tickets'))).toEqual([]);
		}
	);

	it.each([
		['win32', 'EPERM', 11],
		['win32', 'ENOSPC', 1],
		['linux', 'EPERM', 1]
	] as const)('preserves old state and cleans staging on %s %s exhaustion', async (platform, code, attempts) => {
		vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
		RuntimeStateFileStore.write(RuntimeStateFileStore.read());
		const before = fs.readFileSync(RuntimeStateFileStore.getFilePath(), 'utf8');
		const error = Object.assign(new Error('rename failed'), { code });
		let replacementAttempts = 0;
		vi.mocked(fs.renameSync).mockImplementation((source, destination) => {
			if (destination !== RuntimeStateFileStore.getFilePath()) return realRename(source, destination);
			replacementAttempts++;
			throw error;
		});
		await expect(
			RuntimeStateFileStore.mutate((state) => {
				state.api.ownerWindowId = 'new-owner';

				return state;
			})
		).rejects.toBe(error);
		expect(replacementAttempts).toBe(attempts);
		expect(fs.readFileSync(RuntimeStateFileStore.getFilePath(), 'utf8')).toBe(before);
		expect(fs.readdirSync(baseDir)).toEqual(['runtime-state.json', 'runtime-state.lock.tickets']);
		expect(fs.readdirSync(path.join(baseDir, 'runtime-state.lock.tickets'))).toEqual([]);
	});
});
