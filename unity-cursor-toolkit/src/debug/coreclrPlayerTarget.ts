/**
 * Local CoreCLR Development Player targeting (issue #44): reads a user-selected
 * Windows x64 build output and finds the running player processes of that exact
 * executable. Read-only: it never launches, instruments or modifies a player or
 * build, and it never selects a target implicitly when more than one matches.
 *
 * Verified only on Windows x64 with Unity 7000.0.0a16; other hosts and player
 * variants are refused.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { pathKey } from './coreclrDebugSession';

export type CoreClrPlayerTargetErrorCode =
	| 'unsupported_platform'
	| 'unsupported_runtime'
	| 'invalid_build'
	| 'missing_build_setting'
	| 'invalid_build_identity'
	| 'process_query_failed'
	| 'identity_unverified'
	| 'player_not_running'
	| 'ambiguous_target'
	| 'target_mismatch';

/** Unity build settings the attach requires: Development Build and Script Debugging. */
export type CoreClrPlayerBuildSetting = 'Development' | 'AllowDebugging';

export class CoreClrPlayerTargetError extends Error {
	public constructor(
		public readonly code: CoreClrPlayerTargetErrorCode,
		message: string,
		public readonly details: {
			readonly missingSettings?: readonly CoreClrPlayerBuildSetting[];
			readonly candidates?: readonly CoreClrPlayerTarget[];
		} = {}
	) {
		super(message);
		this.name = 'CoreClrPlayerTargetError';
	}
}

/** A verified Windows x64 CoreCLR Development build output. */
export interface CoreClrPlayerBuild {
	readonly buildPath: string;
	readonly executablePath: string;
	readonly dataPath: string;
	readonly buildGuid: string;
	readonly projectName: string;
}

/** One running process of a verified build. `startedAt` guards against PID reuse. */
export interface CoreClrPlayerTarget extends CoreClrPlayerBuild {
	readonly processId: number;
	readonly startedAt: string;
}

export interface PlayerProcessRecord {
	readonly processId: number;
	readonly executablePath: string | null;
	readonly startedAt: string | null;
}

/** Lists processes with the given image file name (for example `Game.exe`). */
export type PlayerProcessLister = (imageName: string) => Promise<readonly PlayerProcessRecord[]>;

export interface CoreClrPlayerTargetOptions {
	readonly platform?: NodeJS.Platform;
	readonly arch?: string;
	readonly listProcesses?: PlayerProcessLister;
}

const IMAGE_FILE_MACHINE_AMD64 = 0x8664;
const PE32_PLUS_MAGIC = 0x20b;
const IMAGE_DEBUG_TYPE_CODEVIEW = 2;
const DEVELOPMENT_PLAYER_PDB = 'unityplayer_win64_player_development_coreclr_x64.pdb';
const RELEASE_PLAYER_PDB = 'unityplayer_win64_player_coreclr_x64.pdb';
const BUILD_GUID_PATTERN = /^[0-9a-f]{32}$/i;
const PROCESS_QUERY_TIMEOUT_MS = 15_000;

export function assertCoreClrPlayerHost({ platform = process.platform, arch = process.arch }: CoreClrPlayerTargetOptions = {}): void {
	if (platform !== 'win32' || arch !== 'x64') {
		throw new CoreClrPlayerTargetError('unsupported_platform',
			`CoreCLR player debugging is verified only on Windows x64. This host is ${platform} ${arch}.`);
	}
}

/**
 * Reads a selected build folder or player executable. Requires a Windows x64
 * CoreCLR player, the Development player variant and Script Debugging.
 */
export function readCoreClrPlayerBuild(selectedPath: string, options: CoreClrPlayerTargetOptions = {}): CoreClrPlayerBuild {
	assertCoreClrPlayerHost(options);
	const executablePath = resolvePlayerExecutable(selectedPath);
	const buildPath = path.dirname(executablePath);
	const dataPath = playerDataPath(executablePath);

	if (readPeImage(executablePath).machine !== IMAGE_FILE_MACHINE_AMD64) {
		throw new CoreClrPlayerTargetError('unsupported_platform', `${executablePath} is not a Windows x64 player executable.`);
	}
	if (!isDirectory(path.join(buildPath, 'CoreCLR'))) {
		throw new CoreClrPlayerTargetError('unsupported_runtime', `${buildPath} has no CoreCLR folder. Only CoreCLR players are supported.`);
	}

	const missingSettings: CoreClrPlayerBuildSetting[] = [];
	const playerPdb = readUnityPlayerPdbName(path.join(buildPath, 'UnityPlayer.dll'));
	if (playerPdb === RELEASE_PLAYER_PDB) {
		missingSettings.push('Development');
	} else if (playerPdb !== DEVELOPMENT_PLAYER_PDB) {
		throw new CoreClrPlayerTargetError('unsupported_runtime',
			`UnityPlayer.dll is not a verified Windows x64 CoreCLR player variant (${playerPdb ?? 'no CodeView record'}).`);
	}

	const bootConfig = readBootConfig(path.join(dataPath, 'boot.config'));
	if (bootConfig.get('player-connection-debug') !== '1') {
		missingSettings.push('AllowDebugging');
	}
	if (missingSettings.length > 0) {
		throw new CoreClrPlayerTargetError('missing_build_setting',
			`Rebuild the player with ${missingSettings.map(setting => setting === 'Development' ? 'Development Build' : 'Script Debugging').join(' and ')} enabled.`,
			{ missingSettings });
	}

	const buildGuid = bootConfig.get('build-guid') ?? '';
	const projectName = bootConfig.get('player-connection-project-name') ?? '';
	if (!BUILD_GUID_PATTERN.test(buildGuid) || projectName.trim() === '') {
		throw new CoreClrPlayerTargetError('invalid_build_identity', `${dataPath}${path.sep}boot.config has no valid build-guid or project name.`);
	}
	return { buildPath, executablePath, dataPath, buildGuid: buildGuid.toLowerCase(), projectName };
}

/**
 * Returns every running process of the selected builds. A process with the same
 * image name but an unreadable path or start time is refused, not skipped.
 */
export async function discoverCoreClrPlayerTargets(
	selectedPaths: readonly string[],
	options: CoreClrPlayerTargetOptions = {}
): Promise<CoreClrPlayerTarget[]> {
	if (selectedPaths.length === 0) {
		throw new CoreClrPlayerTargetError('invalid_build', 'Select a Development Player build output.');
	}
	const builds = new Map<string, CoreClrPlayerBuild>();
	for (const selectedPath of selectedPaths) {
		const build = readCoreClrPlayerBuild(selectedPath, options);
		builds.set(pathKey(build.executablePath), build);
	}

	const listProcesses = options.listProcesses ?? listWindowsProcessesByImage;
	const targets: CoreClrPlayerTarget[] = [];
	const unverified: number[] = [];
	for (const build of builds.values()) {
		for (const record of await queryProcesses(listProcesses, path.basename(build.executablePath))) {
			if (record.executablePath == null || record.startedAt == null) {
				unverified.push(record.processId);
			} else if (sameExecutable(record.executablePath, build.executablePath)) {
				targets.push({ ...build, processId: record.processId, startedAt: record.startedAt });
			}
		}
	}
	if (unverified.length > 0) {
		throw new CoreClrPlayerTargetError('identity_unverified',
			`Cannot read the executable path of process ${unverified.join(', ')} with the same name as the selected player. Run the player as the current user or close it.`,
			{ candidates: targets });
	}
	return targets.sort((left, right) => left.processId - right.processId);
}

/** Selects exactly one target. Several matches require an explicit `processId`. */
export function selectCoreClrPlayerTarget(
	candidates: readonly CoreClrPlayerTarget[],
	request: { readonly processId?: unknown } = {}
): CoreClrPlayerTarget {
	if (request.processId != null) {
		const match = candidates.find(candidate => candidate.processId === request.processId);
		if (match == null) {
			throw new CoreClrPlayerTargetError('target_mismatch',
				`processId ${String(request.processId)} is not a running process of the selected player build.`, { candidates });
		}
		return match;
	}
	if (candidates.length === 0) {
		throw new CoreClrPlayerTargetError('player_not_running', 'The selected Development Player is not running. Start it, then attach.');
	}
	if (candidates.length > 1) {
		throw new CoreClrPlayerTargetError('ambiguous_target',
			`${candidates.length} player processes match: ${candidates.map(describeTarget).join('; ')}. Set processId to select one.`, { candidates });
	}
	return candidates[0];
}

export async function resolveCoreClrPlayerTarget(
	selectedPaths: readonly string[],
	request: { readonly processId?: unknown } = {},
	options: CoreClrPlayerTargetOptions = {}
): Promise<CoreClrPlayerTarget> {
	return selectCoreClrPlayerTarget(await discoverCoreClrPlayerTargets(selectedPaths, options), request);
}

/** Rechecks immediately before attach that the PID still runs the same executable instance. */
export async function verifyCoreClrPlayerTarget(target: CoreClrPlayerTarget, options: CoreClrPlayerTargetOptions = {}): Promise<void> {
	assertCoreClrPlayerHost(options);
	const records = await queryProcesses(options.listProcesses ?? listWindowsProcessesByImage, path.basename(target.executablePath));
	const record = records.find(candidate => candidate.processId === target.processId);
	if (record == null) {
		throw new CoreClrPlayerTargetError('player_not_running', `Player process ${target.processId} has exited.`);
	}
	if (record.executablePath == null || record.startedAt == null ||
		!sameExecutable(record.executablePath, target.executablePath) || record.startedAt !== target.startedAt) {
		throw new CoreClrPlayerTargetError('target_mismatch', `Process ${target.processId} is no longer the selected player instance. Select the player again.`);
	}
}

function describeTarget(target: CoreClrPlayerTarget): string {
	return `${target.projectName} pid ${target.processId} started ${target.startedAt} (${target.executablePath}, build ${target.buildGuid})`;
}

/** Default lister: one read-only CIM query, filtered by image name. */
const listWindowsProcessesByImage: PlayerProcessLister = imageName => new Promise((resolve, reject) => {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		'[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
		"$items = @(Get-CimInstance -ClassName Win32_Process -Filter (\"Name = '\" + $env:UCT_PLAYER_IMAGE + \"'\") | ForEach-Object {",
		'  [pscustomobject]@{ processId = [int]$_.ProcessId; executablePath = $_.ExecutablePath;',
		"    startedAt = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null } } })",
		'ConvertTo-Json -Compress -InputObject $items'
	].join('\n');
	execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
		env: { ...process.env, UCT_PLAYER_IMAGE: imageName.replace(/\\/g, '\\\\').replace(/'/g, "\\'") },
		timeout: PROCESS_QUERY_TIMEOUT_MS,
		maxBuffer: 4 * 1024 * 1024,
		windowsHide: true
	}, (error, stdout) => {
		if (error) {
			reject(error);
			return;
		}
		try {
			resolve(JSON.parse(stdout.trim() || '[]'));
		} catch (parseError) {
			reject(parseError);
		}
	});
});

async function queryProcesses(listProcesses: PlayerProcessLister, imageName: string): Promise<readonly PlayerProcessRecord[]> {
	let records: unknown;
	try {
		records = await listProcesses(imageName);
	} catch (error) {
		throw new CoreClrPlayerTargetError('process_query_failed', `Cannot list running ${imageName} processes: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!Array.isArray(records) || !records.every(isProcessRecord)) {
		throw new CoreClrPlayerTargetError('process_query_failed', `The process list for ${imageName} is malformed.`);
	}
	return records;
}

function isProcessRecord(value: unknown): value is PlayerProcessRecord {
	if (typeof value !== 'object' || value == null) return false;
	const record = value as Record<string, unknown>;
	return Number.isSafeInteger(record.processId) && (record.processId as number) > 0 &&
		(record.executablePath === null || typeof record.executablePath === 'string') &&
		(record.startedAt === null || typeof record.startedAt === 'string');
}

function resolvePlayerExecutable(selectedPath: string): string {
	const resolved = path.resolve(selectedPath);
	if (isFile(resolved)) {
		if (path.extname(resolved).toLowerCase() !== '.exe' || !isDirectory(playerDataPath(resolved))) {
			throw new CoreClrPlayerTargetError('invalid_build', `${resolved} is not a Unity player executable with a matching _Data folder.`);
		}
		return realPath(resolved);
	}
	if (!isDirectory(resolved)) {
		throw new CoreClrPlayerTargetError('invalid_build', `${resolved} does not exist.`);
	}
	const players = fs.readdirSync(resolved)
		.filter(name => path.extname(name).toLowerCase() === '.exe')
		.map(name => path.join(resolved, name))
		.filter(candidate => isFile(candidate) && isDirectory(playerDataPath(candidate)));
	if (players.length !== 1) {
		throw new CoreClrPlayerTargetError('invalid_build', players.length === 0
			? `${resolved} has no Unity player executable with a matching _Data folder.`
			: `${resolved} has several player executables (${players.map(player => path.basename(player)).join(', ')}). Select the executable.`);
	}
	return realPath(players[0]);
}

function playerDataPath(executablePath: string): string {
	return path.join(path.dirname(executablePath), `${path.basename(executablePath, path.extname(executablePath))}_Data`);
}

function readBootConfig(bootConfigPath: string): Map<string, string> {
	let text: string;
	try {
		text = fs.readFileSync(bootConfigPath, 'utf8');
	} catch {
		throw new CoreClrPlayerTargetError('invalid_build', `${bootConfigPath} is missing.`);
	}
	const entries = new Map<string, string>();
	for (const line of text.split(/\r?\n/)) {
		const separator = line.indexOf('=');
		if (separator <= 0) continue;
		const key = line.slice(0, separator).trim();
		if (entries.has(key)) {
			throw new CoreClrPlayerTargetError('invalid_build_identity', `${bootConfigPath} repeats ${key}.`);
		}
		entries.set(key, line.slice(separator + 1).trim());
	}
	return entries;
}

interface PeImage {
	readonly machine: number;
	readonly debugEntries: Array<{ readonly type: number; readonly size: number; readonly fileOffset: number }>;
}

/** Reads the PE headers and debug directory without loading the whole file. */
function readPeImage(filePath: string): PeImage {
	let fd: number;
	try {
		fd = fs.openSync(filePath, 'r');
	} catch {
		throw new CoreClrPlayerTargetError('invalid_build', `${filePath} is missing.`);
	}
	try {
		const invalid = () => new CoreClrPlayerTargetError('invalid_build', `${filePath} is not a valid PE image.`);
		const read = (offset: number, length: number): Buffer => {
			const buffer = Buffer.alloc(length);
			if (offset < 0 || fs.readSync(fd, buffer, 0, length, offset) !== length) throw invalid();
			return buffer;
		};
		const dos = read(0, 64);
		if (dos.toString('latin1', 0, 2) !== 'MZ') throw invalid();
		const peOffset = dos.readUInt32LE(0x3c);
		const header = read(peOffset, 24);
		if (header.toString('latin1', 0, 4) !== 'PE\0\0') throw invalid();
		const machine = header.readUInt16LE(4);
		const sectionCount = header.readUInt16LE(6);
		const optionalSize = header.readUInt16LE(20);
		const optional = read(peOffset + 24, optionalSize);
		if (optionalSize < 112 || optional.readUInt16LE(0) !== PE32_PLUS_MAGIC) {
			return { machine, debugEntries: [] };
		}
		const directoryCount = optional.readUInt32LE(108);
		if (directoryCount <= 6 || optionalSize < 112 + 7 * 8) return { machine, debugEntries: [] };
		const debugRva = optional.readUInt32LE(112 + 6 * 8);
		const debugSize = optional.readUInt32LE(112 + 6 * 8 + 4);
		if (debugRva === 0 || debugSize === 0) return { machine, debugEntries: [] };

		const sections = read(peOffset + 24 + optionalSize, sectionCount * 40);
		let debugOffset = -1;
		for (let index = 0; index < sectionCount; index++) {
			const virtualSize = sections.readUInt32LE(index * 40 + 8);
			const virtualAddress = sections.readUInt32LE(index * 40 + 12);
			const rawSize = sections.readUInt32LE(index * 40 + 16);
			const rawPointer = sections.readUInt32LE(index * 40 + 20);
			if (debugRva >= virtualAddress && debugRva + debugSize <= virtualAddress + Math.max(virtualSize, rawSize)) {
				debugOffset = rawPointer + (debugRva - virtualAddress);
				break;
			}
		}
		if (debugOffset < 0 || debugSize % 28 !== 0 || debugSize > 28 * 64) throw invalid();
		const directory = read(debugOffset, debugSize);
		const debugEntries = [];
		for (let offset = 0; offset < debugSize; offset += 28) {
			debugEntries.push({
				type: directory.readUInt32LE(offset + 12),
				size: directory.readUInt32LE(offset + 16),
				fileOffset: directory.readUInt32LE(offset + 24)
			});
		}
		return { machine, debugEntries };
	} finally {
		fs.closeSync(fd);
	}
}

/** Returns the lower-case PDB file name from the CodeView (RSDS) record of an x64 image. */
function readUnityPlayerPdbName(dllPath: string): string | null {
	const image = readPeImage(dllPath);
	if (image.machine !== IMAGE_FILE_MACHINE_AMD64) {
		throw new CoreClrPlayerTargetError('unsupported_platform', `${dllPath} is not an x64 Unity player.`);
	}
	const codeView = image.debugEntries.find(entry => entry.type === IMAGE_DEBUG_TYPE_CODEVIEW);
	if (codeView == null || codeView.size < 25 || codeView.size > 4096) return null;
	const record = Buffer.alloc(codeView.size);
	const fd = fs.openSync(dllPath, 'r');
	try {
		if (fs.readSync(fd, record, 0, codeView.size, codeView.fileOffset) !== codeView.size) return null;
	} finally {
		fs.closeSync(fd);
	}
	if (record.toString('latin1', 0, 4) !== 'RSDS') return null;
	const end = record.indexOf(0, 24);
	const pdbPath = record.toString('utf8', 24, end < 0 ? record.length : end);
	return path.win32.basename(pdbPath).toLowerCase();
}

/** Player executables are Windows paths, so they compare without case on every host. */
function sameExecutable(left: string, right: string): boolean {
	const windowsPathKey = (value: string): string => path.resolve(value).toLowerCase();
	if (windowsPathKey(left) === windowsPathKey(right)) return true;
	try {
		return windowsPathKey(realPath(left)) === windowsPathKey(realPath(right));
	} catch {
		return false;
	}
}

function realPath(filePath: string): string {
	return fs.realpathSync.native(filePath);
}

function isFile(filePath: string): boolean {
	try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function isDirectory(filePath: string): boolean {
	try { return fs.statSync(filePath).isDirectory(); } catch { return false; }
}
