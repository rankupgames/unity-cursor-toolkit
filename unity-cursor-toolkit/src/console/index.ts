/**
 * Console Module -- standalone module for Unity console streaming,
 * search, clickable traces, copy, send-to-chat, and MCP tools.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import type { IModule, ModuleContext, IStatusBarContributor, QuickAccessAction } from '../core/interfaces';
import { ConsoleBridge } from './consoleBridge';
import { ConsolePanelProvider } from './consolePanel';
import { ConsoleMcpTools } from './consoleMcpTools';
import { getLinkedProjectPath } from '../project/projectHandler';
import { ConnectionState } from '../core/types';

const MAX_OUTPUT_ENTRIES = 1_000;

export class ConsoleModule implements IModule {

	public readonly id = 'console';

	private bridge: ConsoleBridge | undefined;
	private provider: ConsolePanelProvider | undefined;
	private outputChannel: vscode.OutputChannel | undefined;
	private outputEntryCount = 0;
	private disposables: vscode.Disposable[] = [];
	private moduleContext: ModuleContext | undefined;

	public async activate(ctx: ModuleContext): Promise<void> {
		this.moduleContext = ctx;
		this.bridge = new ConsoleBridge(ctx.connectionManager);
		this.provider = new ConsolePanelProvider(this.bridge, () => this.captureUnityProfilerSnapshot(), getLinkedProjectPath);
		this.outputChannel = vscode.window.createOutputChannel('Unity Console');

		this.disposables.push(
			this.bridge,
			this.provider,
			this.outputChannel,
			vscode.window.registerWebviewViewProvider(ConsolePanelProvider.viewId, this.provider),
			this.bridge.onEntry((entry) => {
				if (this.outputEntryCount >= MAX_OUTPUT_ENTRIES) {
					this.outputChannel?.clear();
					this.outputEntryCount = 0;
				}
				const prefix = `[${entry.type.toUpperCase()}]`;
				this.outputChannel?.appendLine(`${prefix} [${entry.timestamp}] ${entry.message}`);
				if (entry.stackTrace) {
					this.outputChannel?.appendLine(entry.stackTrace);
				}
				this.outputEntryCount++;
			}),
			this.bridge.onClear(() => {
				this.outputChannel?.clear();
				this.outputEntryCount = 0;
			})
		);

		ctx.registerCommand('unity-cursor-toolkit.console.clear', () => {
			this.provider?.clear();
			this.outputChannel?.clear();
		});

		ctx.registerCommand('unity-cursor-toolkit.console.sendToChat', () => {
			if (this.bridge == null) {
				return;
			}
			const entries = this.bridge.getEntries();
			const lines = entries.map((e) => {
				const prefix = `[${e.type.toUpperCase()}]`;
				let line = `${prefix} [${e.timestamp}] ${e.message}`;
				if (e.stackTrace) {
					line += '\n' + e.stackTrace;
				}
				return line;
			});
			const content = 'Unity Console Output:\n---\n' + lines.join('\n\n');
			this.bridge.sendToChat(content, entries.length);
		});

		ctx.registerCommand('unity-cursor-toolkit.console.copy', () => {
			this.provider?.copyToClipboard();
		});

		ctx.registerCommand('unity-cursor-toolkit.console.snapshot', () => {
			this.provider?.snapshot();
		});

		ctx.registerCommand('unity-cursor-toolkit.console.export', () => {
			this.provider?.exportLogs();
		});

		ctx.registerToolProvider(new ConsoleMcpTools(this.bridge!));
		ctx.registerStatusBarContributor(new ConsoleStatusBarContributor());
	}

	public async deactivate(): Promise<void> {
		for (const d of this.disposables) {
			d.dispose();
		}
		this.disposables.length = 0;
		this.outputEntryCount = 0;
	}

	private async captureUnityProfilerSnapshot(): Promise<string | null> {
		if (this.moduleContext == null || this.moduleContext.connectionManager.info.state !== ConnectionState.Connected) {
			return null;
		}

		const result = await this.moduleContext.commandSender.request('mcpToolCall', {
			toolName: 'profiler_snapshot',
			args: {
				action: 'current',
				format: 'markdown',
				includeConsole: true,
				includeRaw: false
			}
		});

		const payload = result?.result;
		if (typeof payload === 'object' && payload != null) {
			const content = (payload as { content?: unknown }).content;
			return typeof content === 'string' ? content : null;
		}

		return null;
	}
}

class ConsoleStatusBarContributor implements IStatusBarContributor {

	public readonly group = 'Console';

	public getActions(): QuickAccessAction[] {
		return [
			{ label: '$(copy) Console Snapshot', command: 'unity-cursor-toolkit.console.snapshot' },
			{ label: '$(comment-discussion) Send to AI Chat', command: 'unity-cursor-toolkit.console.sendToChat' },
			{ label: '$(clear-all) Clear Console', command: 'unity-cursor-toolkit.console.clear' },
			{ label: '$(save) Export Logs', command: 'unity-cursor-toolkit.console.export' }
		];
	}
}
