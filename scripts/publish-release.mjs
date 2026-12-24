/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function publishRelease({
	env = process.env,
	gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim()
} = {}) {
	const repo = env.GITHUB_REPOSITORY;
	const sha = env.GITHUB_SHA;
	const api = (path, ...args) => JSON.parse(gh('api', `repos/${repo}/${path}`, ...args));
	const current = () => api('git/ref/heads/main').object.sha === sha;
	if (!current()) return { skipped: true };
	const version = JSON.parse(readFileSync('apps/extension/package.json', 'utf8')).version;
	const tag = `v${version}`;
	if (env.GITHUB_REF.startsWith('refs/tags/') && env.GITHUB_REF !== `refs/tags/${tag}`) throw new Error('Tag version mismatch');
	const name = `ungate-${version}.vsix`;
	const files = readdirSync('release-artifact');
	if (files.length !== 2 || !files.includes(name) || !files.includes('SHA256SUMS'))
		throw new Error('Unexpected release artifacts');
	const digest = createHash('sha256')
		.update(readFileSync(`release-artifact/${name}`))
		.digest('hex');
	if (readFileSync('release-artifact/SHA256SUMS', 'utf8') !== `${digest}  ${name}\n`)
		throw new Error('Package checksum mismatch');
	const releases = JSON.parse(gh('api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`)).flat();
	let release = releases.find((item) => item.tag_name === tag);
	// Published assets are hidden while replaced; a failed attempt stays draft and is retryable.
	if (release) release = api(`releases/${release.id}`, '--method', 'PATCH', '-F', 'draft=true');
	else
		release = api('releases', '--method', 'POST', '-f', `tag_name=${tag}`, '-f', `target_commitish=${sha}`, '-F', 'draft=true');
	if (!current()) return { skipped: true };
	const refs = api(`git/matching-refs/tags/${tag}`);
	if (refs.some((ref) => ref.ref === `refs/tags/${tag}`)) {
		api(`git/refs/tags/${tag}`, '--method', 'PATCH', '-f', `sha=${sha}`, '-F', 'force=true');
	} else {
		api('git/refs', '--method', 'POST', '-f', `ref=refs/tags/${tag}`, '-f', `sha=${sha}`);
	}
	const assets = JSON.parse(
		gh('api', '--paginate', '--slurp', `repos/${repo}/releases/${release.id}/assets?per_page=100`)
	).flat();
	for (const asset of assets) gh('api', `repos/${repo}/releases/assets/${asset.id}`, '--method', 'DELETE');
	gh('release', 'upload', tag, '--repo', repo, `release-artifact/${name}`, 'release-artifact/SHA256SUMS', '--clobber');
	const uploaded = api(`releases/${release.id}/assets`);
	if (
		uploaded.length !== 2 ||
		!uploaded.some((asset) => asset.name === name && asset.digest === `sha256:${digest}`) ||
		!uploaded.some((asset) => asset.name === 'SHA256SUMS')
	)
		throw new Error('Uploaded asset verification failed');
	if (!current()) return { skipped: true };
	if (api(`commits/${tag}`).sha !== sha) throw new Error('Release tag changed during publication');
	gh('release', 'edit', tag, '--repo', repo, '--target', sha, '--notes-file', 'release-notes.md', '--draft=false', '--latest');

	return { tag, sha };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	console.log(JSON.stringify(publishRelease()));
}
