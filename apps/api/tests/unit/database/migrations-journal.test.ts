import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import journal from '../../../drizzle/meta/_journal.json';

const { entries } = journal;

describe('migrations journal', () => {
	it('numbers entries in order and lists every SQL file once', () => {
		const files = readdirSync(join(import.meta.dirname, '../../../drizzle')).filter((file) => file.endsWith('.sql'));

		expect(entries.map(({ idx }) => idx)).toEqual(entries.map((_, index) => index));
		expect(entries.map(({ tag }) => `${tag}.sql`)).toEqual(files.sort());
	});

	// Drizzle silently skips migrations whose timestamp is not above the last applied one.
	it('gives every migration a strictly increasing timestamp', () => {
		const outOfOrder = entries.filter((entry, index) => index > 0 && entry.when <= entries[index - 1].when);

		expect(outOfOrder.map(({ tag }) => tag)).toEqual([]);
	});
});
