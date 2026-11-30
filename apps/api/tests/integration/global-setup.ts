import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEEP_DB_AFTER_TESTS = process.env.UNGATE_KEEP_TEST_DB === '1';

export default function globalSetup() {
	const directory = mkdtempSync(join(tmpdir(), 'ungate-integration-'));
	process.env.UNGATE_INTEGRATION_TEST_DIR = directory;
	process.env.DB_PATH = join(directory, 'ungate-test.db');
	process.env.NODE_ENV = 'test';

	return () => {
		if (!KEEP_DB_AFTER_TESTS) {
			rmSync(directory, { recursive: true, force: true });
		}
	};
}
