/**
 * Unity Cursor Toolkit -- Extension entry point (thin composition root).
 * Wires core services + loads all feature modules via ModuleLoader.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

import { ConnectionManager } from './core/connection';
import { CommandSender } from './core/commandSender';
import { ModuleLoader } from './core/moduleLoader';
import { StatusBarController } from './core/statusBarController';
import { ConnectionState } from './core/types';
import { hideUnityEditor, launchOrReuseUnityEditor, matchesUnityProjectInfo, readUnityEditorLaunchFailure, readUnityProjectVersion, requireUnityProjectVersion, UnityEditorLaunchError, UnityEditorLaunchResult } from './core/unityEditorLauncher';
import { shouldStopEditorAfterPanelClose, stopOwnedUnityEditor, UnityEditorStopError } from './core/ownedUnityEditor';
import {
	ModuleContext,
	IMessageHandler,
	IToolProvider,
	IStatusBarContributor
} from './core/interfaces';

import { ConsoleModule } from './console/index';
import { HotReloadModule } from './hot-reload/index';
import { McpModule } from './mcp/index';
import { MigrationModule } from './migration/module';
import { createCombinedMcpConfigText, getMcpServerPath } from './mcp/clientConfig';
import { parsePorts } from './mcp/standaloneConnection';
import { DebugModule } from './debug/index';
import { ProjectModule, hasLinkedUnityProject, getLinkedProjectPath, isScriptInstalledInLinkedProject, handleUnityProjectSetup } from './project/index';
import { RemoteShellModule } from './remote-shell/index';
import { ViewportPrototypeModule } from './viewport/index';
import { UnityCliModule } from './unity-cli/index';

let connection: ConnectionManager;
let commandSender: CommandSender;
let moduleLoader: ModuleLoader;
let viewportModule: ViewportPrototypeModule;
let statusBar: StatusBarController;
let pendingEditorLaunch: Promise<UnityEditorLaunchResult> | undefined;
let ownedEditor: { launch: UnityEditorLaunchResult; version: string; startupDeadline?: number; port?: number } | undefined;
let ownedEditorStop: Promise<boolean> | undefined;
let pendingConnectionAttempt: Promise<void> | undefined;
let pendingConnectionGeneration: number | undefined;
let pendingProjectConnectionAttempt: {
	readonly generation: number;
	readonly projectPath: string;
	readonly promise: Promise<number | null>;
} | undefined;
let connectionRequested = false;
let connectionRequestGeneration = 0;
let viewportRequestedConnection = false;

const EDITOR_BRIDGE_BOOT_TIMEOUT_MS = 90_000;
const EDITOR_BRIDGE_RETRY_MS = 2_000;

export function activate(context: vscode.ExtensionContext): void {
	connection = new ConnectionManager();
	connection.setNeededCallback(() => connectionRequested);

	commandSender = new CommandSender(connection);
	connection.setReconnectCallback(async () => {
		if (connectionRequested === false) {
			return undefined;
		}
		const generation = connectionRequestGeneration;
		const projectPath = getLinkedProjectPath();
		if (projectPath == null) {
			abandonConnectionRequest(generation);
			return undefined;
		}
		const port = await connectToLinkedUnityProject(projectPath, generation);
		return isConnectionRequestCurrent(generation) ? port : undefined;
	});
	statusBar = new StatusBarController(context, () => connection.getRuntimeCapabilities());
	context.subscriptions.push(connection.onRuntimeCapabilitiesChanged(() => {
		statusBar.update(connection.info.state, connection.info.port);
	}));
	moduleLoader = new ModuleLoader();

	const messageHandlers: IMessageHandler[] = [];
	const toolProviders: IToolProvider[] = [];

	const moduleContext: ModuleContext = {
		commandSender,
		extensionContext: context,
		connectionManager: connection,
		registerMessageHandler(handler: IMessageHandler): void {
			messageHandlers.push(handler);
		},
		registerToolProvider(provider: IToolProvider): void {
			toolProviders.push(provider);
		},
		registerStatusBarContributor(contributor: IStatusBarContributor): void {
			statusBar.addContributor(contributor);
		},
		registerCommand(id: string, callback: (...args: unknown[]) => unknown): void {
			context.subscriptions.push(vscode.commands.registerCommand(id, callback));
		}
	};

	moduleLoader.register(new ProjectModule());
	moduleLoader.register(new ConsoleModule());
	moduleLoader.register(new HotReloadModule());
	moduleLoader.register(new McpModule());
	moduleLoader.register(new MigrationModule());
	moduleLoader.register(new DebugModule());
	moduleLoader.register(new RemoteShellModule());
	viewportModule = new ViewportPrototypeModule(async () => {
		const viewportLaunchPending = viewportRequestedConnection && pendingConnectionAttempt != null
			&& connection.info.state !== ConnectionState.Connected;
		if (shouldStopEditorAfterPanelClose(ownedEditor?.launch, getLinkedProjectPath() ?? undefined, viewportLaunchPending)) {
			await disconnectOwnedEditor();
		}
	});
	moduleLoader.register(viewportModule);
	moduleLoader.register(new UnityCliModule(result => statusBar.setUnityCliStatus(result)));

	context.subscriptions.push(connection, moduleLoader);

	registerCoreCommands(context);
	registerMcpConfigCommands(context);
	registerPlayModeCommands(context);
	listenToConnectionState();
	listenToCompilationResults();
	listenToMessageHandlers(messageHandlers);

	moduleLoader.activateAll(moduleContext).then(() => {
		autoDetectUnityProjects();
		vscode.window.showInformationMessage('Unity Cursor Toolkit is now active');
	});
}

export async function deactivate(): Promise<void> {
	cancelConnectionRequests();
	await moduleLoader?.deactivateAll();
	await disconnectOwnedEditor();
	commandSender?.dispose();
	connection?.disconnect();
}

function registerMcpConfigCommands(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand('unity-cursor-toolkit.mcp.showServerPath', () => {
			const serverPath = getMcpServerPath(context.extensionPath);
			vscode.window.showInformationMessage(`Unity MCP server: ${serverPath}`);
		}),

		vscode.commands.registerCommand('unity-cursor-toolkit.mcp.copyClientConfig', async () => {
			const serverPath = getMcpServerPath(context.extensionPath);
			const config = createCombinedMcpConfigText({
				serverPath,
				projectPath: getLinkedProjectPath(),
				readOnly: false
			});

			await vscode.env.clipboard.writeText(config);
			vscode.window.showInformationMessage('Unity MCP client config copied to clipboard.');
		})
	);
}

function registerPlayModeCommands(context: vscode.ExtensionContext): void {
	const playModeActions = ['enter', 'exit', 'pause', 'step'] as const;
	for (const action of playModeActions) {
		context.subscriptions.push(
			vscode.commands.registerCommand(`unity-cursor-toolkit.playMode.${action}`, () => {
				commandSender.send('mcpToolCall', { toolName: 'play_mode', args: { action } });
			})
		);
	}

	context.subscriptions.push(
		vscode.commands.registerCommand('unity-cursor-toolkit.screenshot', async () => {
			const result = await commandSender.request('mcpToolCall', { toolName: 'screenshot', args: {} });
			const screenshotPath = getScreenshotPath(result?.result);
			if (screenshotPath) {
				vscode.window.showInformationMessage(`Screenshot saved: ${screenshotPath}`);
			}
		})
	);
}

function getScreenshotPath(result: unknown): string | undefined {
	if (typeof result === 'string') {
		return result;
	}

	if (typeof result === 'object' && result != null) {
		const pathValue = (result as { path?: unknown }).path;
		return typeof pathValue === 'string' ? pathValue : undefined;
	}

	return undefined;
}

function registerCoreCommands(context: vscode.ExtensionContext): void {
	context.subscriptions.push(
		vscode.commands.registerCommand('unity-cursor-toolkit.startConnection', async (source?: unknown) => {
			await runConnectionAttempt(true, source === 'viewport');
		}),

		vscode.commands.registerCommand('unity-cursor-toolkit.reloadConnection', async () => {
			if (getLinkedProjectPath() == null) {
				vscode.window.showWarningMessage('No Unity project attached. Use "Start/Attach" first.');
				return;
			}
			connection.disconnect();
			await runConnectionAttempt(false);
		}),

		vscode.commands.registerCommand('unity-cursor-toolkit.stopConnection', async () => {
			await disconnectOwnedEditor();
			vscode.window.showInformationMessage('Unity connection stopped.');
		}),

		vscode.commands.registerCommand('unity-cursor-toolkit.stopOwnedEditor', async () => {
			if ((ownedEditor == null || ownedEditor.launch.processError != null) && pendingEditorLaunch == null) {
				vscode.window.showInformationMessage('No Toolkit-owned Unity Editor is running.');
				return;
			}
			await disconnectOwnedEditor();
		})
	);
}

async function runConnectionAttempt(isInitialSetup: boolean, fromViewport = false): Promise<void> {
	if (ownedEditorStop != null) await ownedEditorStop;
	if (!connectionRequested) viewportRequestedConnection = fromViewport;
	const generation = beginConnectionRequest();
	if (pendingConnectionAttempt != null) {
		const activeAttempt = pendingConnectionAttempt;
		const activeGeneration = pendingConnectionGeneration;
		await activeAttempt;
		if (isConnectionRequestCurrent(generation) === false || activeGeneration === generation) {
			return;
		}
	}

	const attempt = attemptConnection(isInitialSetup, generation);
	pendingConnectionAttempt = attempt;
	pendingConnectionGeneration = generation;
	try {
		await attempt;
	} finally {
		if (pendingConnectionAttempt === attempt) {
			pendingConnectionAttempt = undefined;
			pendingConnectionGeneration = undefined;
		}
	}
}

async function attemptConnection(isInitialSetup: boolean, generation: number): Promise<void> {
	let projectPath = getLinkedProjectPath();
	const canSkip = hasLinkedUnityProject() && isScriptInstalledInLinkedProject();

	if (canSkip === false && (isInitialSetup || projectPath == null)) {
		const success = await handleUnityProjectSetup();
		if (isConnectionRequestCurrent(generation) === false) {
			return;
		}
		if (success === false) {
			vscode.window.showErrorMessage('Failed to attach Unity project.');
			abandonConnectionRequest(generation);
			return;
		}
		projectPath = getLinkedProjectPath();
	}

	if (projectPath == null) {
		vscode.window.showErrorMessage('No Unity project path found.');
		abandonConnectionRequest(generation);
		return;
	}
	try {
		requireUnityProjectVersion(projectPath);
	} catch (error: unknown) {
		vscode.window.showErrorMessage(`Failed to prepare Unity Editor: ${formatUnityEditorLaunchError(error)}`);
		abandonConnectionRequest(generation);
		return;
	}

	statusBar.setProjectName(path.basename(projectPath));
	vscode.window.showInformationMessage(`Connecting to Unity project: ${path.basename(projectPath)}...`);

	const port = await connectToLinkedUnityProject(projectPath, generation);
	if (isConnectionRequestCurrent(generation) === false) {
		return;
	}
	if (port) {
		vscode.window.showInformationMessage(`Connected to Unity on port ${port}`);
		return;
	}

	const autoLaunch = vscode.workspace.getConfiguration('unityCursorToolkit').get<boolean>('autoLaunchEditor', true);
	if (autoLaunch === false) {
		vscode.window.showErrorMessage('Failed to connect to Unity. Auto-launch is disabled; start the linked Unity project, then attach again.');
		abandonConnectionRequest(generation);
		return;
	}

	let launchResult: UnityEditorLaunchResult;
	try {
		launchResult = await launchLinkedUnityEditor(projectPath, generation);
	} catch (error: unknown) {
		if (isConnectionRequestCurrent(generation) === false) {
			return;
		}
		vscode.window.showErrorMessage(`Failed to prepare Unity Editor: ${formatUnityEditorLaunchError(error)}`);
		abandonConnectionRequest(generation);
		return;
	}
	if (isConnectionRequestCurrent(generation) === false) {
		return;
	}

	if (launchResult.reused) {
		const reusedPort = connection.info.port;
		if (reusedPort == null) {
			vscode.window.showErrorMessage('Unity Editor reuse completed without a connected toolkit bridge. Refusing to continue.');
			abandonConnectionRequest(generation);
			return;
		}
		vscode.window.showInformationMessage(`Reused responsive Unity Editor for ${path.basename(projectPath)} on port ${reusedPort}`);
		return;
	}
	if (launchResult.ownershipError != null) {
		vscode.window.showWarningMessage(`Unity Editor started, but duplicate-launch protection is degraded: ${formatUnityEditorLaunchError(launchResult.ownershipError)}`);
	}

	vscode.window.showInformationMessage(`Launching hidden Unity Editor for ${path.basename(projectPath)}...`);
	const launchedPort = await waitForUnityBridge(projectPath, EDITOR_BRIDGE_BOOT_TIMEOUT_MS, generation, launchResult);
	if (isConnectionRequestCurrent(generation) === false) {
		return;
	}
	if (launchedPort) {
		const hidden = await hideUnityEditor(launchResult.pid, process.platform, launchResult.launchId);
		if (isConnectionRequestCurrent(generation) === false) {
			return;
		}
		if (hidden === false) {
			vscode.window.showWarningMessage('Connected to Unity, but the toolkit could not hide the Editor window. The Editor remains open and usable.');
		}
		vscode.window.showInformationMessage(hidden
			? `Connected to hidden Unity Editor on port ${launchedPort}.`
			: `Connected to Unity on port ${launchedPort}`);
	} else {
		const launchFailure = readUnityEditorLaunchFailure(launchResult.logPath) ?? launchResult.processError;
		if (launchFailure != null) {
			vscode.window.showErrorMessage(`Unity Editor launch failed: ${formatUnityEditorLaunchError(launchFailure)} Unity log: ${launchResult.logPath}`);
		} else {
			vscode.window.showErrorMessage(`Unity Editor launched, but the toolkit bridge did not answer within ${EDITOR_BRIDGE_BOOT_TIMEOUT_MS / 1000}s. The Editor remains open and visible. Confirm it has an active Unity license and inspect the Unity log: ${launchResult.logPath}`);
		}
		abandonConnectionRequest(generation);
	}
}

async function launchLinkedUnityEditor(projectPath: string, generation: number): Promise<UnityEditorLaunchResult> {
	if (pendingEditorLaunch != null) {
		return pendingEditorLaunch;
	}

	pendingEditorLaunch = Promise.resolve().then(async () => {
		if (ownedEditor != null && ownedEditor.launch.processError == null && ownedEditor.launch.projectPath !== projectPath) {
			throw new UnityEditorLaunchError('project-locked', 'Stop the current Toolkit-owned Editor before launching a different project.');
		}
		const version = requireUnityProjectVersion(projectPath);
		const configuredPath = vscode.workspace.getConfiguration('unityCursorToolkit').get<string>('unityEditorPath', '');
		const launch = await launchOrReuseUnityEditor(projectPath, {
			editorPathOverride: configuredPath,
			hideRetryDelaysMs: [],
			canLaunch: () => isConnectionRequestCurrent(generation),
			isToolkitResponsive: async () => (await waitForUnityBridge(projectPath, EDITOR_BRIDGE_BOOT_TIMEOUT_MS, generation)) != null
		});
		if (launch.sessionOwned && launch.pid != null) {
			ownedEditor = { launch, version, startupDeadline: Date.now() + EDITOR_BRIDGE_BOOT_TIMEOUT_MS };
		}
		return launch;
	});

	try {
		return await pendingEditorLaunch;
	} finally {
		pendingEditorLaunch = undefined;
	}
}

async function connectToLinkedUnityProject(projectPath: string, generation: number): Promise<number | null> {
	if (pendingProjectConnectionAttempt?.generation === generation && pendingProjectConnectionAttempt.projectPath === projectPath) {
		return pendingProjectConnectionAttempt.promise;
	}

	const promise = connectToLinkedUnityProjectOnce(projectPath, generation);
	pendingProjectConnectionAttempt = { generation, projectPath, promise };
	try {
		return await promise;
	} finally {
		if (pendingProjectConnectionAttempt?.promise === promise) {
			pendingProjectConnectionAttempt = undefined;
		}
	}
}

async function connectToLinkedUnityProjectOnce(projectPath: string, generation: number): Promise<number | null> {
	const excludedPorts = new Set<number>();
	const expectedVersion = readUnityProjectVersion(projectPath);
	const session = ownedEditor;
	const expectedPid = session?.launch.projectPath === projectPath && session.launch.processError == null
		? session.launch.pid
		: undefined;

	while (isConnectionRequestCurrent(generation)) {
		const port = await connection.connectExcludingPorts(excludedPorts);
		if (isConnectionRequestCurrent(generation) === false) {
			return null;
		}
		if (port == null) {
			return null;
		}

		const response = await commandSender.request('mcpToolCall', { toolName: 'project_info', args: {} });
		if (isConnectionRequestCurrent(generation) === false) {
			return null;
		}
		// Older packages can attach. Shutdown still requires a PID on the shutdown socket.
		if (matchesUnityProjectInfo(projectPath, expectedVersion, response, expectedPid, { allowMissingPid: true })) {
			const projectInfo = typeof response?.result === 'string' ? JSON.parse(response.result) : response?.result;
			if (session != null && session === ownedEditor && expectedPid != null) {
				session.startupDeadline = undefined;
				if (projectInfo.editorPid === expectedPid) session.port = port;
			}
			connection.acceptProjectInfo(projectInfo, projectPath);
			return port;
		}

		excludedPorts.add(port);
		connection.disconnect();
	}
	return null;
}

async function disconnectOwnedEditor(): Promise<boolean> {
	if (ownedEditorStop != null) return ownedEditorStop;
	cancelConnectionRequests();
	const stopping = Promise.resolve().then(async () => {
		await viewportModule?.stopEditorStreams();
		connection?.disconnect();
		await pendingEditorLaunch?.catch(() => undefined);
		const session = ownedEditor;
		if (session == null) return false;
		try {
			const configuredPorts = parsePorts(undefined);
			const ports = session.port == null ? configuredPorts : [session.port, ...configuredPorts.filter(port => port !== session.port)];
			const stopped = await stopOwnedUnityEditor(session.launch, session.version, {
				ports,
				startupDeadline: session.startupDeadline
			});
			if (ownedEditor === session) ownedEditor = undefined;
			if (stopped) void vscode.window.showInformationMessage('Toolkit-owned Unity Editor saved and exited normally.');
			return stopped;
		} catch (error: unknown) {
			const message = error instanceof UnityEditorStopError ? `${error.code}: ${error.message}` : formatUnityEditorLaunchError(error);
			void vscode.window.showWarningMessage(`Could not stop the Toolkit-owned Editor. ${message}`);
			return false;
		}
	});
	ownedEditorStop = stopping;
	try {
		return await stopping;
	} finally {
		if (ownedEditorStop === stopping) ownedEditorStop = undefined;
	}
}

function formatUnityEditorLaunchError(error: unknown): string {
	if (error instanceof UnityEditorLaunchError) {
		return `${error.code}: ${error.message}`;
	}
	return error instanceof Error ? error.message : String(error);
}

async function waitForUnityBridge(projectPath: string, timeoutMs: number, generation: number, launchResult?: UnityEditorLaunchResult): Promise<number | null> {
	const deadline = Date.now() + timeoutMs;
	while (isConnectionRequestCurrent(generation) && Date.now() < deadline) {
		if (launchResult?.processError != null) {
			connection.disconnect();
			return null;
		}
		const port = await connectToLinkedUnityProject(projectPath, generation);
		if (isConnectionRequestCurrent(generation) === false) {
			return null;
		}
		if (port) {
			if (launchResult?.processError != null) {
				connection.disconnect();
				return null;
			}
			return port;
		}
		if (launchResult?.processError != null) {
			return null;
		}
		await sleep(EDITOR_BRIDGE_RETRY_MS);
	}
	return null;
}

function beginConnectionRequest(): number {
	if (connectionRequested === false) {
		connectionRequested = true;
		connectionRequestGeneration++;
	}
	return connectionRequestGeneration;
}

function cancelConnectionRequests(): void {
	connectionRequested = false;
	viewportRequestedConnection = false;
	connectionRequestGeneration++;
}

function abandonConnectionRequest(generation: number): void {
	if (isConnectionRequestCurrent(generation)) {
		cancelConnectionRequests();
	}
}

function isConnectionRequestCurrent(generation: number): boolean {
	return connectionRequested && connectionRequestGeneration === generation;
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function listenToConnectionState(): void {
	connection.onStateChanged((info) => {
		statusBar.update(info.state, info.port);
	});
}

function listenToCompilationResults(): void {
	connection.onMessage((msg) => {
		if (msg.command === 'compilationStarted') {
			connection.pauseHeartbeat();
			return;
		}

		if (msg.command !== 'compilationResult') {
			return;
		}

		connection.resumeHeartbeat();

		const success = msg.payload.success as boolean;
		const errors = (msg.payload.errors as number) ?? 0;
		const warnings = (msg.payload.warnings as number) ?? 0;

		statusBar.showCompilationResult(success, errors, warnings);

		setTimeout(() => {
			statusBar.update(connection.info.state, connection.info.port);
		}, 5_000);
	});
}

function listenToMessageHandlers(handlers: IMessageHandler[]): void {
	connection.onMessage((msg) => {
		for (const handler of handlers) {
			if (msg.command === handler.commandFilter) {
				handler.handle(msg.payload);
			}
		}
	});
}

function autoDetectUnityProjects(): void {
	if (hasLinkedUnityProject()) {
		const projectPath = getLinkedProjectPath();
		if (projectPath) {
			statusBar.setProjectName(path.basename(projectPath));
		}
		statusBar.update(ConnectionState.Disconnected, null);
		return;
	}

	const workspaceFolders = vscode.workspace.workspaceFolders;
	if (workspaceFolders == null) {
		return;
	}

	for (const folder of workspaceFolders) {
		if (fs.existsSync(path.join(folder.uri.fsPath, 'Assets'))) {
			statusBar.update(ConnectionState.Disconnected, null);
			return;
		}
	}
}
