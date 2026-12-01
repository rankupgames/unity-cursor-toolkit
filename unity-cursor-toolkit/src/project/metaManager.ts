/**
 * Meta Manager -- auto-exclude .meta files from explorer/Cmd+P,
 * on-demand resolve for AI, auto-rename/delete tracking.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

export class MetaManager implements vscode.Disposable {

	private readonly linkedProjectPathProvider: (() => string | undefined) | undefined;
	private fileWatcher: vscode.FileSystemWatcher | undefined;
	private disposables: vscode.Disposable[] = [];

	constructor(linkedProjectPathProvider?: () => string | undefined) {
		this.linkedProjectPathProvider = linkedProjectPathProvider;
		this.fileWatcher = vscode.workspace.createFileSystemWatcher('**/*.{cs,asset,prefab,mat,shader,png,jpg,fbx,anim,controller}');
		this.fileWatcher.onDidDelete((uri) => this.handleAssetDeleted(uri));

		this.disposables.push(this.fileWatcher);
	}

	public static async applyMetaExclusions(projectPath: string): Promise<void> {
		const config = vscode.workspace.getConfiguration('files', vscode.Uri.file(projectPath));
		const existing = config.get<Record<string, boolean>>('exclude') ?? {};

		if (existing['**/*.meta'] !== true) {
			await config.update('exclude', { ...existing, '**/*.meta': true }, vscode.ConfigurationTarget.Workspace);
		}

		const ignoreFile = path.join(projectPath, '.cursorindexingignore');
		try {
			await fs.promises.writeFile(ignoreFile, '*.meta\n', { encoding: 'utf-8', flag: 'wx' });
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw error;
			}
		}
	}

	/**
	 * Preview the selected Explorer asset's metadata, or prompt for a path from the Command Palette.
	 * Typed relative paths resolve inside the linked Unity project when one is linked.
	 */
	public async resolveMetaInteractive(asset?: vscode.Uri): Promise<void> {
		let result: string | null;
		if (asset != null) {
			result = await this.resolveMetaFile(asset);
		} else {
			const linkedProjectPath = this.linkedProjectPathProvider?.();
			const typedPath = await vscode.window.showInputBox({
				prompt: 'Asset path (e.g. Assets/Scripts/Player.cs)',
				placeHolder: 'Assets/Scripts/Player.cs'
			});
			if (typedPath == null) {
				return;
			}
			if (this.linkedProjectPathProvider?.() !== linkedProjectPath) {
				vscode.window.showWarningMessage('Linked Unity project changed. Run Resolve Meta File again.');
				return;
			}
			const requestedAssetPath = typedPath.trim();
			result = linkedProjectPath != null && requestedAssetPath.length > 0 && path.isAbsolute(requestedAssetPath) === false
				? await MetaManager.readMetaFromRoots(requestedAssetPath, [linkedProjectPath])
				: await this.resolveMetaFile(requestedAssetPath);
		}

		if (result) {
			const doc = await vscode.workspace.openTextDocument({ content: result, language: 'yaml' });
			await vscode.window.showTextDocument(doc, { preview: true });
		}
	}

	public async resolveMetaFile(asset: string | vscode.Uri): Promise<string | null> {
		const requestedAssetPath = typeof asset === 'string' ? asset.trim() : asset.fsPath;
		if (requestedAssetPath.length === 0) {
			return null;
		}

		const workspaceFolders = vscode.workspace.workspaceFolders;
		if (workspaceFolders == null) {
			return null;
		}

		return MetaManager.readMetaFromRoots(requestedAssetPath, workspaceFolders.map((folder) => folder.uri.fsPath));
	}

	public dispose(): void {
		for (const d of this.disposables) {
			d.dispose();
		}
	}

	private async handleAssetDeleted(uri: vscode.Uri): Promise<void> {
		const metaPath = uri.fsPath + '.meta';
		if (fs.existsSync(metaPath)) {
			try {
				await fs.promises.unlink(metaPath);
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[MetaManager] Failed to delete meta file: ${message}`);
			}
		}
	}

	/** Read the first `.meta` companion found inside one of the roots; warn when none exists. */
	private static async readMetaFromRoots(requestedAssetPath: string, roots: readonly string[]): Promise<string | null> {
		for (const root of roots) {
			const rootPath = path.resolve(root);
			const metaPath = path.resolve(rootPath, requestedAssetPath + '.meta');
			if (MetaManager.isPathInsideWorkspace(rootPath, metaPath) === false) {
				continue;
			}

			if (fs.existsSync(metaPath)) {
				return fs.promises.readFile(metaPath, 'utf-8');
			}
		}

		vscode.window.showWarningMessage(`Meta file not found for: ${requestedAssetPath}`);
		return null;
	}

	private static isPathInsideWorkspace(workspacePath: string, targetPath: string): boolean {
		const relativePath = path.relative(workspacePath, targetPath);
		return relativePath.length === 0
			|| (relativePath !== '..' && relativePath.startsWith(`..${path.sep}`) === false && path.isAbsolute(relativePath) === false);
	}
}
