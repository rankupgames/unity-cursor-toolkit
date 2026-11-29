/**
 * Batchmode launcher helpers for game_command host=editorBatchmode.
 */

import { createReadStream } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { terminateOwnedProcessTree } from '../core/unityCliAdapter';
import { parseUniqueJson } from '../core/uniqueJson';
import { readUnityProjectVersion, resolveUnityEditorPath } from '../core/unityEditorLauncher';
import { resolveProjectRoot } from './standaloneProjectTools';

const DEFAULT_TIMEOUT_MS = 120_000;
const CLEANUP_TIMEOUT_MS = 5_000;
const LOG_TAIL_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const RESULT_TOO_LARGE = 'Unity batchmode command result exceeds 8 MiB. The full evidence is available at the result path.';
const ENTRY_METHOD = 'UnityCursorToolkit.AgentCommands.BatchCommandEntry.Run';

export interface BatchmodeCommandPlan {
	readonly unityPath: string;
	readonly projectPath: string;
	readonly method: string;
	readonly args: string[];
	readonly command: string[];
	readonly resultPath: string;
	readonly logPath: string;
	readonly argsPath: string;
}

export interface BatchmodeRunResult {
	readonly success: boolean;
	readonly plan: BatchmodeCommandPlan;
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly result?: unknown;
	readonly terminationReason?: 'timed_out' | 'cancelled';
	readonly logTail?: string;
	readonly error?: string;
}

export function shouldUseEditorBatchmode(args: Record<string, unknown>): boolean {
	const host = typeof args.host === 'string' ? args.host : '';
	return host === 'editorBatchmode';
}

export async function buildBatchmodeCommandPlan(args: Record<string, unknown>): Promise<BatchmodeCommandPlan> {
	const projectPath = resolveProjectRoot();
	const unityPath = resolveUnityPath(projectPath, args);
	const action = getString(args, 'action', 'list');
	const commandName = getString(args, 'commandName', getString(args, 'name', ''));
	const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'uct-batch-'));
	const resultPath = path.join(tempRoot, 'result.json');
	const logPath = path.join(tempRoot, 'unity.log');
	const argsPath = path.join(tempRoot, 'args.json');
	const commandArgs = args.args && typeof args.args === 'object' ? args.args : {};

	await fs.writeFile(argsPath, JSON.stringify(commandArgs), 'utf8');

	const cliArgs = [
		'-batchmode',
		'-quit',
		'-projectPath', projectPath,
		'-executeMethod', ENTRY_METHOD,
		'-logFile', logPath,
		'-uctCommandAction', action,
		'-uctCommandArgsPath', argsPath,
		'-uctCommandResultPath', resultPath
	];

	if (commandName.length > 0) {
		cliArgs.push('-uctCommandName', commandName);
	}

	return {
		unityPath,
		projectPath,
		method: ENTRY_METHOD,
		args: cliArgs,
		command: [unityPath, ...cliArgs],
		resultPath,
		logPath,
		argsPath
	};
}

export async function runBatchmodeGameCommand(args: Record<string, unknown>, signal?: AbortSignal): Promise<BatchmodeRunResult> {
	const plan = await buildBatchmodeCommandPlan(args);
	return executeBatchmodePlan(plan, getNumber(args, 'timeoutMs', DEFAULT_TIMEOUT_MS), signal);
}

/** Runs the planned child, stops only its owned process tree on timeout or abort, and resolves after it closes. */
export function executeBatchmodePlan(plan: BatchmodeCommandPlan, timeoutMs: number, abortSignal?: AbortSignal): Promise<BatchmodeRunResult> {
	if (abortSignal?.aborted) {
		return Promise.resolve({ success: false, plan, exitCode: null, signal: null, terminationReason: 'cancelled', error: 'Unity batchmode command was cancelled before it started.' });
	}

	return new Promise<BatchmodeRunResult>((resolve) => {
		let finished = false;
		let exited = false;
		let closed = false;
		let exitCode: number | null = null;
		let exitSignal: NodeJS.Signals | null = null;
		let resolveClose: () => void;
		const closePromise = new Promise<void>(done => { resolveClose = done; });
		let stopReason: 'timed_out' | 'cancelled' | undefined;
		const child = spawn(plan.unityPath, plan.args, { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });

		const finish = async (exitCode: number | null, exitSignal: NodeJS.Signals | null, failure?: string): Promise<void> => {
			if (finished) {
				return;
			}
			finished = true;
			clearTimeout(timeoutTimer);
			abortSignal?.removeEventListener('abort', cancel);
			const { result, error: resultError } = await readBatchResult(plan.resultPath);
			const reportedSuccess = (result as { success?: unknown } | undefined)?.success;
			const invalidResult = exitCode === 0 && typeof reportedSuccess !== 'boolean'
				? 'Unity exited without a valid command result. Inspect the result path and Editor log before retrying.' : undefined;
			const stopped = stopReason === 'timed_out'
				? `Unity batchmode command timed out after ${timeoutMs}ms; its owned process tree was terminated.`
				: stopReason === 'cancelled' ? 'Unity batchmode command was cancelled; its owned process tree was terminated.' : undefined;
			resolve({
				success: failure == null && stopReason == null && exitCode === 0 && reportedSuccess === true,
				plan,
				exitCode,
				signal: exitSignal,
				result,
				terminationReason: stopReason,
				error: failure ?? stopped ?? resultError ?? invalidResult,
				logTail: await readLogTail(plan.logPath)
			});
		};

		const stop = async (reason: 'timed_out' | 'cancelled'): Promise<void> => {
			if (finished || stopReason != null) {
				return;
			}
			stopReason = reason;
			const delivered = child.pid == null || (process.platform === 'win32' && exited)
				? closed
				: await terminateOwnedProcessTree(child.pid, process.env);
			const confirmed = closed || await new Promise<boolean>(done => {
				const timer = setTimeout(() => done(false), CLEANUP_TIMEOUT_MS);
				void closePromise.then(() => { clearTimeout(timer); done(true); });
			});
			await finish(exitCode, exitSignal, delivered && confirmed ? undefined
				: `Unity batchmode command ${reason}; owned-process termination could not be confirmed.`);
		};

		const cancel = (): void => { void stop('cancelled'); };
		const timeoutTimer = setTimeout(() => { void stop('timed_out'); }, timeoutMs);
		abortSignal?.addEventListener('abort', cancel, { once: true });
		child.once('error', (error) => { void finish(null, null, error.message); });
		child.once('exit', () => { exited = true; });
		child.once('close', (code, childSignal) => {
			closed = true;
			exitCode = code;
			exitSignal = childSignal;
			resolveClose();
			if (stopReason == null) { void finish(code, childSignal); }
		});
		if (abortSignal?.aborted) { cancel(); }
	});
}

function resolveUnityPath(projectPath: string, args: Record<string, unknown>): string {
	const explicit = getString(args, 'unityPath', process.env.UNITY_CURSOR_TOOLKIT_UNITY_PATH ?? '');
	if (explicit.length > 0) {
		return explicit;
	}

	const installed = resolveUnityEditorPath(projectPath, { env: {} });
	if (installed != null) {
		return installed;
	}

	const version = readUnityProjectVersion(projectPath);
	const reason = version == null
		? 'Could not read a valid Unity Editor version from ProjectSettings/ProjectVersion.txt.'
		: `Unity Editor ${version} was not found in the default Unity Hub location.`;
	throw new Error(`${reason} Pass unityPath or set UNITY_CURSOR_TOOLKIT_UNITY_PATH.`);
}

async function readBatchResult(filePath: string): Promise<{ result?: unknown; error?: string }> {
	try {
		const stat = await fs.lstat(filePath);
		if (!stat.isFile()) return {};
		if (stat.size > MAX_RESULT_BYTES) return { error: RESULT_TOO_LARGE };
		const chunks: Buffer[] = [];
		for await (const chunk of createReadStream(filePath, { end: MAX_RESULT_BYTES })) {
			chunks.push(chunk);
		}
		const bytes = Buffer.concat(chunks);
		// The inclusive end offset reads one extra byte if the file grew after the stat.
		if (bytes.length > MAX_RESULT_BYTES) return { error: RESULT_TOO_LARGE };
		return { result: parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) };
	} catch {
		return {};
	}
}

async function readLogTail(filePath: string): Promise<string | undefined> {
	try {
		const file = await fs.open(filePath, 'r');
		try {
			const stat = await file.stat();
			if (!stat.isFile()) return undefined;
			const tail = Buffer.alloc(Math.min(stat.size, LOG_TAIL_BYTES));
			const { bytesRead } = await file.read(tail, 0, tail.length, stat.size - tail.length);
			return tail.toString('utf8', 0, bytesRead).split(/\r?\n/).slice(-80).join('\n');
		} finally {
			await file.close();
		}
	} catch {
		return undefined;
	}
}

function getString(args: Record<string, unknown>, key: string, fallback: string): string {
	const value = args[key];
	return typeof value === 'string' ? value : fallback;
}

function getNumber(args: Record<string, unknown>, key: string, fallback: number): number {
	const value = args[key];
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
