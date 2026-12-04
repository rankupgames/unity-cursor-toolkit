import * as vscode from 'vscode';
import type { ModuleContext } from '../core/interfaces';
import { UnityTestMcpTools } from './unityTestTools';

/** Command-palette surface over the same tools exposed to MCP clients. */
export class UnityTestCommands implements vscode.Disposable {
	private readonly output = vscode.window.createOutputChannel('Unity Tests');
	private readonly pending = new Map<AbortController, Promise<void>>();
	private stopped = false;
	constructor(ctx: ModuleContext, private readonly tools: UnityTestMcpTools, private readonly getLinkedProjectPath: () => string | undefined) {
		ctx.registerCommand('unity-cursor-toolkit.tests.list', args => this.start('list_tests', args));
		ctx.registerCommand('unity-cursor-toolkit.tests.run', args => this.start('run_tests', args));
	}
	public async stop(): Promise<void> {
		this.stopped = true;
		for (const controller of this.pending.keys()) { controller.abort(); }
		await Promise.allSettled(this.pending.values());
	}
	public dispose(): void { this.output.dispose(); }
	private async start(name: 'list_tests' | 'run_tests', supplied: unknown): Promise<void> {
		if (this.stopped) return;
		const controller = new AbortController();
		const selection = new vscode.CancellationTokenSource();
		controller.signal.addEventListener('abort', () => selection.cancel(), { once: true });
		const operation = this.select(supplied, selection.token).then(args => args && !controller.signal.aborted ? this.execute(name, args, controller) : undefined);
		this.pending.set(controller, operation);
		try { await operation; } finally { this.pending.delete(controller); selection.dispose(); }
	}
	private async select(supplied: unknown, token: vscode.CancellationToken): Promise<Record<string, unknown> | undefined> {
		const args = supplied && typeof supplied === 'object' && !Array.isArray(supplied) ? { ...supplied as Record<string, unknown> } : {};
		const usesLinkedProject = args.projectPath == null;
		const linkedProjectPath = usesLinkedProject ? this.getLinkedProjectPath() : undefined;
		if (!args.mode) {
			args.mode = await vscode.window.showQuickPick(['EditMode', 'PlayMode'], { placeHolder: 'Select test mode' }, token);
			if (!args.mode) { return undefined; }
		}
		if (!args.backend) {
			args.backend = await vscode.window.showQuickPick(['auto', 'bridge', 'cli'], { placeHolder: 'Select test backend (CLI requires a closed local project)' }, token);
			if (!args.backend) { return undefined; }
		}
		if (args.filter === undefined) {
			const filter = await vscode.window.showQuickPick(['All tests', 'assembly', 'namespace', 'class', 'test', 'category'], { placeHolder: 'Select an exact test filter' }, token);
			if (!filter) { return undefined; }
			if (filter !== 'All tests') {
				const value = await vscode.window.showInputBox({ prompt: 'Enter the literal ' + filter + ' name', ignoreFocusOut: true }, token);
				if (!value) { return undefined; }
				args.filter = { [filter]: value };
			}
		}
		if (token.isCancellationRequested) { return undefined; }
		if (usesLinkedProject) {
			if (this.getLinkedProjectPath() !== linkedProjectPath) {
				vscode.window.showWarningMessage('Linked Unity project changed. Run the test command again.');
				return undefined;
			}
			if (linkedProjectPath !== undefined) { args.projectPath = linkedProjectPath; }
		}
		return args;
	}
	private async execute(name: 'list_tests' | 'run_tests', args: Record<string, unknown>, controller: AbortController): Promise<void> {
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: name === 'list_tests' ? 'List Unity Tests' : 'Run Unity Tests', cancellable: true }, async (progress, token) => {
			if (token.isCancellationRequested || controller.signal.aborted) { return; }
			const subscription = token.onCancellationRequested(() => controller.abort());
			this.output.show(true);
			try {
				const result = await this.tools.execute(name, args, { signal: controller.signal, reportProgress: (done, total, message) => progress.report({ message: total > 0 ? message + ' (' + done + '/' + total + ')' : message }) });
				this.output.appendLine(result.backend + ' | Unity ' + (result.editorVersion || 'unresolved') + ' | ' + result.mode + ' | ' + result.status + ' | ' + result.runId);
				for (const test of result.tests) {
					this.output.appendLine(test.status + ': ' + test.fullName + ' (' + test.durationMs + ' ms)');
					if (test.message) { this.output.appendLine(test.message); }
					if (test.stackTrace) { this.output.appendLine(test.stackTrace); }
				}
				this.output.appendLine(JSON.stringify(result.summary));
				if (result.error) { this.output.appendLine(result.error.code + ': ' + result.error.message + ' ' + result.error.recovery); }
			} finally { subscription.dispose(); }
		});
	}
}
