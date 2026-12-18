import { readFileSync, writeFileSync } from 'node:fs';

const manifest = /** @type {{version: string}} */ (
	JSON.parse(readFileSync(new URL('../apps/extension/package.json', import.meta.url), 'utf8'))
);
const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const sections = [...changelog.matchAll(/^## (.+)$/gm)];
const matches = sections.filter((section) => section[1].split(' - ')[0] === manifest.version);
if (matches.length !== 1) throw new Error(`Expected exactly one changelog section for ${manifest.version}.`);
const section = matches[0];
const next = sections.find((candidate) => candidate.index > section.index);
const notes = changelog.slice(section.index + section[0].length, next?.index).trim();
if (!notes) throw new Error(`Changelog section for ${manifest.version} is empty.`);
if (process.argv[2]) writeFileSync(process.argv[2], `${notes}\n`);
else console.log(notes);
