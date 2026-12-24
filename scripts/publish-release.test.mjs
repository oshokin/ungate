/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-floating-promises, vitest/no-import-node-test */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { publishRelease } from './publish-release.mjs';

for (const state of ['missing', 'draft', 'published', 'annotated', 'stale', 'failure', 'checksum']) {
	test(`release publication: ${state}`, () => {
		const previous = process.cwd();
		const directory = mkdtempSync(join(tmpdir(), 'ungate-release-test-'));
		try {
			process.chdir(directory);
			mkdirSync('apps/extension', { recursive: true });
			mkdirSync('release-artifact');
			writeFileSync('apps/extension/package.json', '{"version":"1.0.0"}');
			writeFileSync('release-artifact/ungate-1.0.0.vsix', 'validated package');
			const digest = createHash('sha256').update('validated package').digest('hex');
			writeFileSync('release-artifact/SHA256SUMS', `${state === 'checksum' ? 'bad' : digest}  ungate-1.0.0.vsix\n`);
			const calls = [];
			let failed = false;
			const gh = (...args) => {
				calls.push(args);
				const text = args.join(' ');
				if (text.includes('git/ref/heads/main'))
					return JSON.stringify({ object: { sha: state === 'stale' ? 'new' : 'validated' } });
				if (text.includes('releases?'))
					return JSON.stringify([state === 'missing' ? [] : [{ id: 1, tag_name: 'v1.0.0', draft: state === 'draft' }]]);
				if (text.includes('git/matching-refs'))
					return JSON.stringify(
						state === 'missing' ? [] : [{ ref: 'refs/tags/v1.0.0', object: { type: state === 'annotated' ? 'tag' : 'commit' } }]
					);
				if (text.includes('commits/v1.0.0')) return '{"sha":"validated"}';
				if (text.includes('assets?')) return '[[{"id":2}]]';
				if (text.includes('releases/1/assets'))
					return JSON.stringify([{ name: 'ungate-1.0.0.vsix', digest: `sha256:${digest}` }, { name: 'SHA256SUMS' }]);
				if (args[0] === 'release' && args[1] === 'upload' && state === 'failure' && !failed) {
					failed = true;
					throw new Error('upload interrupted');
				}

				return '{"id":1}';
			};
			const options = { env: { GITHUB_REPOSITORY: 'owner/repo', GITHUB_SHA: 'validated', GITHUB_REF: 'refs/heads/main' }, gh };
			if (state === 'checksum') {
				assert.throws(() => publishRelease(options), /checksum/);
				assert.equal(calls.length, 1);

				return;
			}
			if (state === 'failure') {
				assert.throws(() => publishRelease(options), /interrupted/);
				assert.ok(!calls.some((args) => args.includes('--draft=false')));
			}
			const result = publishRelease(options);
			if (state === 'stale') {
				assert.deepEqual(result, { skipped: true });
				assert.equal(calls.length, 1);
			} else {
				assert.equal(result.sha, 'validated');
				assert.ok(calls.some((args) => args.includes('--draft=false')));
				assert.ok(calls.some((args) => args.includes('sha=validated')));
				assert.ok(calls.some((args) => args.includes('release-artifact/SHA256SUMS')));
			}
		} finally {
			process.chdir(previous);
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
