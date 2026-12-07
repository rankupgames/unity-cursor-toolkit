/**
 * Generates or merges .vscode/launch.json with Unity debug configurations.
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as path from 'path';
import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { createScanner, findNodeAtLocation, Node, ParseError, parseTree, SyntaxKind } from 'jsonc-parser';
import { readUnityProjectVersion } from '../core/unityEditorLauncher';
import type { RuntimeCapabilities } from '../core/runtimeCapabilities';

const DEBUG_TYPE = 'unityCursorToolkit.debug';
const CORECLR_DEBUG_TYPE = 'unity-coreclr';
const LAUNCH_VERSION = '0.2.0';
export const UNITY_EDITOR_ATTACH_NAME = 'Attach to Unity Editor';
export const UNITY_CORECLR_EDITOR_ATTACH_NAME = 'Attach to Unity Editor (CoreCLR)';
const UNITY_CORECLR_PLAYER_ATTACH_NAME = 'Attach to Unity Player (CoreCLR)';

const UNITY_EDITOR_CONFIG = {
	name: UNITY_EDITOR_ATTACH_NAME,
	type: DEBUG_TYPE,
	request: 'attach',
	debugPort: 56000
};

const UNITY_PLAYER_CONFIG = {
	name: 'Attach to Unity Player',
	type: DEBUG_TYPE,
	request: 'attach',
	debugPort: 56000,
	// Player typically uses the same port when built with Development build + Script Debugging
};

const UNITY_CORECLR_EDITOR_CONFIG = {
	name: UNITY_CORECLR_EDITOR_ATTACH_NAME,
	type: CORECLR_DEBUG_TYPE,
	request: 'attach',
	projectPath: '${workspaceFolder}'
};

const UNITY_CORECLR_PLAYER_CONFIG = {
	name: UNITY_CORECLR_PLAYER_ATTACH_NAME,
	type: CORECLR_DEBUG_TYPE,
	request: 'attach',
	target: 'player'
};

type ScriptingRuntime = 'mono' | 'coreclr' | 'undetermined';

/** A valid live handshake wins; otherwise classify the declared Editor against the capability matrix bands with recorded isCoreCLR evidence. */
function resolveRuntime(projectPath: string, live: RuntimeCapabilities | undefined): ScriptingRuntime {
	if (live?.isCoreCLR === true && live.hasDomainReload === false) return 'coreclr';
	if (live?.isCoreCLR === false && live.hasDomainReload === true) return 'mono';
	const match = /^(\d+)\.(\d+)\./.exec(readUnityProjectVersion(projectPath) ?? '');
	if (!match) return 'undetermined';
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (major === 7000) return 'coreclr';
	if ((major >= 2020 && major <= 2022) || (major === 6000 && minor <= 7)) return 'mono';
	return 'undetermined';
}

function launchConfigurations(runtime: ScriptingRuntime) {
	if (runtime === 'mono') return [UNITY_EDITOR_CONFIG, UNITY_PLAYER_CONFIG];
	if (runtime === 'coreclr') return [UNITY_CORECLR_EDITOR_CONFIG, UNITY_CORECLR_PLAYER_CONFIG];
	return [UNITY_EDITOR_CONFIG, UNITY_PLAYER_CONFIG, UNITY_CORECLR_EDITOR_CONFIG, UNITY_CORECLR_PLAYER_CONFIG];
}

/**
 * Generates or merges launch.json in the project's .vscode folder.
 * Creates file with Unity configs if missing; merges Unity configs without overwriting existing ones.
 * Pass the live runtime capability when connected; without it the declared Editor version selects Mono, CoreCLR or both.
 */
export async function generateLaunchJson(projectPath: string, isCurrent: () => boolean = () => true, liveRuntime?: RuntimeCapabilities): Promise<void> {
	if (!isCurrent()) return;
	const vscodeDir = path.join(projectPath, '.vscode');
	const launchPath = path.join(vscodeDir, 'launch.json');
	const unityConfigs = launchConfigurations(resolveRuntime(projectPath, liveRuntime));
	let original: Buffer;
	try {
		original = fs.readFileSync(launchPath);
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		await fs.promises.mkdir(vscodeDir, { recursive: true });
		if (!isCurrent()) return;
		try {
			fs.writeFileSync(launchPath, JSON.stringify({ version: LAUNCH_VERSION, configurations: unityConfigs }, null, 2),
				{ encoding: 'utf8', flag: 'wx' });
			return;
		} catch (writeError: unknown) {
			if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
			// Another caller created the file while we awaited directory creation.
			original = fs.readFileSync(launchPath);
		}
	}

	const text = original.toString('utf8');
	const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
	let document = text.slice(bom.length);
	const errors: ParseError[] = [];
	const root = parseTree(document, errors, { allowTrailingComma: true });
	if (!Buffer.from(text, 'utf8').equals(original) || errors.length || root?.type !== 'object') {
		throw new Error('Cannot update .vscode/launch.json. Fix the invalid JSONC before generating configurations.');
	}
	const properties = root.children?.filter(property => property.children?.[0]?.value === 'configurations') ?? [];
	const configurations = properties[0]?.children?.[1];
	if (properties.length > 1 || (configurations && configurations.type !== 'array')) {
		throw new Error('Cannot update .vscode/launch.json. Use a single configurations array.');
	}
	const names = new Set(configurations?.children?.map(config => findNodeAtLocation(config, ['name'])?.value));
	const toAdd = unityConfigs.filter(config => !names.has(config.name));
	if (!toAdd.length) return;

	const indent = document.match(/^[ \t]+(?=")/m)?.[0] ?? '  ';
	const entries: string[] = [];
	if (!findNodeAtLocation(root, ['version'])) entries.push('"version": "' + LAUNCH_VERSION + '"');
	if (!configurations) entries.push('"configurations": ' + JSON.stringify(toAdd, null, indent));
	if (entries.length) document = appendEntries(document, root, entries, indent, 1);
	if (configurations) {
		document = appendEntries(document, configurations, toAdd.map(config => JSON.stringify(config, null, indent)), indent, 2);
	}

	const target = fs.realpathSync(launchPath);
	const temporary = path.join(path.dirname(target), '.launch-' + randomUUID() + '.tmp');
	const file = fs.openSync(temporary, 'wx', fs.statSync(target).mode & 0o777);
	try {
		try { fs.writeFileSync(file, bom + document, 'utf8'); } finally { fs.closeSync(file); }
		if (fs.realpathSync(launchPath) !== target || !fs.readFileSync(target).equals(original)) {
			throw new Error('Cannot update .vscode/launch.json because it changed during generation. Try again.');
		}
		if (isCurrent()) fs.renameSync(temporary, target);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

/** Insert before the original closing delimiter, leaving user text and comments in place. */
function appendEntries(text: string, container: Node, entries: string[], indent: string, depth: number): string {
	const closing = container.offset + container.length - 1;
	const lineStart = text.lastIndexOf('\n', closing - 1) + 1;
	const ownLine = /^[ \t]*$/.test(text.slice(lineStart, closing));
	const insertion = ownLine ? lineStart : closing;
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const itemIndent = indent.repeat(depth);
	const additions = entries.map(entry => itemIndent + entry.replace(/\n/g, eol + itemIndent)).join(',' + eol);
	const inserted = ownLine ? additions + eol : eol + additions + eol + indent.repeat(depth - 1);
	const result = text.slice(0, insertion) + inserted + text.slice(insertion);
	const children = container.children ?? [];
	const last = children[children.length - 1];
	if (!last) return result;
	const itemEnd = last.offset + last.length;
	const scanner = createScanner(text, true);
	scanner.setPosition(itemEnd);
	return scanner.scan() === SyntaxKind.CommaToken ? result : result.slice(0, itemEnd) + ',' + result.slice(itemEnd);
}
