import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/app.css', import.meta.url), 'utf8');
const actions = readFileSync(new URL('../src/shared/DashboardActions.svelte', import.meta.url), 'utf8');
const compact = css.slice(css.indexOf('@media (max-width: 580px)'));

describe('responsive dashboard header contract', () => {
	it('keeps navigation and actions on one row', () => {
		expect(css).toMatch(/\.ug-header,\s*\.ug-header > \.ug-tabs,\s*\.ug-header > \.ug-toolbar\s*\{\s*flex-wrap: nowrap;/);
		expect(compact).not.toContain('grid-row: 2');
	});

	it('swaps labelled toolbar actions for overflow commands in compact mode', () => {
		expect(css).toMatch(/\.ug-compact-action\s*\{\s*display: none;/);
		expect(compact).toMatch(/\.ug-header-action\s*\{\s*display: none;/);
		expect(compact).toMatch(/\.ug-compact-action\s*\{\s*display: flex;/);
		expect(actions.match(/class="ug-button ug-quiet ug-header-action"/g)).toHaveLength(2);
		expect(actions.match(/class="ug-menu-item ug-compact-action"/g)).toHaveLength(2);
	});

	it('preserves command handlers and busy protection in overflow', () => {
		for (const command of ['open-cursor-models', 'reload-window']) {
			expect(actions).toContain(
				`class="ug-menu-item ug-compact-action"\n\t\t\t\tdisabled={!!store.busy}\n\t\t\t\tonclick={() => performAction('${command}')}`
			);
		}
	});
});
