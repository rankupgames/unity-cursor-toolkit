/**
 * Folder Templates -- generate Unity folder structures from built-in or custom templates.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

interface FolderTemplate {
	name: string;
	description: string;
	folders: string[];
}

const BUILT_IN_TEMPLATES: FolderTemplate[] = [
	{
		name: 'Standard',
		description: 'Standard Unity project structure',
		folders: [
			'Assets/Scripts',
			'Assets/Scripts/Managers',
			'Assets/Scripts/UI',
			'Assets/Prefabs',
			'Assets/Materials',
			'Assets/Textures',
			'Assets/Audio/Music',
			'Assets/Audio/SFX',
			'Assets/Scenes',
			'Assets/Animations',
			'Assets/Editor',
			'Assets/Resources',
			'Assets/StreamingAssets',
			'Assets/Plugins'
		]
	},
	{
		name: 'FPS',
		description: 'First-person shooter project',
		folders: [
			'Assets/Scripts/Player',
			'Assets/Scripts/Weapons',
			'Assets/Scripts/AI',
			'Assets/Scripts/UI',
			'Assets/Scripts/Managers',
			'Assets/Scripts/Networking',
			'Assets/Prefabs/Characters',
			'Assets/Prefabs/Weapons',
			'Assets/Prefabs/Environment',
			'Assets/Prefabs/VFX',
			'Assets/Materials',
			'Assets/Textures',
			'Assets/Audio/Music',
			'Assets/Audio/SFX',
			'Assets/Audio/Ambience',
			'Assets/Scenes',
			'Assets/Animations',
			'Assets/Editor',
			'Assets/Resources'
		]
	},
	{
		name: 'Multiplayer',
		description: 'Multiplayer game project',
		folders: [
			'Assets/Scripts/Client',
			'Assets/Scripts/Server',
			'Assets/Scripts/Shared',
			'Assets/Scripts/Networking',
			'Assets/Scripts/UI',
			'Assets/Scripts/Managers',
			'Assets/Prefabs/Characters',
			'Assets/Prefabs/Environment',
			'Assets/Prefabs/UI',
			'Assets/Materials',
			'Assets/Textures',
			'Assets/Audio/Music',
			'Assets/Audio/SFX',
			'Assets/Scenes',
			'Assets/Animations',
			'Assets/Editor',
			'Assets/Resources',
			'Assets/ScriptableObjects'
		]
	},
	{
		name: 'VR',
		description: 'Virtual reality project',
		folders: [
			'Assets/Scripts/Player',
			'Assets/Scripts/Interaction',
			'Assets/Scripts/UI',
			'Assets/Scripts/Managers',
			'Assets/Prefabs/Interactables',
			'Assets/Prefabs/Environment',
			'Assets/Prefabs/UI',
			'Assets/Prefabs/Hands',
			'Assets/Materials',
			'Assets/Textures',
			'Assets/Audio/Music',
			'Assets/Audio/SFX',
			'Assets/Audio/Spatial',
			'Assets/Scenes',
			'Assets/Animations',
			'Assets/Editor',
			'Assets/Resources',
			'Assets/XR'
		]
	}
];

const pickWorkspaceRoot = async (): Promise<string | undefined> => {
	const workspaceFolders = vscode.workspace.workspaceFolders;
	if (workspaceFolders == null || workspaceFolders.length === 0) {
		vscode.window.showErrorMessage('No workspace folder open.');
		return undefined;
	}
	if (workspaceFolders.length === 1) {
		return workspaceFolders[0].uri.fsPath;
	}
	const folder = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Select the Unity project folder' });
	return folder?.uri.fsPath;
};

/** Template destinations and their ancestors below the root that exist as something other than a folder. */
const findNonDirectoryPaths = async (rootPath: string, folders: readonly string[]): Promise<string[]> => {
	const checked = new Set<string>();
	const conflicts: string[] = [];
	for (const folder of folders) {
		const segments = folder.split('/');
		for (let depth = 1; depth <= segments.length; depth++) {
			const relativePath = segments.slice(0, depth).join('/');
			if (checked.has(relativePath)) {
				continue;
			}
			checked.add(relativePath);
			let stats: fs.Stats;
			try {
				stats = await fs.promises.stat(path.join(rootPath, relativePath));
			} catch (error: unknown) {
				// ENOTDIR means an ancestor is a file that this scan already reported.
				const code = (error as NodeJS.ErrnoException).code;
				if (code === 'ENOENT' || code === 'ENOTDIR') {
					break;
				}
				throw error;
			}
			if (stats.isDirectory() === false) {
				conflicts.push(relativePath);
				break;
			}
		}
	}
	return conflicts;
};

export const pickAndGenerateTemplate = async (getLinkedProjectPath: () => string | undefined): Promise<void> => {
	const linkedProjectPath = getLinkedProjectPath();
	const rootPath = linkedProjectPath ?? await pickWorkspaceRoot();
	if (rootPath == null) {
		return;
	}

	const items = BUILT_IN_TEMPLATES.map((t) => ({
		label: t.name,
		description: t.description,
		template: t
	}));

	const selected = await vscode.window.showQuickPick(items, {
		placeHolder: 'Select a folder structure template'
	});

	if (selected == null) {
		return;
	}
	const conflicts = await findNonDirectoryPaths(rootPath, selected.template.folders);
	if (getLinkedProjectPath() !== linkedProjectPath) {
		vscode.window.showWarningMessage('Linked Unity project changed. Run Generate Folder Structure again.');
		return;
	}
	if (conflicts.length > 0) {
		vscode.window.showErrorMessage(
			`Cannot generate the ${selected.template.name} template. Files block ${conflicts.join(', ')}. Move or rename the files, then run Generate Folder Structure again.`
		);
		return;
	}

	let created = 0;
	for (const folder of selected.template.folders) {
		if (await fs.promises.mkdir(path.join(rootPath, folder), { recursive: true }) !== undefined) {
			created++;
		}
	}

	vscode.window.showInformationMessage(
		`Generated ${selected.template.name} template: ${created} folders created.`
	);
};
