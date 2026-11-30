import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

import { chromium } from 'playwright';

import { isRoutineNgrokConnection, parseCloudflaredLogLine } from '../../apps/extension/src/utils/cloudflared-log';
import { LOOPBACK_HOST } from '../../packages/shared/src/constants';
import { describeService, UNGATE_VERSION, API_PROTOCOL_VERSION } from '../../packages/shared/src/service';
import { repoDir } from '../build-package/process';

import { verifyLogPanels } from './dashboard-logs';
import { verifyBannerSpacing, verifyDashboardSpacing, verifySpacingSnapshotRegression } from './dashboard-spacing';
import { verifyDashboardThemes } from './dashboard-theme';

import type { DashboardApiBridge as ApiBridge } from '../../apps/extension/src/dashboard-api-bridge';

// The extension is CJS, the build tools are ESM. Use the CJS boundary explicitly.
const { DashboardApiBridge } = createRequire(import.meta.url)(
	'../../apps/extension/src/dashboard-api-bridge.ts'
) as typeof import('../../apps/extension/src/dashboard-api-bridge');

const directory = mkdtempSync(join(tmpdir(), 'ungate-dashboard-test-'));
const admin = randomBytes(32).toString('hex');
const previousAdmin = process.env.UNGATE_ADMIN_TOKEN;
process.env.UNGATE_ADMIN_TOKEN = admin;
const child = spawn(process.execPath, [join(repoDir, 'apps/api/dist/main.js')], {
	cwd: join(repoDir, 'apps/api'),
	env: { ...process.env, PORT: '0', DB_PATH: join(directory, 'data.db'), UNGATE_ADMIN_TOKEN: admin },
	stdio: ['ignore', 'pipe', 'pipe']
});
let startup = '';
child.stdout.on('data', (value: Buffer) => {
	startup += value.toString();
});
child.stderr.on('data', (value: Buffer) => {
	startup += value.toString();
});
const dist = join(repoDir, 'apps/web/dist');
const server = createServer((request, response) => {
	const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
	const file = pathname === '/' ? join(dist, 'index.html') : resolve(dist, `.${pathname}`);
	if ((!file.startsWith(dist + sep) && file !== join(dist, 'index.html')) || !existsSync(file)) {
		response.writeHead(404).end();

		return;
	}
	const mime: Record<string, string> = {
		'.html': 'text/html',
		'.js': 'text/javascript',
		'.css': 'text/css',
		'.png': 'image/png'
	};
	response.setHeader('Content-Type', mime[extname(file)] ?? 'application/octet-stream');
	const content = readFileSync(file);
	response.end(
		extname(file) === '.html'
			? content
					.toString()
					.replace(
						'<head>',
						`<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'">`
					)
			: content
	);
});
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let bridge: ApiBridge | undefined;
const hardTimeout = setTimeout(() => {
	console.error('Dashboard browser test exceeded its 120-second hard timeout.');
	try {
		child.kill('SIGKILL');
	} catch {}
	server.close();
	process.exit(1);
}, 120_000);
try {
	const port = await new Promise<number>((resolvePort, reject) => {
		const timer = setTimeout(() => reject(new Error(`API did not start: ${startup}`)), 10000);
		child.once('error', reject);
		child.once('exit', (code) => {
			clearTimeout(timer);
			reject(new Error(`API exited ${code}: ${startup}`));
		});
		child.stdout.on('data', () => {
			const match = /listening on localhost:(\d+)/.exec(startup);
			if (match) {
				clearTimeout(timer);
				resolvePort(Number(match[1]));
			}
		});
	});
	await new Promise<void>((resolveServer) => {
		server.listen(0, LOOPBACK_HOST, resolveServer);
	});
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	const executablePath = process.env.UNGATE_CHROMIUM_EXECUTABLE_PATH;
	const customArgs: unknown = JSON.parse(process.env.UNGATE_CHROMIUM_ARGS ?? '[]');
	assert.ok(Array.isArray(customArgs) && customArgs.every((value) => typeof value === 'string'));
	browser = await chromium.launch({
		headless: true,
		...(executablePath ? { executablePath, args: customArgs } : { channel: 'chromium' })
	});
	const page = await browser.newPage({ colorScheme: 'dark', viewport: { width: 960, height: 820 } });
	const actionRequests: string[] = [];
	const placementRequests: string[] = [];
	let dashboardPlacement: 'editor' | 'panel' = 'panel';
	const tunnelSelections: string[] = [];
	page.setDefaultTimeout(10000);
	const screenshotDirectory = process.env.UNGATE_DASHBOARD_SCREENSHOTS_DIR;
	if (screenshotDirectory) mkdirSync(screenshotDirectory, { recursive: true });
	const errors: string[] = [];
	const browserFetches: string[] = [];
	const usagePreferences = { autoRefresh: false, intervalSeconds: 60, widgets: { claude: false, openai: false, minimax: false } };
	page.on('pageerror', (error) => {
		errors.push(error.message);
		console.error(`Dashboard script error: ${error.message}`);
	});
	page.on('console', (message) => {
		if (message.type() === 'error') console.error(`Dashboard console: ${message.text()}`);
	});
	page.on('request', (request) => {
		if (['fetch', 'xhr'].includes(request.resourceType())) browserFetches.push(request.url());
	});
	bridge = new DashboardApiBridge(
		() => port,
		(message) => {
			void page.evaluate((value) => {
				window.postMessage(value, '*');
			}, message);
		}
	);
	const readyState = describeService({
		service: 'ungate',
		pid: child.pid!,
		version: UNGATE_VERSION,
		protocolVersion: API_PROTOCOL_VERSION,
		artifactDigest: null
	});
	const emit = (message: unknown) => page.evaluate((value) => window.postMessage(value, '*'), message);
	const dashboardPreferences: Record<string, number> = {
		'logs.maxEntries': 700,
		'tunnel.connectTimeoutSeconds': 60,
		'network.providerHeaderTimeoutSeconds': 40
	};
	const preferenceWrites: unknown[] = [];
	await page.exposeBinding('ungateBridge', async (_source, raw: unknown) => {
		const preference = raw as { type: string; key: string; value: number };
		if (preference.type === 'get-dashboard-preferences' || preference.type === 'set-dashboard-preference') {
			if (preference.type === 'set-dashboard-preference') {
				preferenceWrites.push(raw);
				dashboardPreferences[preference.key] = preference.value;
				await emit({ type: 'dashboard-preference-result', key: preference.key, error: null });
			}
			await emit({ type: 'dashboard-preferences', values: dashboardPreferences });
			await emit({ type: 'dashboard-placement', placement: dashboardPlacement });

			return;
		}
		const message = raw as { type: string; id?: string; action?: string };
		if (message.type === 'set-dashboard-placement') {
			const placement = (raw as { placement: 'editor' | 'panel' }).placement;
			placementRequests.push(placement);
			dashboardPlacement = placement;
			await emit({ type: 'dashboard-placement', placement });

			return;
		}
		if (message.type === 'set-tunnel-provider') {
			tunnelSelections.push((raw as { provider: string }).provider);

			return;
		}
		if (message.type === 'set-ngrok-auth-token') return;
		const operation = raw as { type: string; id: string; path?: string; method?: string; body?: Record<string, unknown> };
		if (operation.type === 'api-request' && operation.path === '/usage/preferences') {
			for (const [key, value] of Object.entries(operation.body ?? {})) {
				if (key === 'autoRefresh') usagePreferences.autoRefresh = value === true;
				if (key === 'intervalSeconds') usagePreferences.intervalSeconds = Number(value);
				if (key.startsWith('widgets.'))
					usagePreferences.widgets[key.slice(8) as 'claude' | 'openai' | 'minimax'] = value === true;
			}
			await emit({ type: 'api-response', id: operation.id, status: 200, body: usagePreferences });

			return;
		}
		if (message.type === 'webview-ready') {
			await emit({ type: 'service-state', state: readyState });
			await emit({ type: 'tunnel-status', state: { status: 'running', url: 'https://example.trycloudflare.com', error: null } });
		} else if (message.type === 'dashboard-action') {
			actionRequests.push(message.action!);
			// Native editor actions are emulated; provider HTTP and the API bridge are real.
			await emit({
				type: 'action-result',
				id: message.id,
				...(message.action === 'reload-window' ? { error: 'Reload is emulated in this browser test.' } : {})
			});
		} else await bridge?.handle(raw);
	});
	await page.addInitScript(`(() => {
        let state = JSON.parse(sessionStorage.getItem('ungate-test-state') || '{"currentPage":"analytics"}');
        window.acquireVsCodeApi = function () {
            return {
                postMessage: function (message) { void window.ungateBridge(message); },
                getState: function () { return state; },
                setState: function (value) { state = value; sessionStorage.setItem('ungate-test-state', JSON.stringify(value)); }
            };
        };
    })();`);

	await page.goto(`http://${LOOPBACK_HOST}:${address.port}/`);
	await page.getByRole('heading', { name: 'Providers & models', exact: true }).waitFor();
	assert.equal(await page.getByRole('region', { name: 'Dashboard placement', exact: true }).count(), 0);
	assert.equal(await page.getByText('Open dashboard in', { exact: false }).count(), 0);
	const moreActions = page.getByLabel('More actions', { exact: true });
	const placementMenu = page.locator('details.ug-overflow');
	await moreActions.click();
	await page.getByRole('button', { name: 'Move to Editor Tab', exact: true }).waitFor();
	assert.equal(await page.getByRole('button', { name: /^Move to / }).count(), 1);
	await page.getByRole('button', { name: 'Move to Editor Tab', exact: true }).click();
	assert.deepEqual(placementRequests, ['editor']);
	assert.equal(await placementMenu.getAttribute('open'), null);
	await moreActions.click();
	await page.getByRole('button', { name: 'Move to Bottom Panel', exact: true }).waitFor();
	await emit({ type: 'dashboard-placement', placement: 'invalid' });
	await page.getByRole('button', { name: 'Move to Bottom Panel', exact: true }).waitFor();
	assert.equal(await page.getByRole('button', { name: /^Move to / }).count(), 1);
	await page.keyboard.press('Escape');
	assert.equal(await placementMenu.getAttribute('open'), null);
	assert.equal(await moreActions.evaluate((element) => element === document.activeElement), true);
	assert.deepEqual(placementRequests, ['editor']);
	await moreActions.click();
	await page.getByRole('button', { name: 'Move to Bottom Panel', exact: true }).click();
	assert.deepEqual(placementRequests, ['editor', 'panel']);
	await moreActions.click();
	await page.getByRole('button', { name: 'Move to Editor Tab', exact: true }).waitFor();
	await page.getByRole('heading', { name: 'Providers & models', exact: true }).click();
	assert.equal(await placementMenu.getAttribute('open'), null);
	assert.equal(await page.getByRole('button', { name: 'Use a Cursor model once', exact: true }).count(), 0);
	assert.equal(await page.getByRole('button', { name: 'Analytics', exact: true }).count(), 0);
	assert.equal(await page.getByText('Failed to fetch', { exact: true }).count(), 0);
	assert.equal(await page.getByRole('checkbox', { name: /Use Ungate/ }).count(), 0);
	assert.equal(await page.getByRole('button', { name: 'Open Cursor Models', exact: true }).count(), 1);
	const connection = page.getByRole('region', { name: 'Connection', exact: true });
	const ngrokChoice = connection.getByRole('button', { name: 'ngrok', exact: true });
	const keyField = connection.getByLabel('Ungate API key', { exact: true });
	await page.waitForFunction(() => !!document.querySelector<HTMLInputElement>('[aria-label="Ungate API key"]')?.value);
	assert.equal(await keyField.getAttribute('type'), 'password');
	const originalKey = await keyField.inputValue();
	await connection.getByRole('button', { name: 'Show API key', exact: true }).click();
	assert.equal(await keyField.getAttribute('type'), 'text');
	await connection.getByRole('button', { name: 'Hide API key', exact: true }).click();
	await keyField.fill('unsaved-browser-draft');
	assert.equal(await connection.getByRole('button', { name: 'Copy API key', exact: true }).isDisabled(), true);
	await emit({ type: 'service-state', state: { ...readyState, status: 'stopped' } });
	await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[aria-label="Ungate API key"]')?.disabled);
	assert.equal(await keyField.inputValue(), '');
	assert.equal(await keyField.getAttribute('type'), 'password');
	assert.equal(await connection.getByRole('button', { name: 'Copy API key', exact: true }).isDisabled(), true);
	await emit({ type: 'service-state', state: readyState });
	await keyField.waitFor();
	await page.waitForFunction(() => !document.querySelector<HTMLInputElement>('[aria-label="Ungate API key"]')?.disabled);
	assert.equal(await keyField.inputValue(), 'unsaved-browser-draft', 'API recovery preserves a local draft');
	await keyField.fill(originalKey);
	for (const provider of [undefined, null] as const) {
		await emit({
			type: 'tunnel-status',
			state: { status: 'running', provider, publicStatus: 'reachable', url: 'https://unverified.test', error: null }
		});
		await connection.getByText('Tunnel · Unverified provider · Unverified', { exact: true }).waitFor();
		assert.equal(await connection.getByLabel('Tunnel API URL', { exact: true }).inputValue(), '');
		assert.equal(await connection.getByRole('button', { name: 'Copy tunnel URL', exact: true }).isDisabled(), true);
	}
	await emit({ type: 'tunnel-status', state: { status: 'stopped', provider: 'ngrok', url: 'https://stale.test', error: null } });
	await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[aria-label="Tunnel API URL"]')?.value === '');
	assert.equal(await connection.getByRole('button', { name: 'Copy tunnel URL', exact: true }).isDisabled(), true);
	assert.equal(await connection.getByRole('button', { name: 'Copy API key', exact: true }).isEnabled(), true);
	await emit({ type: 'tunnel-config', provider: 'quick', token: '' });
	await emit({
		type: 'tunnel-status',
		state: { status: 'running', provider: 'quick', url: 'https://example.trycloudflare.com', error: null }
	});
	await connection.getByText('Tunnel · Cloudflare · Checking…', { exact: true }).waitFor();
	await connection.getByText('Tunnel · Cloudflare · Checking…', { exact: true }).waitFor();
	for (const publicStatus of ['unreachable', 'reachable'] as const) {
		await emit({
			type: 'tunnel-status',
			state: { status: 'running', provider: 'quick', publicStatus, url: 'https://example.trycloudflare.com', error: null }
		});
		await connection
			.getByText(`Tunnel · Cloudflare · ${publicStatus === 'reachable' ? 'Connected' : 'Unavailable'}`, { exact: true })
			.waitFor();
	}
	await ngrokChoice.click();
	assert.deepEqual(tunnelSelections, ['ngrok']);
	assert.equal(await ngrokChoice.isDisabled(), true, 'selection waits for confirmation');
	assert.equal(await ngrokChoice.getAttribute('aria-pressed'), 'false', 'pending selection is not active');
	await emit({ type: 'tunnel-config', provider: 'quick', token: '' });
	await ngrokChoice.waitFor({ state: 'visible' });
	await page.waitForFunction(() => !document.querySelector('button[aria-pressed="false"][disabled]'));
	assert.equal(await ngrokChoice.getAttribute('aria-pressed'), 'false', 'cancellation preserves selection');
	await ngrokChoice.click();
	await emit({ type: 'tunnel-config', provider: 'ngrok', token: '' });
	await connection.getByText(/Selected ngrok differs from Cloudflare/).waitFor();
	assert.equal(await connection.getByLabel('Cloudflare protocol', { exact: true }).count(), 0);
	assert.equal(
		await connection
			.locator('details')
			.filter({ has: page.locator('summary', { hasText: 'ngrok account' }) })
			.getAttribute('open'),
		''
	);
	await connection.getByText(/Selected ngrok differs from Cloudflare/).waitFor();
	assert.equal(
		await connection.getByLabel('Tunnel API URL', { exact: true }).inputValue(),
		'https://example.trycloudflare.com/v1'
	);
	for (const status of ['installing', 'starting'] as const) {
		await emit({ type: 'tunnel-status', state: { status, provider: null, url: null, error: null } });
		const stage = status === 'installing' ? 'Installing' : 'Starting';
		await connection.getByText(`Tunnel · ngrok · ${stage}…`, { exact: true }).waitFor();

		assert.equal(await connection.getByText(/Check Cursor for a replacement confirmation/).count(), 0);
		assert.equal(await ngrokChoice.getAttribute('aria-pressed'), 'true');
		assert.equal(await ngrokChoice.isDisabled(), true);
		assert.equal(await connection.getByLabel('Tunnel API URL', { exact: true }).inputValue(), '');
	}
	await emit({ type: 'tunnel-status', state: { status: 'stopped', url: null, error: null } });
	assert.equal(await connection.getByLabel('Tunnel API URL', { exact: true }).inputValue(), '');
	assert.equal(await connection.getByRole('button', { name: 'Start tunnel', exact: true }).isDisabled(), true);
	await connection.getByText('Save an ngrok authtoken before starting ngrok.', { exact: true }).waitFor();
	await connection.getByLabel('ngrok authtoken', { exact: true }).fill('test-token');
	await connection.getByRole('button', { name: 'Save', exact: true }).click();
	assert.equal(await connection.getByRole('button', { name: 'Saving…', exact: true }).isDisabled(), true);
	assert.equal(await page.getByText('ngrok authtoken saved', { exact: true }).count(), 0, 'posting is not persistence');
	await emit({ type: 'tunnel-config', provider: 'ngrok', token: '' });
	await page.getByRole('alert').getByText('The ngrok authtoken was not saved. Try again.', { exact: true }).waitFor();
	await page.getByRole('alert').getByRole('button', { name: 'Dismiss notification' }).click();
	await connection.getByRole('button', { name: 'Save', exact: true }).click();
	await emit({ type: 'tunnel-config', provider: 'ngrok', token: 'test-token' });
	await page.getByText('ngrok authtoken saved', { exact: true }).waitFor();
	await page.locator('.ug-toast[role="status"]').getByRole('button', { name: 'Dismiss notification' }).click();
	assert.equal(await connection.getByRole('button', { name: 'Start tunnel', exact: true }).isEnabled(), true);
	await emit({
		type: 'tunnel-status',
		state: { status: 'running', provider: 'ngrok', url: 'https://example.ngrok-free.app', error: null }
	});
	await connection.getByText('Tunnel · ngrok · Checking…', { exact: true }).waitFor();
	assert.equal(await connection.getByLabel('Tunnel API URL', { exact: true }).inputValue(), 'https://example.ngrok-free.app/v1');
	await emit({ type: 'tunnel-config', provider: 'quick', token: '' });
	await emit({
		type: 'tunnel-status',
		state: { status: 'running', provider: 'quick', url: 'https://example.trycloudflare.com', error: null }
	});
	await page.getByRole('button', { name: 'Copy tunnel URL', exact: true }).click();
	assert.equal(
		await page.getByRole('button', { name: 'Copy API key', exact: true }).isEnabled(),
		true,
		'copy does not dim the panel'
	);
	await page.getByText('Tunnel URL copied', { exact: true }).waitFor();
	await page.waitForTimeout(1600);
	assert.equal(
		await page.getByRole('button', { name: 'Tunnel URL copied', exact: true }).count(),
		1,
		'inline copy confirmation remains visible long enough to notice'
	);
	await page.locator('.ug-toast[role="status"]').getByRole('button', { name: 'Dismiss notification' }).click();
	await page.getByRole('button', { name: 'Copy API key', exact: true }).click();
	const copied = page.getByText('API key copied', { exact: true });
	await copied.waitFor();
	assert.equal(await page.getByRole('button', { name: 'API key copied', exact: true }).count(), 1);
	assert.equal(await copied.evaluate((element) => getComputedStyle(element.closest('.ug-toast')!).position), 'fixed');
	const statusToast = page.locator('.ug-toast[role="status"]');
	await statusToast.hover();
	await page.waitForTimeout(4200);
	assert.equal(await copied.count(), 1, 'hover pauses status auto-dismiss');
	await page.mouse.move(0, 0);
	await copied.waitFor({ state: 'hidden', timeout: 4500 });
	await page.getByRole('button', { name: 'Copy API key', exact: true }).click();
	const dismissStatus = statusToast.getByRole('button', { name: 'Dismiss notification' });
	await dismissStatus.focus();
	await page.waitForTimeout(4200);
	assert.equal(await copied.count(), 1, 'keyboard focus pauses status auto-dismiss');
	await dismissStatus.evaluate((element) => element.blur());
	await copied.waitFor({ state: 'hidden', timeout: 4500 });
	await page.getByRole('button', { name: 'Reload window', exact: true }).click();
	const errorToast = page.getByRole('alert');
	await errorToast.getByText('Reload is emulated in this browser test.', { exact: true }).waitFor();
	await page.getByRole('button', { name: 'Copy API key', exact: true }).click();
	assert.equal(await errorToast.count(), 1, 'status cannot displace an active error');
	await page.waitForTimeout(4200);
	assert.equal(await errorToast.count(), 1, 'errors never auto-dismiss');
	await errorToast.getByRole('button', { name: 'Dismiss notification' }).click();
	await copied.waitFor();
	const repeatedTunnelError = 'Tunnel restart is required.';
	await emit({
		type: 'tunnel-status',
		state: { status: 'error', url: null, error: repeatedTunnelError }
	});
	await page.getByRole('alert').getByText(repeatedTunnelError, { exact: true }).waitFor();
	assert.equal(
		await page.getByRole('button', { name: 'Copy API key', exact: true }).count(),
		1,
		'the API key stays available when the tunnel is not running'
	);
	await page.getByRole('alert').getByRole('button', { name: 'Dismiss notification' }).click();
	await page.getByRole('button', { name: 'Usage', exact: true }).click();
	await page.getByRole('button', { name: 'Connection', exact: true }).click();
	assert.equal(
		await page.getByRole('alert').getByText(repeatedTunnelError, { exact: true }).count(),
		0,
		'navigation does not announce the same persistent tunnel error again'
	);
	await emit({
		type: 'tunnel-status',
		state: { status: 'running', url: 'https://example.trycloudflare.com', error: null }
	});
	await page.getByRole('button', { name: 'Models', exact: true }).click();
	await page.getByLabel('More actions', { exact: true }).click();
	await page.getByRole('button', { name: 'Extension settings', exact: true }).click();
	assert.ok(actionRequests.includes('open-extension-settings'));
	assert.equal(
		await page
			.locator('summary')
			.filter({ hasText: /^Advanced(?: settings| editor preferences)?$/ })
			.count(),
		0
	);
	assert.equal(await page.getByLabel('Control Shift top-row zero', { exact: true }).count(), 1);
	await page.getByText('API configuration', { exact: true }).click();
	await page.getByText('Tunnel options', { exact: true }).click();
	assert.equal(await page.getByLabel('Provider header timeout (s)', { exact: true }).inputValue(), '40');
	assert.equal(await page.getByLabel('Connect timeout (s)', { exact: true }).inputValue(), '60');
	const timeoutInput = page.getByLabel('Provider header timeout (s)', { exact: true });
	await timeoutInput.fill('4');
	await timeoutInput.press('Enter');
	await page.getByRole('alert').filter({ hasText: 'Enter 5–120.' }).waitFor();
	assert.equal(preferenceWrites.length, 0);
	await timeoutInput.fill('55');
	assert.equal(preferenceWrites.length, 0, 'typing does not save');
	await timeoutInput.press('Enter');
	await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
	assert.equal(dashboardPreferences['network.providerHeaderTimeoutSeconds'], 55);
	await emit({ type: 'dashboard-preferences', values: { ...dashboardPreferences, 'network.providerHeaderTimeoutSeconds': 65 } });
	assert.equal(await timeoutInput.inputValue(), '65', 'configuration changes synchronize without API save');
	const dismissNotification = page.getByRole('button', { name: 'Dismiss notification', exact: true });
	let notices = await dismissNotification.count();
	while (notices > 0) {
		await dismissNotification.click();
		notices = await dismissNotification.count();
	}
	await page.getByText('API configuration', { exact: true }).click();
	await page.getByLabel('More actions', { exact: true }).click();
	await page.getByRole('button', { name: 'Stop API and tunnel · all windows', exact: true }).waitFor();
	await page.keyboard.press('Escape');
	assert.equal(await page.locator('details.ug-overflow').getAttribute('open'), null);
	await page.getByLabel('More actions', { exact: true }).click();
	await page.getByRole('button', { name: 'Stop API and tunnel · all windows', exact: true }).click();
	await page.getByText('Stop Shared API and Tunnel: done', { exact: true }).waitFor();
	assert.equal(await page.locator('details.ug-overflow').getAttribute('open'), null);
	if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'connection.png'), fullPage: true });
	// A repeated health message must not reset an in-progress settings edit.
	await page.getByText('API configuration', { exact: true }).click();
	assert.equal(await page.getByLabel('Cloudflare protocol', { exact: true }).inputValue(), 'http2');
	await page.getByLabel('Cloudflare protocol', { exact: true }).selectOption('quic');
	await page.getByLabel('Port', { exact: true }).fill('47999');
	await page.getByText('Model instructions', { exact: true }).click();
	await page.getByLabel('Global instruction', { exact: true }).fill('Retain this instruction draft.');
	assert.equal(await page.getByLabel('Port', { exact: true }).count(), 1);
	assert.equal(await page.getByLabel('Cloudflare protocol', { exact: true }).count(), 1);
	assert.equal(await page.getByLabel('Global instruction', { exact: true }).count(), 1);
	await emit({ type: 'service-state', state: readyState });
	await page.getByRole('button', { name: 'Copy API key', exact: true }).click();
	await page.getByText('API key copied', { exact: true }).waitFor();
	assert.equal(await page.getByLabel('Port', { exact: true }).inputValue(), '47999');
	assert.equal(await page.getByLabel('Cloudflare protocol', { exact: true }).inputValue(), 'quic');
	assert.equal(await page.getByLabel('Global instruction', { exact: true }).inputValue(), 'Retain this instruction draft.');
	assert.equal(await connection.getByRole('button', { name: 'Save & restart API', exact: true }).count(), 2);
	await page.getByRole('button', { name: 'Usage', exact: true }).click();
	await page.getByRole('heading', { name: 'Subscription usage', exact: true }).waitFor();
	await page.getByText('Connect a provider in Connection to see subscription usage.', { exact: true }).waitFor();
	assert.equal(await page.getByRole('heading', { name: 'ChatGPT / Codex', exact: true }).count(), 0);
	assert.equal(await page.getByLabel('Automatically refresh', { exact: true }).count(), 0);
	assert.equal(
		await page
			.getByText('Enable automatic refresh to use status bar widgets. Your widget selections are kept.', { exact: true })
			.count(),
		0
	);
	assert.equal(await page.getByLabel('Refresh interval in seconds', { exact: true }).count(), 0);
	assert.equal(await page.getByRole('button', { name: 'Refresh', exact: true }).count(), 0);
	assert.equal(await page.locator('progress').count(), 0);
	if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'usage-empty.png'), fullPage: true });
	await page.getByRole('button', { name: 'Connection', exact: true }).click();
	await page.getByRole('button', { name: 'Usage', exact: true }).click();
	assert.equal(await page.getByText('Connect a provider in Connection to see subscription usage.', { exact: true }).count(), 1);
	assert.equal(await page.getByText('Reading subscription limits…', { exact: true }).count(), 0);
	assert.equal(await page.getByRole('button', { name: 'Refresh', exact: true }).count(), 0);
	assert.equal(await page.getByLabel('Automatically refresh', { exact: true }).count(), 0);
	// Background snapshots must not shift cards, replace focused drafts, or tick timestamps.
	const usageState = {
		data: {
			providers: [
				{
					provider: 'claude',
					status: 'ok',
					message: null,
					checkedAt: '2026-11-07T10:00:00Z',
					fetchedAt: '2026-11-07T10:00:00Z',
					stale: false,
					windows: [],
					source: null,
					contract: 'internal'
				}
			]
		},
		preferences: { autoRefresh: false, intervalSeconds: 60, widgets: { claude: false, openai: false, minimax: false } },
		loading: false,
		error: null,
		nextUpdate: '2026-11-07T10:00:30Z'
	};
	await emit({ type: 'usage-state', state: usageState });
	const usageCard = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Claude', exact: true }) });
	await usageCard.waitFor();
	const refreshButton = page.getByRole('button', { name: 'Refresh', exact: true });
	await refreshButton.waitFor();
	const autoRefresh = page.getByLabel('Automatically refresh', { exact: true });
	await autoRefresh.waitFor();
	assert.equal(await autoRefresh.isChecked(), false);
	assert.equal(await page.getByLabel('Refresh interval in seconds', { exact: true }).count(), 0);
	await autoRefresh.check();
	const refreshInterval = page.getByLabel('Refresh interval in seconds', { exact: true });
	await refreshInterval.waitFor();
	assert.equal(await refreshInterval.inputValue(), '60');
	await refreshInterval.fill('14');
	await refreshInterval.press('Enter');
	await page.getByText('Enter a whole number from 15 to 3600 seconds.', { exact: true }).waitFor();
	await refreshInterval.press('Escape');
	assert.equal(await refreshInterval.inputValue(), '60');
	await refreshInterval.fill('30');
	await refreshInterval.press('Enter');
	await page.waitForFunction(
		() => document.querySelector<HTMLInputElement>('[aria-label="Refresh interval in seconds"]')?.value === '30'
	);
	assert.equal(await refreshInterval.inputValue(), '30');
	await autoRefresh.uncheck();
	await page.getByLabel('Refresh interval in seconds', { exact: true }).waitFor({ state: 'detached' });
	assert.equal(await page.getByLabel('Refresh interval in seconds', { exact: true }).count(), 0);
	await page
		.getByText('Enable automatic refresh to use status bar widgets. Your widget selections are kept.', { exact: true })
		.waitFor();
	await autoRefresh.check();
	await refreshInterval.waitFor();
	if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'usage.png'), fullPage: true });
	const lastData = usageCard.getByText(/^Last data:/);
	const timestamp = await lastData.textContent();
	const widget = usageCard.getByLabel('Show Claude limits in status bar');
	const widgetBounds = await widget.boundingBox();
	const timestampBounds = await lastData.boundingBox();
	assert.ok(widgetBounds!.y > timestampBounds!.y);
	const syncedUsageState = {
		...usageState,
		preferences: { ...usageState.preferences, autoRefresh: true, intervalSeconds: 30 }
	};
	await refreshInterval.fill('47');
	const cardBounds = await usageCard.boundingBox();
	for (const loading of [true, false, true, false]) {
		await emit({
			type: 'usage-state',
			state: {
				...syncedUsageState,
				loading,
				nextUpdate: loading ? null : syncedUsageState.nextUpdate,
				data: { providers: [{ ...syncedUsageState.data.providers[0], checkedAt: '2026-11-07T10:00:01Z' }] }
			}
		});
		assert.equal(await refreshInterval.inputValue(), '47');
		assert.equal(await refreshInterval.evaluate((input) => input === document.activeElement), true);
		assert.equal(await lastData.textContent(), timestamp);
		assert.deepEqual(await usageCard.boundingBox(), cardBounds);
		assert.equal(await page.getByText(/Next update:/).count(), 0);
		assert.equal(await page.getByText('Reading subscription limits…', { exact: true }).count(), 0);
	}
	await refreshInterval.press('Escape');
	// An older API gets a recovery action, never a dead-end 404 Usage screen.
	await emit({
		type: 'service-state',
		state: describeService({ service: 'ungate', pid: 123, version: null, protocolVersion: null, artifactDigest: null })
	});
	await page.getByText('Shared API update required', { exact: true }).waitFor();
	await page.getByRole('button', { name: 'Update shared API', exact: true }).click();
	await page.getByText('Restart Shared API: done', { exact: true }).waitFor();
	await page.getByRole('button', { name: 'Connection', exact: true }).click();
	await page.getByRole('heading', { name: 'Connection', exact: true }).waitFor();
	if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'api-update.png'), fullPage: true });
	await emit({ type: 'service-state', state: readyState });
	await page.getByRole('heading', { name: 'Providers & models', exact: true }).waitFor();
	const serviceControls = page.getByRole('region', { name: 'Connection', exact: true });
	await serviceControls.getByRole('button', { name: 'Restart API', exact: true }).waitFor();
	await serviceControls.getByRole('button', { name: 'Restart tunnel', exact: true }).waitFor();
	await serviceControls.getByRole('button', { name: 'Stop', exact: true }).waitFor();
	for (const buttonName of ['Restart API', 'Restart tunnel', 'Stop'])
		assert.equal(
			await serviceControls
				.getByRole('button', { name: buttonName, exact: true })
				.evaluate((button) => getComputedStyle(button).borderStyle),
			'solid'
		);
	await page.getByRole('button', { name: 'Restart API', exact: true }).click();
	await page.getByText('Restart Shared API: done', { exact: true }).waitFor();
	assert.ok(actionRequests.includes('restart-services'));
	const degradedLogsState = { ...readyState, logsConnected: false };
	await emit({ type: 'service-state', state: degradedLogsState });
	await page.getByText('API logging is disconnected', { exact: true }).waitFor();
	await page.getByText('The API is running, but new diagnostic messages cannot be displayed.', { exact: true }).waitFor();
	await page.getByRole('button', { name: 'Restart shared API', exact: true }).waitFor();
	await emit({ type: 'service-state', state: readyState });
	await page.getByRole('button', { name: 'Manage Claude', exact: true }).click();
	await page.getByRole('button', { name: 'Close Claude', exact: true }).waitFor();
	const familyButton = page.locator('button[aria-controls^="model-family-"]').first();
	await familyButton.waitFor();
	assert.equal(await familyButton.getAttribute('aria-expanded'), 'true');
	await page.getByRole('columnheader', { name: 'Reasoning', exact: true }).waitFor();
	await page.getByRole('columnheader', { name: 'Standard', exact: true }).waitFor();
	assert.equal(await page.getByText('Advanced details', { exact: true }).count(), 0);
	await page.getByLabel('Model ID', { exact: true }).waitFor();
	const advancedOptions = page.locator('details').filter({ hasText: 'Advanced options' });
	await advancedOptions.locator('summary').click();
	assert.equal(await advancedOptions.getAttribute('open'), '');
	await advancedOptions.locator('select').first().waitFor();
	await familyButton.click();
	assert.equal(await familyButton.getAttribute('aria-expanded'), 'false');
	assert.equal(await page.getByRole('columnheader', { name: 'Reasoning', exact: true }).count(), 0);
	await familyButton.click();
	await page.getByRole('columnheader', { name: 'Reasoning', exact: true }).waitFor();
	await page.getByRole('button', { name: 'Sync Models', exact: true }).click();
	await page
		.getByText('Connect this provider before syncing models. Configured models were kept as fallback.', { exact: true })
		.waitFor();
	assert.deepEqual(browserFetches, []);
	await page.getByRole('button', { name: 'Close Claude', exact: true }).click();
	await page.getByRole('button', { name: 'Reload window', exact: true }).click();
	await page.getByText('Reload is emulated in this browser test.', { exact: true }).waitFor();
	await page.locator('.ug-toast[role="alert"]').getByRole('button', { name: 'Dismiss notification' }).click();
	// Check native light-theme tokens and the compact layout.
	await page.evaluate(() => {
		const style = document.documentElement.style;
		style.setProperty('--vscode-editor-background', '#ffffff');
		style.setProperty('--vscode-editor-foreground', '#202020');
		style.setProperty('--vscode-descriptionForeground', '#555555');
	});
	assert.equal(await page.locator('body').evaluate((element) => getComputedStyle(element).color), 'rgb(32, 32, 32)');
	for (const width of [320, 420, 580, 581, 960]) {
		await page.setViewportSize({ width, height: 820 });
		const compact = width <= 580;
		assert.equal(await page.locator('.ug-header-action').first().isVisible(), !compact);
		const navigation = await page.getByRole('button', { name: 'Connection', exact: true }).boundingBox();
		const overflow = await page.getByLabel('More actions', { exact: true }).boundingBox();
		assert.ok(navigation && overflow);
		assert.ok(Math.abs(navigation.y + navigation.height / 2 - overflow.y - overflow.height / 2) < 2);
		await page.getByLabel('More actions', { exact: true }).click();
		assert.equal(await page.locator('.ug-compact-action').first().isVisible(), compact);
		if (compact) {
			await page.getByRole('button', { name: 'Models', exact: true }).click();
			assert.equal(actionRequests.at(-1), 'open-cursor-models');
			await page.getByLabel('More actions', { exact: true }).click();
			assert.equal(await page.getByRole('button', { name: 'Reload window', exact: true }).isVisible(), true);
			await page.keyboard.press('Escape');
		} else await page.keyboard.press('Escape');
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
	}
	await page.setViewportSize({ width: 420, height: 820 });
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
	if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, 'light-narrow.png'), fullPage: true });

	// Reproduce startup failure before any API request and check recovery controls.
	await verifySpacingSnapshotRegression(page);
	await verifyDashboardSpacing(page);
	await emit({
		type: 'service-state',
		state: {
			status: 'error',
			version: null,
			expectedVersion: UNGATE_VERSION,
			canUpdate: false,
			message: 'Node.js was not found or is incompatible.',
			logsConnected: true
		}
	});
	await page.getByRole('button', { name: 'Choose Node.js', exact: true }).click();
	await verifyBannerSpacing(page);
	await page.getByText('Choose Node.js Executable: done', { exact: true }).waitFor();
	assert.ok(actionRequests.includes('choose-node-runtime'));
	await emit({ type: 'service-state', state: readyState });
	await emit({
		type: 'log-bulk',
		source: 'api',
		entries: [{ timestamp: Date.now(), level: 'error', message: 'Node.js was not found or is incompatible.' }],
		entryIds: ['api-initial']
	});
	await page.getByRole('button', { name: 'Logs', exact: true }).click();
	await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[type="number"]')?.value === '700');
	assert.equal(await page.getByLabel('Entries per source', { exact: true }).inputValue(), '700');
	await page.getByLabel('Entries per source', { exact: true }).fill('900');
	await page.getByLabel('Entries per source', { exact: true }).blur();
	await page.getByRole('status').filter({ hasText: 'Saved' }).waitFor();
	assert.equal(dashboardPreferences['logs.maxEntries'], 900);
	const logPanel = page.getByRole('region', { name: 'API log entries', exact: true });
	const logText = logPanel.locator('.ug-log-message');
	await logText.getByText('Node.js was not found or is incompatible.', { exact: true }).waitFor();
	await emit({
		type: 'log-bulk',
		source: 'api',
		entries: Array.from({ length: 40 }, (_, index) => ({
			timestamp: Date.now() + index,
			level: 'info',
			message: `Live tail entry ${index + 1}`
		})),
		entryIds: Array.from({ length: 40 }, (_, index) => `api-${index + 1}`)
	});
	await emit({
		type: 'log-bulk',
		source: 'tunnel',
		entries: Array.from({ length: 40 }, (_, index) => ({
			timestamp: Date.now() + index,
			level: 'info',
			message: `Tunnel tail entry ${index + 1}`
		})),
		entryIds: Array.from({ length: 40 }, (_, index) => `tunnel-${index + 1}`)
	});
	await logText.getByText('Live tail entry 40', { exact: true }).waitFor();
	const tunnelPanel = page.getByRole('region', { name: 'Tunnel log entries', exact: true });
	await tunnelPanel.locator('.ug-log-message').getByText('Tunnel tail entry 40', { exact: true }).waitFor();
	await page.waitForFunction(
		() => {
			const panel = document.querySelector<HTMLElement>('[aria-label="API log entries"]');

			return !!panel && panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 24;
		},
		undefined,
		{ timeout: 5000 }
	);
	await logPanel.evaluate((panel) => {
		panel.scrollTop = 0;
		panel.dispatchEvent(new Event('scroll'));
	});
	await tunnelPanel.evaluate((panel) => {
		panel.scrollTop = 0;
		panel.dispatchEvent(new Event('scroll'));
	});
	for (const source of ['api', 'tunnel'] as const) {
		for (let index = 1; index <= 3; index += 1) {
			await emit({
				type: 'log',
				source,
				entry: { timestamp: Date.now() + 100 + index, level: 'info', message: `${source} paused entry ${index}` },
				entryId: `${source}-new-${index}`
			});
		}
	}
	const apiNewLogs = page.getByRole('button', { name: '3 new API log entries. Jump to latest.', exact: true });
	const tunnelNewLogs = page.getByRole('button', { name: '3 new Tunnel log entries. Jump to latest.', exact: true });
	await apiNewLogs.waitFor();
	await tunnelNewLogs.waitFor();
	assert.equal(await logPanel.evaluate((panel) => panel.scrollTop), 0);
	assert.equal(await tunnelPanel.evaluate((panel) => panel.scrollTop), 0);
	await apiNewLogs.click();
	await tunnelNewLogs.click();
	await page.waitForFunction(
		() => {
			const panels = [...document.querySelectorAll<HTMLElement>('[aria-label$="log entries"]')];

			return panels.length === 2 && panels.every((panel) => panel.scrollHeight - panel.scrollTop - panel.clientHeight <= 24);
		},
		undefined,
		{ timeout: 5000 }
	);
	// Text remains readable even if a third-party surface palette uses white.
	// The extension owns the preference; bulk updates must apply it to entries and identities together.
	for (const maxEntries of [100, 1000]) {
		await emit({
			type: 'log-bulk',
			source: 'api',
			maxEntries,
			entries: Array.from({ length: 200 }, (_, index) => ({
				timestamp: Date.now() + index,
				level: 'info',
				message: `Capacity entry ${index}`
			})),
			entryIds: Array.from({ length: 200 }, (_, index) => `capacity-${index}`)
		});
		await page.waitForFunction(
			(expected) => document.querySelectorAll('[aria-label="API log entries"] .ug-log-message').length === expected,
			Math.min(200, maxEntries)
		);
	}
	const ngrokRaw = [
		{ t: '2026-11-22T09:00:00Z', lvl: 'info', obj: 'join', msg: 'join connections' },
		{ t: '2026-11-22T09:00:01Z', lvl: 'info', obj: 'tunnels', msg: 'started tunnel' },
		{ t: '2026-11-22T09:00:02Z', lvl: 'warn', obj: 'join', msg: 'join connections', err: 'retry warning' },
		{ t: '2026-11-22T09:00:03Z', lvl: 'error', msg: 'session failed', err: 'upstream unavailable' }
	].map((entry) => JSON.stringify(entry));
	await emit({
		type: 'log-bulk',
		source: 'tunnel',
		entries: ngrokRaw.filter((line) => !isRoutineNgrokConnection(line)).map((line) => parseCloudflaredLogLine(line)),
		entryIds: ['ngrok-start', 'ngrok-warning', 'ngrok-error']
	});
	const tunnelLogs = page.getByRole('region', { name: 'Tunnel log entries', exact: true });
	await tunnelLogs.getByText('started tunnel', { exact: true }).waitFor();
	await tunnelLogs.getByText('join connections · error: retry warning', { exact: true }).waitFor();
	await tunnelLogs.getByText('session failed · error: upstream unavailable', { exact: true }).waitFor();
	assert.equal(await tunnelLogs.getByText('join connections', { exact: true }).count(), 0);
	await verifyLogPanels(page, emit);
	for (const [name, background, foreground] of [
		['dark', '#1e1e1e', '#dddddd'],
		['light', '#ffffff', '#202020'],
		['high-contrast', '#000000', '#ffffff']
	]) {
		await page.evaluate(
			({ background, foreground }) => {
				const style = document.documentElement.style;
				style.setProperty('--vscode-editor-background', background);
				style.setProperty('--vscode-editor-foreground', foreground);
				style.setProperty('--vscode-descriptionForeground', foreground);
				style.setProperty('--vscode-errorForeground', background === '#ffffff' ? '#c00000' : '#ff8080');
				style.setProperty('--vscode-textCodeBlock-background', '#ffffff');
			},
			{ background, foreground }
		);
		const colors = await logPanel.evaluate((panel) => {
			const text = panel.querySelector('.ug-log-message')!;

			return { background: getComputedStyle(panel).backgroundColor, foreground: getComputedStyle(text).color };
		});
		const rgb = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number);
		const luminance = (values: number[]) =>
			values
				.map((number) => number / 255)
				.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
				.reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
		const a = luminance(rgb(colors.background)),
			b = luminance(rgb(colors.foreground));
		assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5, `Logs contrast in ${name}`);
		await page.getByLabel('More actions', { exact: true }).click();
		await page.getByRole('button', { name: 'Reload window', exact: true }).click();
		const themeToast = page.locator('.ug-toast');
		await themeToast.waitFor();
		const toastColors = await themeToast.evaluate((element) => ({
			background: getComputedStyle(element).backgroundColor,
			foreground: getComputedStyle(element.querySelector('p')!).color
		}));
		const ta = luminance(rgb(toastColors.background)),
			tb = luminance(rgb(toastColors.foreground));
		assert.ok((Math.max(ta, tb) + 0.05) / (Math.min(ta, tb) + 0.05) >= 4.5, `Toast fallback contrast in ${name}`);
		if (screenshotDirectory) await page.screenshot({ path: join(screenshotDirectory, `logs-${name}.png`), fullPage: true });
	}
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
	const themeAudit = await verifyDashboardThemes(page, screenshotDirectory);
	await page.emulateMedia({ forcedColors: 'active', colorScheme: 'light' });
	await page.getByLabel('More actions', { exact: true }).click();
	const forcedBorder = await page.getByRole('button', { name: 'Models', exact: true }).evaluate((element) => {
		const style = getComputedStyle(element);

		return { border: style.borderTopColor, background: getComputedStyle(document.body).backgroundColor };
	});
	assert.notEqual(forcedBorder.border, forcedBorder.background, 'Controls need a boundary in Windows forced-colors');
	await page.keyboard.press('Escape');
	await page.emulateMedia({ forcedColors: 'none' });
	assert.ok(
		actionRequests.includes('open-cursor-models') &&
			actionRequests.includes('copy-api-key') &&
			actionRequests.includes('stop-services') &&
			actionRequests.includes('restart-services') &&
			actionRequests.includes('reload-window')
	);
	assert.deepEqual(errors, []);
	assert.deepEqual(browserFetches, []);
	assert.equal(await page.evaluate(() => '__ADMIN_TOKEN__' in window), false);
	const browserVersion = browser.version();
	console.log(
		JSON.stringify({
			check: 'dashboard-browser',
			status: 'PASS',
			browser: 'Chromium',
			browserVersion,
			realApi: true,
			realBridge: true,
			nativeActionsEmulated: true,
			actionRequests,
			versionRecovery: true,
			draftSurvivesHealthSync: true,
			narrowAndLightTheme: true,
			logsContrastAcrossThemes: true,
			nodeRecoveryAction: true,
			logPanelBehavior: true,
			themeAudit,
			cspConnectNone: true,
			browserHttpFetches: 0,
			analyticsRemoved: true,
			missingUsageIsNotZero: true,
			pageErrors: 0,
			providerTraffic: false
		})
	);
} finally {
	bridge?.dispose();
	await browser?.close();
	server.close();
	child.kill();
	if (child.exitCode === null && child.signalCode === null)
		await new Promise<void>((resolveExit) => {
			const shutdownTimeout = setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {}
				resolveExit();
			}, 2000);
			child.once('exit', () => {
				clearTimeout(shutdownTimeout);
				resolveExit();
			});
		});
	if (previousAdmin === undefined) delete process.env.UNGATE_ADMIN_TOKEN;
	else process.env.UNGATE_ADMIN_TOKEN = previousAdmin;
	rmSync(directory, { recursive: true, force: true });
	clearTimeout(hardTimeout);
}
