/**
 * Console Panel -- live Unity console feed in the sidebar
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import { ConsoleBridge } from './consoleBridge';
import type { ConsoleEntry } from '../core/types';

const STACK_SOURCE_LOCATION = /\(at ((?:Assets|Packages)[\\/][^:\r\n]+):(\d+)\)/g;
const COMPILER_SOURCE_LOCATION = /^((?:Assets|Packages)[\\/][^\r\n]+?)\((\d+),\d+\)(?=\s*:)/gm;
const PROJECT_SOURCE_PATH = /Assets[\\/]|\(at Packages[\\/]/;

export type UnityProfilerSnapshotProvider = () => Promise<string | null>;
export type LinkedProjectPathProvider = () => string | undefined;

interface ConsoleWebviewMessage {
	readonly type?: unknown;
	readonly text?: unknown;
	readonly path?: unknown;
	readonly line?: unknown;
}

export class ConsolePanelProvider implements vscode.WebviewViewProvider {

	public static readonly viewId = 'unityConsole';

	private readonly bridge: ConsoleBridge;
	private readonly unityProfilerSnapshotProvider: UnityProfilerSnapshotProvider | undefined;
	private readonly linkedProjectPathProvider: LinkedProjectPathProvider | undefined;
	private currentView: vscode.WebviewView | undefined;
	private readonly viewSubscriptions: vscode.Disposable[] = [];
	private disposables: vscode.Disposable[] = [];

	constructor(bridge: ConsoleBridge, unityProfilerSnapshotProvider?: UnityProfilerSnapshotProvider, linkedProjectPathProvider?: LinkedProjectPathProvider) {
		this.bridge = bridge;
		this.unityProfilerSnapshotProvider = unityProfilerSnapshotProvider;
		this.linkedProjectPathProvider = linkedProjectPathProvider;

		this.disposables.push(
			bridge.onEntry((entry) => {
				this.postEntry(entry);
			}),
			bridge.onClear(() => {
				this.currentView?.webview.postMessage({ type: 'clear' });
			})
		);
	}

	public resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken
	): void {
		this.releaseView();
		this.currentView = webviewView;
		webviewView.webview.options = { enableScripts: true };
		webviewView.webview.html = this.getHtml(webviewView.webview);

		this.viewSubscriptions.push(
			webviewView.webview.onDidReceiveMessage((message: ConsoleWebviewMessage) => {
				if (this.currentView !== webviewView) {
					return;
				}
				this.handleWebviewMessage(message).catch((error: unknown) => {
					console.warn(`[ConsolePanel] Failed to handle webview message: ${error instanceof Error ? error.message : String(error)}`);
				});
			}),
			webviewView.onDidDispose(() => {
				if (this.currentView === webviewView) {
					this.releaseView();
				}
			})
		);
	}

	/** Stop posting to the current view and drop its subscriptions. */
	private releaseView(): void {
		this.currentView = undefined;
		for (const subscription of this.viewSubscriptions.splice(0)) {
			subscription.dispose();
		}
	}

	public clear(): void {
		this.bridge.clearEntries();
	}

	public async copyToClipboard(): Promise<void> {
		const entries = this.bridge.getEntries();
		const content = this.formatEntries(entries);
		await vscode.env.clipboard.writeText(content);
		vscode.window.showInformationMessage(`${entries.length} console entries copied to clipboard.`);
	}

	public async snapshot(): Promise<void> {
		try {
			const unitySnapshot = await this.unityProfilerSnapshotProvider?.();
			if (unitySnapshot) {
				await vscode.env.clipboard.writeText(unitySnapshot);
				vscode.window.showInformationMessage('Unity console and profiler snapshot copied to clipboard.');
				return;
			}
		} catch (error: unknown) {
			console.warn(`[ConsolePanel] Unity profiler snapshot unavailable: ${error instanceof Error ? error.message : String(error)}`);
		}

		const entries = this.bridge.getEntries();
		const errors = entries.filter((e) => e.type === 'error' || e.type === 'exception' || e.type === 'assert');
		const warnings = entries.filter((e) => e.type === 'warning');
		const recent = entries.slice(-10);

		const lines: string[] = [
			'## Unity Console Snapshot',
			''
		];

		for (const [title, label, section] of [['Errors', 'ERROR', errors], ['Warnings', 'WARN', warnings]] as const) {
			if (section.length === 0) {
				continue;
			}
			lines.push(`### ${title} (${section.length})`);
			for (const entry of section) {
				lines.push(`[${label}] ${entry.message}`);
				for (const traceLine of entry.stackTrace.split('\n').filter((l) => PROJECT_SOURCE_PATH.test(l))) {
					lines.push(`  -> ${traceLine.trim()}`);
				}
			}
			lines.push('');
		}

		if (recent.length > 0) {
			lines.push(`### Recent Logs (last ${recent.length})`);
			for (const r of recent) {
				lines.push(`[${r.type.toUpperCase()}] ${r.message}`);
			}
		}

		const payload = lines.join('\n');
		await vscode.env.clipboard.writeText(payload);
		vscode.window.showInformationMessage('Console snapshot copied to clipboard.');
	}

	public async exportLogs(): Promise<void> {
		const entries = this.bridge.getEntries();
		const uri = await vscode.window.showSaveDialog({
			filters: {
				'Log Files': ['log'],
				'JSON Files': ['json']
			},
			defaultUri: vscode.Uri.file(`unity-console-${Date.now()}.log`)
		});

		if (uri == null) {
			return;
		}

		let content: string;
		if (uri.fsPath.endsWith('.json')) {
			content = JSON.stringify(entries, null, 2);
		} else {
			content = this.formatEntries(entries);
		}

		const fs = await import('fs');
		await fs.promises.writeFile(uri.fsPath, content, 'utf-8');
		vscode.window.showInformationMessage(`Exported ${entries.length} entries to ${uri.fsPath}`);
	}

	public dispose(): void {
		this.releaseView();
		for (const d of this.disposables) {
			d.dispose();
		}
	}

	private async handleWebviewMessage(message: ConsoleWebviewMessage | null | undefined): Promise<void> {
		if (message == null || typeof message.type !== 'string') {
			return;
		}

		switch (message.type) {
			case 'ready':
				this.postAllEntries();
				return;
			case 'clear':
				this.clear();
				return;
			case 'sendToChat': {
				const entries = this.bridge.getEntries();
				const content = this.formatEntries(entries);
				await this.bridge.sendToChat(content, entries.length);
				return;
			}
			case 'copy':
				if (typeof message.text !== 'string') {
					return;
				}
				await vscode.env.clipboard.writeText(message.text);
				vscode.window.showInformationMessage('Console entries copied to clipboard.');
				return;
			case 'openFile':
				if (typeof message.path !== 'string') {
					return;
				}
				await this.openFileAtLine(message.path, this.toLineNumber(message.line));
				return;
		}
	}

	private async openFileAtLine(filePath: string, line: number): Promise<void> {
		for (const fullPath of this.getSourceFileCandidates(filePath)) {
			try {
				const doc = await vscode.workspace.openTextDocument(fullPath);
				const lineNum = Math.max(0, line - 1);
				const range = new vscode.Range(lineNum, 0, lineNum, 0);
				await vscode.window.showTextDocument(doc, { selection: range, preview: true });
				return;
			} catch (error: unknown) {
				console.debug(`[ConsolePanel] File not found in folder, trying next: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		vscode.window.showWarningMessage(`Could not open ${filePath}. Check the source path.`);
	}

	private getSourceFileCandidates(filePath: string): vscode.Uri[] {
		const segments = this.getSafeWorkspaceRelativeSegments(filePath);
		if (segments == null) {
			return [];
		}

		const linkedProjectPath = this.linkedProjectPathProvider?.();
		const roots = linkedProjectPath != null
			? [vscode.Uri.file(linkedProjectPath)]
			: (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri);

		return roots
			.map((root) => {
				const candidate = vscode.Uri.joinPath(root, ...segments);
				return ConsolePanelProvider.isPathInsideRoot(root.fsPath, candidate.fsPath) ? candidate : undefined;
			})
			.filter((candidate): candidate is vscode.Uri => candidate != null);
	}

	private getSafeWorkspaceRelativeSegments(filePath: string): string[] | null {
		const segments = filePath.replace(/\\/g, '/').trim().split('/');
		if ((segments[0] !== 'Assets' && segments[0] !== 'Packages') || segments.some((segment) => segment === '.' || segment === '..')) {
			return null;
		}

		return segments.filter((segment) => segment.length > 0);
	}

	private postEntry(entry: ConsoleEntry): void {
		this.currentView?.webview.postMessage({ type: 'entry', entry, maxEntries: this.bridge.getMaxEntries() });
	}

	private postAllEntries(): void {
		this.currentView?.webview.postMessage({ type: 'bulk', entries: this.bridge.getEntries(), maxEntries: this.bridge.getMaxEntries() });
	}

	private formatEntries(entries: ConsoleEntry[]): string {
		const lines = entries.map((e) => {
			const prefix = `[${e.type.toUpperCase()}]`;
			let line = `${prefix} [${e.timestamp}] ${e.message}`;
			if (e.stackTrace) {
				line += '\n' + e.stackTrace;
			}
			return line;
		});
		return 'Unity Console Output:\n---\n' + lines.join('\n\n');
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = ConsolePanelProvider.createNonce();
		const maxEntries = this.bridge.getMaxEntries();
		const csp = [
			"default-src 'none'",
			`style-src ${webview.cspSource} 'nonce-${nonce}'`,
			`script-src ${webview.cspSource} 'nonce-${nonce}'`
		].join('; ');

		return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta http-equiv="Content-Security-Policy" content="${csp}">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Unity Console</title>
	<style nonce="${nonce}">
		:root { color-scheme: var(--vscode-color-scheme); }
		* { box-sizing: border-box; margin: 0; padding: 0; }
		body { font-family: var(--vscode-editor-font-family); font-size: 12px; display: flex; flex-direction: column; height: 100vh; overflow: hidden; }

		.toolbar {
			display: flex; align-items: center; gap: 6px;
			padding: 6px 10px; border-bottom: 1px solid var(--vscode-panel-border);
			background: var(--vscode-editor-background); flex-shrink: 0;
		}
		.toolbar button, .toolbar select {
			background: var(--vscode-button-secondaryBackground);
			color: var(--vscode-button-secondaryForeground);
			border: 1px solid var(--vscode-button-border, transparent);
			padding: 3px 8px; border-radius: 2px; font-size: 11px; cursor: pointer;
		}
		.toolbar button:hover { background: var(--vscode-button-secondaryHoverBackground); }
		.toolbar input[type="text"] {
			background: var(--vscode-input-background); color: var(--vscode-input-foreground);
			border: 1px solid var(--vscode-input-border, transparent);
			padding: 3px 8px; border-radius: 2px; font-size: 11px; flex: 1; min-width: 80px;
		}
		.toolbar input[type="text"]::placeholder { color: var(--vscode-input-placeholderForeground); }
		.count { margin-left: auto; color: var(--vscode-descriptionForeground); font-size: 11px; white-space: nowrap; }
		.log-entry a { color: var(--vscode-textLink-foreground); }
		.log-entry a:hover { color: var(--vscode-textLink-activeForeground); }
		.highlight { background: var(--vscode-editor-findMatchHighlightBackground, rgba(234,92,0,0.33)); border-radius: 2px; }

		.log-area { flex: 1; overflow-y: auto; padding: 4px 10px; background: var(--vscode-sideBar-background); }

		.log-entry { padding: 3px 0; border-bottom: 1px solid var(--vscode-editorWidget-border); font-family: var(--vscode-editor-font-family); white-space: pre-wrap; word-break: break-all; }
		.log-entry.error { color: var(--vscode-errorForeground); }
		.log-entry.exception { color: var(--vscode-errorForeground); }
		.log-entry.warning { color: var(--vscode-editorWarning-foreground, #cca700); }
		.log-entry.log { color: var(--vscode-foreground); }
		.log-entry.assert { color: var(--vscode-errorForeground); }
		.log-ts { color: var(--vscode-descriptionForeground); margin-right: 6px; }
		.log-stack { opacity: 0.65; font-size: 11px; margin-top: 2px; }
		.empty { display: flex; align-items: center; justify-content: center; height: 100%; color: var(--vscode-descriptionForeground); }
	</style>
</head>
<body>
	<div class="toolbar">
		<select id="filter">
			<option value="all">All</option>
			<option value="error">Errors</option>
			<option value="warning">Warnings</option>
			<option value="log">Logs</option>
		</select>
		<input type="text" id="search" placeholder="Search..." />
		<button id="copy" disabled>Copy Visible</button>
		<button id="clear">Clear</button>
		<button id="chat">Send to Chat</button>
		<span class="count" id="count">0 entries</span>
	</div>
	<div class="log-area" id="log-area">
		<div class="empty" id="empty">Waiting for Unity console output...</div>
	</div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const logArea = document.getElementById('log-area');
		const countEl = document.getElementById('count');
		const copyEl = document.getElementById('copy');
		const filterEl = document.getElementById('filter');
		const searchEl = document.getElementById('search');
		let maxEntries = ${maxEntries};
		let entries = [];
		let autoScroll = true;
		let searchTerm = '';
		let searchTimer = null;
		let visibleCount = 0;

		function escapeHtml(s) {
			var d = document.createElement('div');
			d.textContent = s;
			return d.innerHTML;
		}

		function renderSourceLinks(text, pattern, term = '') {
			let html = '';
			let start = 0;
			for (const match of text.matchAll(pattern)) {
				const [location, file, line] = match;
				html += highlightText(text.slice(start, match.index), term);
				const link = document.createElement('a');
				link.href = '#';
				link.dataset.path = file;
				link.dataset.line = line;
				link.innerHTML = highlightText(location, term);
				html += link.outerHTML;
				start = match.index + location.length;
			}
			return html + highlightText(text.slice(start), term);
		}

		function highlightText(text, term) {
			var escaped = escapeHtml(text);
			if (term.length === 0) return escaped;
			var safeTerm = term.replace(/[.*+?^$\\{\\}()|\\[\\]\\\\]/g, '\\\\$&');
			var re = new RegExp('(' + safeTerm + ')', 'gi');
			return escaped.replace(re, '<span class="highlight">$1</span>');
		}

		function renderEntry(e) {
			var div = document.createElement('div');
			div.className = 'log-entry ' + e.type;
			div.dataset.type = e.type;
			div.dataset.search = ((e.message || '') + '\\n' + (e.stackTrace || '')).toLowerCase();

			var msgHtml = renderSourceLinks(e.message, ${COMPILER_SOURCE_LOCATION}, searchTerm);
			var html = '<span class="log-ts">' + escapeHtml(e.timestamp) + '</span>' + msgHtml;
			if (e.stackTrace) {
				html += '<div class="log-stack">' + renderSourceLinks(e.stackTrace, ${STACK_SOURCE_LOCATION}) + '</div>';
			}
			div.innerHTML = html;
			return div;
		}

		function entryIsVisible(el) {
			var f = filterEl.value;
			var typeMatch = f === 'all' || el.dataset.type === f || (f === 'error' && (el.dataset.type === 'exception' || el.dataset.type === 'assert'));
			var searchable = el.dataset.search || '';
			var term = searchTerm.toLowerCase();
			var projectPathTerm = term.replace(/\\\\/g, '/');
			var searchMatch = searchable.includes(term)
				|| (/^(assets|packages)\\//.test(projectPathTerm) && searchable.replace(/\\\\/g, '/').includes(projectPathTerm));
			return typeMatch && searchMatch;
		}

		function applyFilterToEntry(el) {
			var show = entryIsVisible(el);
			el.style.display = show ? '' : 'none';
			return show;
		}

		function updateCount() {
			countEl.textContent = visibleCount + '/' + entries.length;
			copyEl.disabled = visibleCount === 0;
		}

		function clearEntries() {
			entries = [];
			visibleCount = 0;
			logArea.innerHTML = '<div class="empty">Cleared</div>';
			updateCount();
		}

		function applyFilter() {
			var all = logArea.querySelectorAll('.log-entry');
			visibleCount = 0;
			all.forEach(function(el) {
				if (applyFilterToEntry(el)) visibleCount++;
			});
			updateCount();
		}

		function rebuildAll() {
			logArea.innerHTML = '';
			if (entries.length === 0) {
				logArea.innerHTML = '<div class="empty">Waiting for Unity console output...</div>';
				visibleCount = 0;
				updateCount();
				return;
			}
			entries.forEach(function(e) { logArea.appendChild(renderEntry(e)); });
			applyFilter();
			if (autoScroll) logArea.scrollTop = logArea.scrollHeight;
		}

		function addEntry(e) {
			entries.push(e);
			var overflow = Math.max(0, entries.length - maxEntries);
			if (overflow > 0) entries.splice(0, overflow);

			for (var i = 0; i < overflow; i++) {
				var oldest = logArea.querySelector('.log-entry');
				if (!oldest) break;
				if (oldest.style.display !== 'none') visibleCount--;
				oldest.remove();
			}

			var el = document.querySelector('.empty');
			if (el) el.remove();
			var rendered = renderEntry(e);
			logArea.appendChild(rendered);
			if (applyFilterToEntry(rendered)) visibleCount++;
			updateCount();
			if (autoScroll) logArea.scrollTop = logArea.scrollHeight;
		}

		logArea.addEventListener('scroll', function() {
			autoScroll = logArea.scrollTop + logArea.clientHeight >= logArea.scrollHeight - 20;
		});

		logArea.addEventListener('click', function(evt) {
			var target = evt.target.closest('a[data-path]');
			if (target) {
				evt.preventDefault();
				vscode.postMessage({ type: 'openFile', path: target.dataset.path, line: parseInt(target.dataset.line, 10) || 1 });
			}
		});

		filterEl.addEventListener('change', applyFilter);

		searchEl.addEventListener('input', function() {
			if (searchTimer) clearTimeout(searchTimer);
			searchTimer = setTimeout(function() {
				searchTerm = searchEl.value.trim();
				rebuildAll();
			}, 200);
		});

		copyEl.addEventListener('click', function() {
			if (visibleCount === 0) return;
			var rendered = logArea.querySelectorAll('.log-entry');
			var text = entries.filter(function(_, index) {
				return rendered[index].style.display !== 'none';
			}).map(function(e) {
				var line = '[' + e.type.toUpperCase() + '] [' + e.timestamp + '] ' + e.message;
				if (e.stackTrace) line += '\\n' + e.stackTrace;
				return line;
			}).join('\\n\\n');
			vscode.postMessage({ type: 'copy', text: text });
		});

		document.getElementById('clear').addEventListener('click', function() {
			clearEntries();
			vscode.postMessage({ type: 'clear' });
		});

		document.getElementById('chat').addEventListener('click', function() {
			vscode.postMessage({ type: 'sendToChat' });
		});

		window.addEventListener('message', function(event) {
			var msg = event.data || {};
			if (Number.isFinite(msg.maxEntries)) {
				maxEntries = Math.min(1000, Math.max(1, Math.floor(msg.maxEntries)));
			}
			if (msg.type === 'entry') {
				addEntry(msg.entry);
			} else if (msg.type === 'bulk') {
				entries = (msg.entries || []).slice(-maxEntries);
				rebuildAll();
			} else if (msg.type === 'clear') {
				clearEntries();
			}
		});

		vscode.postMessage({ type: 'ready' });
	</script>
</body>
</html>`;
	}

	private toLineNumber(value: unknown): number {
		const line = typeof value === 'number' ? value : Number(value);
		return Number.isFinite(line) ? line : 1;
	}

	private static isPathInsideRoot(rootPath: string, targetPath: string): boolean {
		const relativePath = path.relative(path.resolve(rootPath), path.resolve(targetPath));
		return relativePath.length === 0
			|| (relativePath !== '..' && relativePath.startsWith(`..${path.sep}`) === false && path.isAbsolute(relativePath) === false);
	}

	private static createNonce(): string {
		return crypto.randomBytes(16).toString('hex');
	}
}
