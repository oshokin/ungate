import * as path from 'node:path';

import {
	dashboardActions,
	describeService,
	LOOPBACK_HOST,
	sameServiceState,
	UNGATE_VERSION,
	type DashboardAction,
	type ServiceState,
	type ApiStatus as ApiLifecycleStatus,
	type RuntimeState,
	type LogEntry,
	type TunnelState
} from '@ungate/shared/frontend';
import * as vscode from 'vscode';

import { apiArtifactDigest } from './api-artifact';
import { ApiServer } from './api-server';
import { openCursorModels } from './cursor-settings';
import { Dashboard, type Msg } from './dashboard';
import { extensionCommands } from './extension-commands';
import { ExtensionStatusBar, type UngateConnectionStatus } from './extension-status-bar';
import { readApiHealth, readAppSettings, readSubscriptionUsage, readTunnelProtocol } from './local-api';
import { NgrokTokenStore } from './ngrok-token-store';
import { chooseNodeRuntime } from './node-runtime-settings';
import { RuntimeStateStore } from './runtime-state';
import { config } from './runtime-state/config';
import { SharedServiceController } from './shared-service-controller';
import { formatSubscriptionLimitLine, formatSubscriptionLimitTooltip } from './subscription-limits';
import { TunnelManager } from './tunnel-manager';
import { UsageController } from './usage-controller';
import { ManagedProcess } from './utils/managed-process';

/** Right-side status bar priority. Higher values sit closer to the right edge. */
const STATUS_BAR_PRIORITY = 100;
/** Sits beside the connection item. Hidden until a connected provider returns windows. */
const LIMITS_STATUS_BAR_PRIORITY = 99;
/** Matches the API usage cache so the status line does not call providers more often. */

class ActionCancelledError extends Error {}

export class ExtensionController {
	private outputChannel!: vscode.OutputChannel;
	private statusBar!: vscode.StatusBarItem;
	private readonly usageItems = new Map<string, vscode.StatusBarItem>();
	private usage!: UsageController;
	private dashboard!: Dashboard;
	private tunnelManager!: TunnelManager;
	private ngrokToken!: NgrokTokenStore;
	private lastTunnelConfigProvider: 'quick' | 'ngrok' | null = null;
	private tunnelConfigToken: Promise<string | null> | null = null;
	private apiServer!: ApiServer;
	private services!: SharedServiceController;
	private actionInProgress = false;
	private serviceStatePublished = false;
	private serviceState: ServiceState = {
		status: 'stopped',
		version: null,
		expectedVersion: UNGATE_VERSION,
		canUpdate: false,
		message: null,
		logsConnected: true
	};

	private currentPort: number | null = null;
	private lastApiStatus: ApiLifecycleStatus | null = null;
	private lastApiError: string | null = null;
	private currentTunnelState: TunnelState = { status: 'stopped', url: null, error: null };
	private lastConnectionStatus: UngateConnectionStatus | null = null;
	private statusBarWarningTimer: NodeJS.Timeout | null = null;
	private readonly windowId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
	private heartbeatTimer: NodeJS.Timeout | null = null;
	private syncTimer: NodeJS.Timeout | null = null;
	private runtimeStateWatcher: vscode.FileSystemWatcher | null = null;
	private runtimeStateSyncDebounce: NodeJS.Timeout | null = null;
	private syncing = false;
	private extensionHostActive = false;
	private readonly activatedArtifactDigest: string | undefined;

	constructor(private readonly context: vscode.ExtensionContext) {
		this.activatedArtifactDigest = apiArtifactDigest(context);
	}

	public activate(): void {
		this.extensionHostActive = true;
		this.outputChannel = vscode.window.createOutputChannel('Ungate');
		this.context.subscriptions.push(this.outputChannel);

		// A Remote SSH window replaces its bootstrap local extension host after
		// authority resolution. Keep a stable item identity so Cursor replaces
		// the disposed bootstrap item instead of losing the recreated one.
		this.statusBar = vscode.window.createStatusBarItem(
			'ungate.connectionStatus',
			vscode.StatusBarAlignment.Right,
			STATUS_BAR_PRIORITY
		);
		this.statusBar.command = extensionCommands.openDashboard;
		this.context.subscriptions.push(this.statusBar);
		for (const [index, provider] of ['claude', 'openai', 'minimax'].entries()) {
			const item = vscode.window.createStatusBarItem(
				`ungate.usage.${provider}`,
				vscode.StatusBarAlignment.Right,
				LIMITS_STATUS_BAR_PRIORITY - index
			);
			item.command = 'ungate.openUsage';
			this.usageItems.set(provider, item);
			this.context.subscriptions.push(item);
		}
		this.usage = new UsageController(
			async (refresh, signal, force) => {
				if (!this.currentPort || this.lastApiStatus !== 'running') throw new Error('Compatible local API is not available.');
				const service = describeService(await readApiHealth(this.currentPort, signal), apiArtifactDigest(this.context));
				this.publishServiceState(service);
				if (service.status !== 'ready') throw new Error(service.message ?? 'Incompatible Ungate API');

				return readSubscriptionUsage(this.currentPort, refresh, signal, force);
			},
			() => this.isLeaderWindow(),
			(state) => {
				this.dashboard?.sendUsageState(state);
				for (const [name, item] of this.usageItems) {
					const provider = state.data?.providers.find((entry) => entry.provider === name);
					const line = provider ? formatSubscriptionLimitLine([provider]) : null;
					if (
						!state.preferences.autoRefresh ||
						!state.preferences.widgets[name as 'claude' | 'openai' | 'minimax'] ||
						!line ||
						!provider
					) {
						item.hide();
						continue;
					}
					item.text = line;
					item.accessibilityInformation = { label: line };
					const tip = new vscode.MarkdownString();
					tip.appendText(formatSubscriptionLimitTooltip([provider]));
					tip.appendMarkdown('\n\n[Open Usage](command:ungate.openUsage)');
					tip.isTrusted = { enabledCommands: ['ungate.openUsage'] };
					item.tooltip = tip;
					item.show();
				}
			}
		);
		this.context.subscriptions.push(
			this.usage,
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration('ungate.usage')) this.usage.configure();
			}),
			vscode.commands.registerCommand('ungate.openUsage', () => {
				this.dashboard.show();
				this.dashboard.openUsage();
			})
		);
		this.usage.configure();
		// Render immediately in every local and Remote SSH window. Runtime-state
		// bootstrap is asynchronous and must not gate status-bar visibility.
		this.updateStatusBar();

		this.ngrokToken = new NgrokTokenStore(this.context.secrets);
		this.context.subscriptions.push(
			this.context.secrets.onDidChange((event) => {
				if (event.key !== 'ungate.ngrokAuthToken') return;
				this.tunnelConfigToken = null;
				void this.sendTunnelConfig().catch(() => {});
			})
		);
		this.dashboard = new Dashboard(
			this.context,
			(message) => {
				this.handleDashboardMessage(message);
			},
			apiArtifactDigest(this.context),
			this.usage,
			(service) => this.publishServiceState(service)
		);
		this.context.subscriptions.push(this.dashboard);

		this.tunnelManager = new TunnelManager(
			this.windowId,
			() => this.extensionHostActive,
			(state) => {
				this.currentTunnelState = state;
				this.dashboard.sendTunnelState(state);
				this.updateStatusBar();
			},
			(entry) => {
				this.log(`[tunnel] ${entry.message}`);
				this.dashboard.pushLog('tunnel', entry);
			},
			this.ngrokToken
		);

		this.apiServer = new ApiServer(this.context, {
			onLog: (level: LogEntry['level'], message: string) => {
				this.log(message);
				this.dashboard.pushLog('api', { timestamp: Date.now(), level, message });
			},
			onPortDetected: (port: number) => {
				this.handleApiServerPortDetected(port);
			},
			onStatusChange: (status) => {
				this.handleApiServerStatusChange(status);
			},
			isLeaderWindow: () => {
				return this.isLeaderWindow();
			},
			isExtensionHostActive: () => {
				return this.extensionHostActive;
			},
			getWindowId: () => {
				return this.windowId;
			}
		});

		const openDashboard = vscode.commands.registerCommand(extensionCommands.openDashboard, () => {
			this.dashboard.show();
		});

		this.services = new SharedServiceController(
			this.apiServer,
			this.tunnelManager,
			this.windowId,
			() => this.extensionHostActive
		);
		this.context.subscriptions.push(openDashboard);
		for (const [action, definition] of Object.entries(dashboardActions)) {
			this.context.subscriptions.push(
				vscode.commands.registerCommand(definition.command, () =>
					this.runAction(action as DashboardAction).catch((error: unknown) => {
						if (error instanceof ActionCancelledError) return;
						void vscode.window.showErrorMessage(`Ungate: ${this.formatError(error)}`);
					})
				)
			);
		}

		this.startHeartbeat();
		this.startRuntimeSync();
		this.startRuntimeStateWatch();
		void this.bootstrapRuntime().catch((error: unknown) => this.log(`[startup] ${this.formatError(error)}`));

		this.context.subscriptions.push({
			dispose: () => {
				void this.stopBackendServices();
			}
		});
	}

	public async stopBackendServices(): Promise<void> {
		if (!this.extensionHostActive) return;
		this.extensionHostActive = false;

		// Detached services survive an extension-host reload and a window closing.
		// The next live window attaches to them instead of interrupting other chats.
		this.apiServer?.detach();
		this.tunnelManager?.syncMonitor(false);

		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}

		if (this.syncTimer) {
			clearInterval(this.syncTimer);
			this.syncTimer = null;
		}

		if (this.runtimeStateSyncDebounce) {
			clearTimeout(this.runtimeStateSyncDebounce);
			this.runtimeStateSyncDebounce = null;
		}

		if (this.statusBarWarningTimer) {
			clearTimeout(this.statusBarWarningTimer);
			this.statusBarWarningTimer = null;
		}

		this.usage?.dispose();

		if (this.runtimeStateWatcher) {
			this.runtimeStateWatcher.dispose();
			this.runtimeStateWatcher = null;
		}

		await RuntimeStateStore.removeClient(this.windowId).catch(() => {});
	}

	private log(msg: string): void {
		this.outputChannel.appendLine(`[${new Date().toISOString()}] ${msg}`);
	}

	private formatError(err: unknown): string {
		if (err instanceof Error) {
			return err.message;
		}

		return String(err);
	}

	private getTunnelBaseUrl(): string | null {
		return this.currentTunnelState.url;
	}

	private getTunnelApiUrl(): string | null {
		const baseUrl = this.getTunnelBaseUrl();

		if (!baseUrl) {
			return null;
		}

		return `${baseUrl}/v1`;
	}

	private getLocalApiUrl(): string | null {
		return this.currentPort ? `http://${LOOPBACK_HOST}:${this.currentPort}` : null;
	}

	private updateStatusBar(): void {
		const apiState = this.lastApiStatus ?? 'stopped';
		const tunnel = this.currentTunnelState;
		const tunnelApiUrl = this.getTunnelApiUrl();
		const status = ExtensionStatusBar.connectionStatus(apiState, tunnel, this.serviceState.status);
		const becameOffline = this.lastConnectionStatus === 'ready' && status === 'offline' && !this.actionInProgress;

		if (becameOffline) this.scheduleWarningBackgroundReset();

		this.statusBar.text = ExtensionStatusBar.statusText(status);
		this.statusBar.accessibilityInformation = {
			label: ExtensionStatusBar.accessibilityLabel(status)
		};
		this.statusBar.tooltip = ExtensionStatusBar.createTooltip(
			status,
			apiState,
			this.getLocalApiUrl(),
			this.lastApiError,
			tunnel,
			tunnelApiUrl,
			this.serviceState.message
		);
		// A persistent warning fill is for an interruption the user did not expect.
		// A build mismatch stays a normal Not ready item; the icon and tooltip carry it.
		this.statusBar.backgroundColor =
			status === 'offline' && this.statusBarWarningTimer ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
		this.statusBar.show();

		if (becameOffline) {
			// Native notifications cannot be dismissed on recovery. Keep live availability
			// in the status item instead of leaving an obsolete outage toast visible.
			this.log('Ungate connection became unavailable. See the status item for current API and public tunnel health.');
		}

		if (status !== 'connecting') this.lastConnectionStatus = status;
	}

	private applyApiServerStatus(state: ApiLifecycleStatus): void {
		this.lastApiStatus = state;
		if (state === 'running') this.lastApiError = null;
		this.updateStatusBar();
	}

	private scheduleWarningBackgroundReset(): void {
		if (this.statusBarWarningTimer) clearTimeout(this.statusBarWarningTimer);
		this.statusBarWarningTimer = setTimeout(() => {
			this.statusBarWarningTimer = null;
			this.statusBar.backgroundColor = undefined;
		}, config.extensionController.statusBarWarningMs);
	}

	private handleApiServerPortDetected(port: number): void {
		const isNew = this.currentPort !== port;
		this.currentPort = port;

		if (isNew) {
			this.log(`[port] detected: ${port}`);
			this.dashboard.setPort(port);
			void this.refreshSubscriptionLimits();
		}
	}

	private hideSubscriptionLimits(): void {
		for (const item of this.usageItems.values()) item.hide();
	}

	private async refreshSubscriptionLimits(): Promise<void> {
		if (this.usage?.state.preferences.autoRefresh) {
			this.usage.configure();
			await this.usage.load(this.isLeaderWindow());
		}
	}

	private handleApiServerStatusChange(status: ApiLifecycleStatus): void {
		const becameRunning = status === 'running' && this.lastApiStatus !== 'running';
		if (status === 'stopped' && this.lastApiStatus === 'running') {
			this.log(`[health] port ${this.currentPort} unreachable`);
		}

		this.applyApiServerStatus(status);
		if (becameRunning) void this.refreshSubscriptionLimits();
		else if (status !== 'running') this.hideSubscriptionLimits();
	}

	private async runAction(action: DashboardAction): Promise<void> {
		if (this.actionInProgress) throw new Error('Another Ungate action is still running.');
		this.actionInProgress = true;
		try {
			const settingsQueries: Partial<Record<DashboardAction, string>> = {
				'open-extension-settings': '@ext:orchidfiles.ungate',
				'open-provider-timeout-settings': '@id:ungate.network.providerHeaderTimeoutSeconds',
				'open-tunnel-timeout-settings': '@id:ungate.tunnel.connectTimeoutSeconds',
				'open-log-settings': '@id:ungate.logs.maxEntries'
			};
			const settingsQuery = settingsQueries[action];
			if (settingsQuery) {
				await vscode.commands.executeCommand('workbench.action.openSettings', settingsQuery);

				return;
			}
			if (action === 'choose-node-runtime') {
				const selected = await chooseNodeRuntime();
				if (!selected) throw new ActionCancelledError('Action cancelled.');
				const state = RuntimeStateStore.read();
				if (state.api.status !== 'running' && (!state.api.pid || !ManagedProcess.isUngateApi(state.api.pid)))
					await this.services.run('restart-services');
				await this.syncFromRuntimeState();

				return;
			}
			if (action === 'open-cursor-models') return await openCursorModels();
			if (action === 'reload-window') {
				await vscode.commands.executeCommand('workbench.action.reloadWindow');

				return;
			}
			if (action === 'copy-tunnel-url') {
				const url = this.getTunnelApiUrl();
				if (!url) throw new Error('Start the tunnel before copying its URL.');
				await vscode.env.clipboard.writeText(url);

				return;
			}
			if (action === 'copy-api-key') {
				const port = RuntimeStateStore.read().api.port;
				if (!port) throw new Error('Start the API before copying its key.');
				const settings = await readAppSettings(port);
				if (typeof settings.apiKey !== 'string' || !settings.apiKey.trim()) throw new Error('Save an API key first.');
				await vscode.env.clipboard.writeText(settings.apiKey);

				return;
			}
			if (
				action === 'stop-services' ||
				action === 'restart-services' ||
				action === 'restart-tunnel' ||
				action === 'stop-tunnel'
			) {
				const choice = await vscode.window.showWarningMessage(
					`${dashboardActions[action].title}? Active Ungate chats in every window may be interrupted.`,
					{ modal: true },
					'Continue'
				);
				if (choice !== 'Continue') throw new ActionCancelledError('Action cancelled.');
			}
			await this.services.run(action);
			await this.syncFromRuntimeState();
		} finally {
			this.actionInProgress = false;
		}
	}

	private handleDashboardMessage(message: Msg): void {
		if (message.type === 'dashboard-action') {
			void this.runAction(message.action).then(
				() => this.dashboard.sendActionResult(message.id),
				(error: unknown) =>
					this.dashboard.sendActionResult(
						message.id,
						error instanceof ActionCancelledError ? { cancelled: true } : { error: this.formatError(error) }
					)
			);

			return;
		}
		if (message.type === 'open-external-url') {
			const uri = vscode.Uri.parse(message.url);
			if (uri.scheme === 'https' || uri.scheme === 'http') void vscode.env.openExternal(uri);

			return;
		}
		if (message.type === 'webview-ready') {
			this.dashboard.sendInitialState(this.currentTunnelState);
			if (!this.serviceStatePublished) this.publishStoredServiceState();
			if (this.serviceStatePublished) this.dashboard.sendServiceState(this.serviceState);
			void this.sendTunnelConfig();

			return;
		}
		if (message.type === 'set-tunnel-provider') {
			void this.setTunnelProvider(message.provider);

			return;
		}
		if (message.type === 'set-ngrok-auth-token') {
			void this.setNgrokAuthToken(message.token);

			return;
		}
		// Older dashboards can still finish their save/restart flow during transition.
		const legacyActions = {
			'restart-server': 'restart-services',
			'start-tunnel': 'start-tunnel',
			'stop-tunnel': 'stop-tunnel',
			'restart-tunnel': 'restart-tunnel'
		} as const;
		if (message.type in legacyActions) {
			void this.runAction(legacyActions[message.type as keyof typeof legacyActions]).catch((error: unknown) => {
				if (error instanceof ActionCancelledError) return;
				void vscode.window.showErrorMessage(`Ungate: ${this.formatError(error)}`);
			});

			return;
		}
		if (message.type === 'clear-logs') this.dashboard.clearLogs(message.source);
	}

	private async sendTunnelConfig(): Promise<void> {
		const tokenRead = (this.tunnelConfigToken ??= this.ngrokToken.read());
		try {
			const token = await tokenRead;
			if (this.tunnelConfigToken !== tokenRead) return;
			const provider = RuntimeStateStore.read().tunnelProvider === 'ngrok' ? 'ngrok' : 'quick';
			this.lastTunnelConfigProvider = provider;
			this.dashboard.sendTunnelConfig(provider, token);
		} catch (error) {
			if (this.tunnelConfigToken === tokenRead) this.tunnelConfigToken = null;
			throw error;
		}
	}

	private async setTunnelProvider(provider: 'quick' | 'ngrok'): Promise<void> {
		try {
			await this.tunnelManager.selectProvider(
				provider,
				async () => {
					const next = provider === 'ngrok' ? 'ngrok' : 'Cloudflare';

					const choice = await vscode.window.showWarningMessage(
						`Replace the running tunnel with ${next}? Only one tunnel runs, and Cursor needs the new URL.`,
						{ modal: true },
						'Replace'
					);

					return choice === 'Replace';
				},
				readTunnelProtocol,
				() => this.sendTunnelConfig()
			);
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Ungate: ${this.formatError(error)}`);
		} finally {
			await this.sendTunnelConfig();
		}
	}

	private async setNgrokAuthToken(token: string): Promise<void> {
		try {
			await this.ngrokToken.save(token);
			this.tunnelConfigToken = null;
		} catch (error: unknown) {
			void vscode.window.showErrorMessage(`Ungate: ${this.formatError(error)}`);
		} finally {
			await this.sendTunnelConfig();
		}
	}

	/** The saved failure is shown as-is. A running API stays blank until its health check. */
	private publishStoredServiceState(): void {
		const state = RuntimeStateStore.read();
		if (state.api.status === 'running') return;
		const starting = state.api.status === 'starting';
		this.publishServiceState({
			status: starting ? 'checking' : state.api.status === 'error' ? 'error' : 'stopped',
			version: null,
			expectedVersion: UNGATE_VERSION,
			canUpdate: false,
			message: starting ? null : state.api.lastError,
			logsConnected: state.api.logHealth?.status !== 'unavailable'
		});
	}

	private async updateServiceState(state: RuntimeState): Promise<void> {
		let service: ServiceState;
		if (state.api.status === 'starting') {
			service = {
				status: 'checking',
				version: null,
				expectedVersion: UNGATE_VERSION,
				canUpdate: false,
				message: null,
				logsConnected: true
			};
		} else if (!state.api.port) {
			service = {
				status: state.api.status === 'error' ? 'error' : 'stopped',
				version: null,
				expectedVersion: UNGATE_VERSION,
				canUpdate: false,
				message: state.api.lastError,
				logsConnected: true
			};
		} else {
			try {
				const health = await readApiHealth(state.api.port);
				// Installation can replace the bundle while this extension host stays alive.
				// Use the same on-disk identity as Usage, not the startup-cached digest.
				service = describeService(health, apiArtifactDigest(this.context));
			} catch {
				service = {
					status: 'error',
					version: null,
					expectedVersion: UNGATE_VERSION,
					canUpdate: false,
					message: state.api.lastError ?? 'The shared API is not responding. Restart it or open Logs.',
					logsConnected: true
				};
			}
		}
		service.logsConnected = state.api.logHealth?.status !== 'unavailable';
		this.publishServiceState(service);
	}

	private publishServiceState(service: ServiceState): void {
		const installedDigest = apiArtifactDigest(this.context);
		if (this.activatedArtifactDigest && installedDigest && installedDigest !== this.activatedArtifactDigest) {
			service = {
				...service,
				status: 'incompatible',
				canUpdate: false,
				restartRequired: false,
				message:
					'Ungate was updated while this window was running. Reload this window to load the installed extension before restarting the shared API.'
			};
		}
		if (sameServiceState(this.serviceState, service)) {
			this.serviceStatePublished = true;

			return;
		}
		this.serviceState = service;
		this.serviceStatePublished = true;
		this.dashboard.sendServiceState(service);
		this.updateStatusBar();
	}

	private startHeartbeat(): void {
		void RuntimeStateStore.touchClient(this.windowId).catch(() => {});
		this.heartbeatTimer = setInterval(() => {
			void RuntimeStateStore.touchClient(this.windowId).catch(() => {});
		}, config.extensionController.heartbeatIntervalMs);
	}

	private startRuntimeSync(): void {
		this.syncTimer = setInterval(() => {
			void this.syncFromRuntimeState().catch(() => {});
		}, config.extensionController.runtimeSyncIntervalMs);
	}

	private startRuntimeStateWatch(): void {
		const stateFileName = path.basename(config.paths.stateFilePath);

		this.runtimeStateWatcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(vscode.Uri.file(config.baseDir), stateFileName)
		);

		const scheduleSync = (): void => {
			if (this.runtimeStateSyncDebounce) {
				clearTimeout(this.runtimeStateSyncDebounce);
			}

			this.runtimeStateSyncDebounce = setTimeout(() => {
				this.runtimeStateSyncDebounce = null;
				void this.syncFromRuntimeState().catch(() => {});
			}, config.extensionController.runtimeStateDebounceMs);
		};

		this.runtimeStateWatcher.onDidChange(scheduleSync);
		this.runtimeStateWatcher.onDidCreate(scheduleSync);
	}

	private async bootstrapRuntime(): Promise<void> {
		await RuntimeStateStore.touchClient(this.windowId);
		await RuntimeStateStore.prepareApiForBootstrap();
		await this.syncFromRuntimeState();
	}

	private async syncFromRuntimeState(): Promise<void> {
		if (this.syncing || !this.extensionHostActive) return;
		this.syncing = true;
		try {
			let runtimeState = RuntimeStateStore.read();
			const liveClientIds = RuntimeStateStore.getLiveClientIds(runtimeState);

			if (!liveClientIds.includes(this.windowId)) {
				runtimeState = await RuntimeStateStore.touchClient(this.windowId);
			}

			await this.tunnelManager.reconcile();
			runtimeState = RuntimeStateStore.read();
			runtimeState = await RuntimeStateStore.reconcileOrphanedTunnel(runtimeState);

			this.applyRuntimeState(runtimeState);
			this.apiServer.syncLeaderHealthMonitor(this.isLeaderWindow(runtimeState));
			this.tunnelManager.syncMonitor(this.isLeaderWindow(runtimeState));
			this.startApiAsLeaderIfNeeded(runtimeState);
			await this.updateServiceState(runtimeState);
		} finally {
			this.syncing = false;
		}
	}

	private applyRuntimeState(runtimeState: RuntimeState): void {
		const becameRunning = runtimeState.api.status === 'running' && this.lastApiStatus !== 'running';
		const resolvedPort =
			runtimeState.api.startSuppressed && runtimeState.api.status === 'stopped'
				? null
				: (runtimeState.api.port ?? this.apiServer.getPort() ?? this.currentPort);

		this.currentPort = resolvedPort;
		this.lastApiStatus = runtimeState.api.status;
		this.lastApiError = runtimeState.api.lastError;
		this.currentTunnelState = {
			provider: this.tunnelManager.getState().provider,
			status: runtimeState.tunnel.status,
			url: runtimeState.tunnel.url,
			error: runtimeState.tunnel.lastError,
			publicStatus: runtimeState.tunnel.publicStatus ?? 'unchecked',
			publicCheckedAt: runtimeState.tunnel.publicCheckedAt ?? null,
			publicError: runtimeState.tunnel.publicError ?? null,
			startedAt: runtimeState.tunnel.startedAt ?? null
		};
		this.dashboard.setPort(this.currentPort);
		this.dashboard.sendTunnelState(this.currentTunnelState);
		if (this.lastTunnelConfigProvider !== runtimeState.tunnelProvider) {
			void this.sendTunnelConfig().catch(() => {});
		}
		this.updateStatusBar();
		if (becameRunning) void this.refreshSubscriptionLimits();
		else if (runtimeState.api.status !== 'running') this.hideSubscriptionLimits();
	}

	private isLeaderWindow(runtimeState?: RuntimeState): boolean {
		const state = runtimeState ?? RuntimeStateStore.read();
		const leaderWindowId = RuntimeStateStore.getLeaderWindowId(state);

		return leaderWindowId === this.windowId;
	}

	private startApiAsLeaderIfNeeded(runtimeState: RuntimeState): void {
		if (this.actionInProgress || !this.isLeaderWindow(runtimeState)) {
			return;
		}

		if ((this.apiServer.getPort() && runtimeState.api.status === 'running') || this.apiServer.isStartupInProgress()) {
			return;
		}

		if (RuntimeStateStore.isApiStartSuppressed(runtimeState)) {
			return;
		}

		void this.apiServer.start().catch((err: unknown) => {
			const message = this.formatError(err);
			this.log(`[process] leader start failed: ${message}`);
			this.dashboard.pushLog('api', { timestamp: Date.now(), level: 'error', message });
			this.lastApiError = message;
			this.applyApiServerStatus('error');
		});
	}
}
