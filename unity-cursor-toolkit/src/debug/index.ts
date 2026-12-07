/**
 * Debug Module -- Unity debugger registration, launch.json, and attach command.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ICommandSender, IModule, ModuleContext, IStatusBarContributor, QuickAccessAction } from '../core/interfaces';
import { UnityDebugAdapterDescriptorFactory } from './debugAdapter';
import { CORECLR_DEBUG_TYPE, CoreClrDebugAdapterDescriptorFactory, resolveCoreClrAttachTarget, resolveCoreClrDebugConfiguration, resolveCoreClrPlayerDebugConfiguration } from './coreclrDebugAdapter';
import { acquireCoreClrDebugger } from './coreclrDebuggerAcquisition';
import { sameProjectPath } from './coreclrDebugSession';
import { assertCoreClrPlayerHost } from './coreclrPlayerTarget';
import { generateLaunchJson, UNITY_CORECLR_EDITOR_ATTACH_NAME, UNITY_EDITOR_ATTACH_NAME } from './launchJsonGenerator';
import { getLinkedProjectPath } from '../project/index';
import { getDebuggerType, RuntimeCapabilityError } from '../core/runtimeCapabilities';
import type { RuntimeCapabilities } from '../core/runtimeCapabilities';

const DEBUG_TYPE = 'unityCursorToolkit.debug';
const SET_OPTIMIZATION = 'unity-cursor-toolkit.debug.setCodeOptimization';
const SET_OPTIMIZATION_TITLE = 'Unity Toolkit: Set Code Optimization Mode';
type OptimizationMode = 'Debug' | 'Release';

async function requestOptimization(sender: ICommandSender, target?: OptimizationMode): Promise<OptimizationMode | 'None'> {
	const args = target == null ? { action: 'getCodeOptimization' } : { action: 'setCodeOptimization', mode: target };
	const response = await sender.request('mcpToolCall', { toolName: 'editor_lifecycle', args });
	const result = response?.result as Record<string, unknown> | undefined;
	const mode = result?.mode;
	if (result?.success !== true || typeof result.editorVersion !== 'string' || (mode !== 'Debug' && mode !== 'Release' && mode !== 'None')) {
		throw new Error(typeof result?.error === 'string' ? result.error : 'Unity did not report Code Optimization. Check the Editor connection and package version.');
	}
	if (target != null && target !== mode) throw new Error('Unity did not confirm the requested Code Optimization mode.');
	return mode;
}

export class DebugModule implements IModule {

	public readonly id = 'debug';

	private disposables: vscode.Disposable[] = [];

	public async activate(ctx: ModuleContext): Promise<void> {
		const status = new DebugStatusContributor();
		let connectionGeneration = 0;
		const isCurrentEditor = (projectPath: string, generation: number) => generation === connectionGeneration
			&& ctx.connectionManager.getVerifiedProjectPath() === projectPath && getLinkedProjectPath() === projectPath;
		const requireLinkedEditor = () => {
			const projectPath = getLinkedProjectPath();
			if (!projectPath || ctx.connectionManager.getVerifiedProjectPath() !== projectPath) {
				throw new Error('Use Start/Attach to connect to the linked Unity Editor first.');
			}
			return projectPath;
		};
		const requireMonoEditor = () => {
			const projectPath = requireLinkedEditor();
			getDebuggerType(ctx.connectionManager.getRuntimeCapabilities());
			return projectPath;
		};
		const readOptimization = async () => {
			const projectPath = requireLinkedEditor();
			const generation = connectionGeneration;
			const mode = await requestOptimization(ctx.commandSender);
			if (generation !== connectionGeneration || projectPath !== requireLinkedEditor()) throw new Error('The Unity connection changed. Try again.');
			status.mode = mode;
			return mode;
		};
		const checkEditorOptimization = async (projectPath: string): Promise<boolean> => {
			const generation = connectionGeneration;
			const mode = await readOptimization().catch(() => undefined);
			if (!isCurrentEditor(projectPath, generation)) {
				void vscode.window.showErrorMessage('The Unity connection changed. Try again.');
				return false;
			}
			if (mode != null && mode !== 'Debug') {
				void vscode.window.showWarningMessage(`Unity Code Optimization is ${mode}. Use "${SET_OPTIMIZATION_TITLE}" to select Debug before attaching.`);
			}
			return true;
		};
		const prepareLaunchConfig = async (projectPath: string): Promise<'ready' | 'unsaved' | 'skipped'> => {
			const generation = connectionGeneration;
			const isCurrent = () => isCurrentEditor(projectPath, generation);
			const launchPath = path.join(projectPath, '.vscode', 'launch.json');
			const hasUnsavedEdits = () => vscode.workspace.textDocuments.some(document => document.isDirty
				&& (document.uri.scheme === 'file' || document.uri.scheme === 'untitled')
				&& path.relative(launchPath, document.uri.fsPath) === '');
			try {
				let runtime: RuntimeCapabilities | undefined;
				try {
					runtime = ctx.connectionManager.getRuntimeCapabilities();
				} catch (error) {
					if (!(error instanceof RuntimeCapabilityError)) throw error;
				}
				await generateLaunchJson(projectPath, () => isCurrent() && !hasUnsavedEdits(), runtime);
				if (!isCurrent()) return 'skipped';
				return hasUnsavedEdits() ? 'unsaved' : 'ready';
			} catch (error: unknown) {
				void vscode.window.showErrorMessage(`Unity debug configuration failed for ${projectPath}: ${error instanceof Error ? error.message : String(error)}. Check .vscode/launch.json and retry.`);
				return 'skipped';
			}
		};
		const factory = new UnityDebugAdapterDescriptorFactory(() => ctx.connectionManager.getRuntimeCapabilities());
		this.disposables.push(
			vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, factory)
		);

		const configProvider: vscode.DebugConfigurationProvider = {
			async resolveDebugConfiguration(
				_folder: vscode.WorkspaceFolder | undefined,
				config: vscode.DebugConfiguration,
				_token?: vscode.CancellationToken
			): Promise<vscode.DebugConfiguration | undefined> {
				if (config.type === DEBUG_TYPE && config.request === 'attach') {
					let projectPath: string | undefined;
					try {
						if (config.name === UNITY_EDITOR_ATTACH_NAME) projectPath = requireMonoEditor();
						else getDebuggerType(ctx.connectionManager.getRuntimeCapabilities());
					} catch (error) {
						vscode.window.showErrorMessage(String(error));
						return undefined;
					}
					if (projectPath && !await checkEditorOptimization(projectPath)) return undefined;
					config.debugPort = config.debugPort ?? 56000;
				}
				return config;
			}
		};
		this.disposables.push(
			vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, configProvider)
		);
		const coreClrFactory = new CoreClrDebugAdapterDescriptorFactory(ctx.connectionManager, async () => {
			const settings = vscode.workspace.getConfiguration('unityCursorToolkit.debug.coreclr');
			const debuggerInfo = await acquireCoreClrDebugger({
				storageRoot: ctx.extensionContext.globalStorageUri.fsPath,
				debuggerPath: settings.get<string>('debuggerPath'),
				autoDownload: settings.get('autoDownload', true)
			});
			return debuggerInfo.executablePath;
		});
		this.disposables.push(
			vscode.debug.registerDebugAdapterDescriptorFactory(CORECLR_DEBUG_TYPE, coreClrFactory),
			vscode.debug.registerDebugConfigurationProvider(CORECLR_DEBUG_TYPE, {
				async resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
					try {
						if (config.target === 'player') {
							assertCoreClrPlayerHost();
							if (config.playerPath != null) return await resolveCoreClrPlayerDebugConfiguration(config);
							const [player] = await vscode.window.showOpenDialog({
								title: 'Select a CoreCLR Development Player',
								filters: { 'Windows executable': ['exe'] },
								canSelectMany: false
							}) ?? [];
							return player ? await resolveCoreClrPlayerDebugConfiguration({ ...config, playerPath: player.fsPath }) : undefined;
						}
						const projectPath = requireLinkedEditor();
						// A profile from a Unity project folder targets that project, not whichever one is linked.
						const folderProject = config.projectPath == null && folder
							&& fs.existsSync(path.join(folder.uri.fsPath, 'ProjectSettings', 'ProjectVersion.txt'))
							? folder.uri.fsPath : undefined;
						const resolved = resolveCoreClrDebugConfiguration(folderProject ? { ...config, projectPath: folderProject } : config, ctx.connectionManager);
						return await checkEditorOptimization(projectPath) ? resolved : undefined;
					} catch (error) {
						void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
						return undefined;
					}
				}
			})
		);

		ctx.registerCommand('unity-cursor-toolkit.debug.attach', async () => {
			let projectPath: string;
			let attachName = UNITY_EDITOR_ATTACH_NAME;
			try {
				projectPath = requireLinkedEditor();
				const runtime = ctx.connectionManager.getRuntimeCapabilities();
				if (runtime.isCoreCLR) {
					resolveCoreClrAttachTarget(ctx.connectionManager);
					attachName = UNITY_CORECLR_EDITOR_ATTACH_NAME;
				} else {
					getDebuggerType(runtime);
				}
			} catch (error) {
				vscode.window.showErrorMessage(String(error));
				return;
			}
			const preparation = await prepareLaunchConfig(projectPath);
			if (preparation === 'unsaved') {
				void vscode.window.showWarningMessage('Save or revert changes to .vscode/launch.json, then retry Attach Debugger.');
			}
			if (preparation !== 'ready') return;
			const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(projectPath));
			// VS Code finds a named configuration only in a workspace folder's launch.json.
			// A nested linked project without a saved folder profile needs the configuration object.
			const folderProfiles = vscode.workspace.getConfiguration('launch', folder?.uri)
				.inspect<readonly { name?: unknown }[]>('configurations')?.workspaceFolderValue ?? [];
			const coreClrByObject = attachName === UNITY_CORECLR_EDITOR_ATTACH_NAME
				&& (folder == null || !sameProjectPath(folder.uri.fsPath, projectPath))
				&& !folderProfiles.some(profile => profile?.name === attachName);
			await vscode.debug.startDebugging(folder, coreClrByObject
				? { name: attachName, type: CORECLR_DEBUG_TYPE, request: 'attach', projectPath }
				: attachName);
		});

		ctx.registerCommand(SET_OPTIMIZATION, async () => {
			const generation = connectionGeneration;
			try {
				const projectPath = requireLinkedEditor();
				const mode = await readOptimization();
				const target = await vscode.window.showQuickPick(['Debug', 'Release'], {
					placeHolder: `Current mode: ${mode}. Changing it recompiles and reloads scripts.`
				});
				if ((target !== 'Debug' && target !== 'Release') || target === mode) return;
				if (generation !== connectionGeneration || projectPath !== requireLinkedEditor()) throw new Error('The Unity connection changed. Try again.');
				const applied = await requestOptimization(ctx.commandSender, target);
				if (generation === connectionGeneration) status.mode = applied;
				void vscode.window.showInformationMessage(`Unity Code Optimization is ${applied}. Wait for Unity to reload scripts before attaching.`);
			} catch (error) {
				void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
			}
		});

		ctx.registerStatusBarContributor(status);

		this.disposables.push(ctx.connectionManager.onRuntimeCapabilitiesChanged(() => {
			connectionGeneration++;
			status.mode = undefined;
			try {
				const projectPath = requireLinkedEditor();
				void readOptimization().catch(() => {});
				void prepareLaunchConfig(projectPath);
			} catch { return; }
		}));
	}

	public async deactivate(): Promise<void> {
		for (const d of this.disposables) {
			d.dispose();
		}
		this.disposables.length = 0;
	}
}

class DebugStatusContributor implements IStatusBarContributor {

	public readonly group = 'Debug';
	public mode?: OptimizationMode | 'None';

	public getActions(): QuickAccessAction[] {
		return [
			{
				label: '$(debug-alt) Attach Debugger',
				description: 'Attach to Unity Editor or Player',
				command: 'unity-cursor-toolkit.debug.attach'
			},
			{
				label: '$(settings-gear) Code Optimization',
				description: this.mode == null ? undefined : `Last reported: ${this.mode}`,
				command: SET_OPTIMIZATION
			}
		];
	}
}
