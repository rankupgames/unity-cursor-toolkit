/**
 * CoreCLR debug session: forwards DAP messages to the acquired DNCDbg over stdio.
 * It attaches only to its verified Unity target and cannot terminate it.
 *
 * Type-only `vscode` import: the session loads without the VS Code host.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as childProcess from 'child_process';
import * as path from 'path';
import type { ChildProcess, SpawnOptions } from 'child_process';
import type * as vscode from 'vscode';

/** Validated against DNCDbg v1.3.0 on Windows x64 Unity 7000.0.0a16. */
export const DNCDBG_ARGS: readonly string[] = ['--interpreter=vscode'];
export const DNCDBG_ENV: Readonly<Record<string, string>> = {
	DNCDBG_STARTUP_TIMEOUT: '60000',
	DNCDBG_DAP_REQUEST_TIMEOUT: '60000'
};

export type CoreClrDebugErrorCode =
	| 'debugger_unavailable'
	| 'debugger_spawn_failed'
	| 'debugger_exited'
	| 'protocol_error'
	| 'target_mismatch'
	| 'project_mismatch'
	| 'unsupported_request';

export class CoreClrDebugError extends Error {
	public constructor(public readonly code: CoreClrDebugErrorCode, message: string) {
		super(message);
		this.name = 'CoreClrDebugError';
	}
}

/** Verified target process. The project path is present for Editor targets. */
export interface CoreClrAttachTarget {
	readonly processId: number;
	readonly projectPath?: string;
}

/** Returns the absolute path of the verified debugger executable (issue #40 acquisition). */
export type CoreClrDebuggerResolver = () => Promise<string>;

export type CoreClrSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface CoreClrDebugSessionOptions {
	readonly spawn?: CoreClrSpawn;
	readonly verifyTarget?: () => Promise<void>;
	/** Wait for the adapter to answer the cleanup disconnect. */
	readonly disconnectTimeoutMs?: number;
	/** Wait for the adapter process to exit after stdin closes, before it is killed. */
	readonly exitTimeoutMs?: number;
}

interface DapMessage {
	seq?: number;
	type?: string;
	command?: string;
	event?: string;
	request_seq?: number;
	arguments?: Record<string, unknown>;
	[key: string]: unknown;
}

type Listener = (message: vscode.DebugProtocolMessage) => unknown;

const HEADER_DELIMITER = '\r\n\r\n';
const MAX_STDERR_CHARS = 4096;
/** Above any client seq used in practice; only sent after the client stops sending. */
const CLEANUP_DISCONNECT_SEQ = 2_000_000_000;

/** Absolute path, case-folded on Windows, for path identity checks. */
export function pathKey(value: string): string {
	const resolved = path.resolve(value);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function sameProjectPath(left: string, right: string): boolean {
	return pathKey(left) === pathKey(right);
}

/**
 * Checks attach arguments against the bound Editor. A different process id or
 * project path is refused; a missing value is filled from the bound target.
 */
export function resolveCoreClrAttachArguments<T extends { request?: unknown; processId?: unknown; projectPath?: unknown }>(
	config: T,
	target: CoreClrAttachTarget
): T & CoreClrAttachTarget {
	if (config.request !== 'attach') {
		throw new CoreClrDebugError('unsupported_request', 'The CoreCLR debugger supports attach only.');
	}
	if (config.processId != null && config.processId !== target.processId) {
		const targetName = target.projectPath == null ? 'selected Development Player' : 'connected Unity Editor';
		throw new CoreClrDebugError('target_mismatch', `processId ${String(config.processId)} is not the ${targetName} (${target.processId}). Select the intended target or remove processId.`);
	}
	if (config.projectPath != null && (typeof config.projectPath !== 'string' || target.projectPath == null || !sameProjectPath(config.projectPath, target.projectPath))) {
		throw new CoreClrDebugError('project_mismatch', `projectPath is not the connected Unity project (${target.projectPath}).`);
	}
	return { ...config, processId: target.processId, ...(target.projectPath == null ? {} : { projectPath: target.projectPath }) };
}

export class CoreClrDebugSession implements vscode.DebugAdapter {

	private readonly listeners = new Set<Listener>();
	private readonly queued: DapMessage[] = [];
	private readonly pendingRequests = new Map<number, string>();
	private readonly spawnProcess: CoreClrSpawn;
	private readonly verifyTarget?: () => Promise<void>;
	private readonly disconnectTimeoutMs: number;
	private readonly exitTimeoutMs: number;

	private child: ChildProcess | undefined;
	private spawned = false;
	private started = false;
	private buffer = Buffer.alloc(0);
	private stderrTail = '';
	private exited = false;
	private failure: CoreClrDebugError | undefined;
	private terminatedSent = false;
	private attached = false;
	private disconnectSent = false;
	private disposed = false;
	private cleanupDisconnectAnswered: (() => void) | undefined;
	private closePromise: Promise<void> | undefined;
	private targetVerification: Promise<void> | undefined;

	public constructor(
		private readonly target: CoreClrAttachTarget,
		private readonly resolveExecutable: CoreClrDebuggerResolver,
		options: CoreClrDebugSessionOptions = {}
	) {
		this.spawnProcess = options.spawn ?? ((command, args, spawnOptions) => childProcess.spawn(command, args, spawnOptions));
		this.verifyTarget = options.verifyTarget;
		this.disconnectTimeoutMs = options.disconnectTimeoutMs ?? 10_000;
		this.exitTimeoutMs = options.exitTimeoutMs ?? 5_000;
	}

	/** vscode.Event-compatible subscription. */
	public readonly onDidSendMessage: vscode.Event<vscode.DebugProtocolMessage> = (listener, thisArgs?, disposables?) => {
		const bound: Listener = message => listener.call(thisArgs, message);
		this.listeners.add(bound);
		const disposable = { dispose: () => { this.listeners.delete(bound); } };
		disposables?.push(disposable);
		return disposable;
	};

	/** Resolves when the debugger process is gone after dispose. */
	public get closed(): Promise<void> {
		return this.closePromise ?? Promise.resolve();
	}

	public handleMessage(message: vscode.DebugProtocolMessage): void {
		if (this.disposed) return;
		const request = message as DapMessage;
		const ended = this.failure ?? (this.exited ? new CoreClrDebugError('debugger_exited', 'The CoreCLR debugger has exited.') : undefined);
		if (ended) {
			if (request?.type !== 'request') return;
			if (request.command === 'disconnect') this.emit({ seq: 0, type: 'response', request_seq: request.seq ?? 0, command: 'disconnect', success: true });
			else this.respondError(request, ended);
			return;
		}
		if (request?.type !== 'request' || typeof request.command !== 'string') {
			this.forwardOrQueue(request);
			return;
		}
		const refusal = this.refusalFor(request);
		if (refusal) {
			this.respondError(request, refusal);
			return;
		}
		if (request.command === 'disconnect') this.disconnectSent = true;
		if (typeof request.seq === 'number') this.pendingRequests.set(request.seq, request.command);
		if (request.command === 'attach' && this.verifyTarget) {
			this.targetVerification = (this.targetVerification ?? Promise.resolve()).then(this.verifyTarget);
		}
		if (this.targetVerification) {
			void this.targetVerification.then(() => {
				if (!this.disposed && !this.failure && !this.exited) this.forwardOrQueue(request);
			}, error => this.fail(new CoreClrDebugError('target_mismatch', messageOf(error))));
			return;
		}
		this.forwardOrQueue(request);
	}

	public dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.closePromise = this.shutdown();
	}

	private refusalFor(request: DapMessage): CoreClrDebugError | undefined {
		const args = request.arguments ?? {};
		switch (request.command) {
			case 'launch':
				return new CoreClrDebugError('unsupported_request', 'The CoreCLR debugger supports attach only.');
			case 'terminate':
				return new CoreClrDebugError('unsupported_request', 'Terminating the Unity process is not supported. Disconnect instead.');
			case 'disconnect':
				return args.terminateDebuggee === true
					? new CoreClrDebugError('unsupported_request', 'Terminating the Unity process is not supported. Disconnect without terminating.')
					: undefined;
			case 'attach':
				if (args.processId !== this.target.processId) {
					return new CoreClrDebugError('target_mismatch', `Attach requires the verified Unity processId ${this.target.processId}.`);
				}
				try {
					resolveCoreClrAttachArguments({ request: 'attach', processId: args.processId, projectPath: args.projectPath }, this.target);
					return undefined;
				} catch (error) {
					return error as CoreClrDebugError;
				}
			default:
				return undefined;
		}
	}

	private forwardOrQueue(message: DapMessage): void {
		if (this.spawned) {
			this.write(message);
			return;
		}
		this.queued.push(message);
		if (this.started) return;
		this.started = true;
		void this.start();
	}

	private async start(): Promise<void> {
		let executable: string;
		try {
			executable = await this.resolveExecutable();
			if (typeof executable !== 'string' || !path.isAbsolute(executable)) {
				throw new Error('The resolver did not return an absolute executable path.');
			}
		} catch (error) {
			this.fail(new CoreClrDebugError('debugger_unavailable', `The CoreCLR debugger is unavailable: ${messageOf(error)}`));
			return;
		}
		if (this.disposed) return;

		let child: ChildProcess;
		try {
			child = this.spawnProcess(executable, DNCDBG_ARGS, {
				env: { ...process.env, ...DNCDBG_ENV },
				stdio: ['pipe', 'pipe', 'pipe'],
				shell: false,
				windowsHide: true
			});
		} catch (error) {
			this.fail(new CoreClrDebugError('debugger_spawn_failed', `The CoreCLR debugger could not start: ${messageOf(error)}`));
			return;
		}
		this.child = child;
		child.once('spawn', () => {
			this.spawned = true;
			for (const message of this.queued.splice(0)) this.write(message);
		});
		child.on('error', error => {
			this.fail(this.spawned
				? new CoreClrDebugError('debugger_exited', `The CoreCLR debugger failed: ${messageOf(error)}`)
				: new CoreClrDebugError('debugger_spawn_failed', `The CoreCLR debugger could not start: ${messageOf(error)}`));
		});
		child.on('exit', (code, signal) => {
			this.exited = true;
			if (!this.disposed) {
				this.fail(new CoreClrDebugError('debugger_exited', `The CoreCLR debugger exited (${signal ?? code}).${this.stderrSuffix()}`));
			}
		});
		child.stdout?.on('data', (chunk: Buffer) => this.receive(chunk));
		child.stderr?.on('data', (chunk: Buffer) => {
			this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-MAX_STDERR_CHARS);
		});
		child.stdin?.on('error', () => { /* Exit or error events report the failure. */ });
	}

	private write(message: DapMessage): void {
		const stdin = this.child?.stdin;
		if (!stdin || stdin.destroyed || this.exited) return;
		const body = Buffer.from(JSON.stringify(message), 'utf8');
		stdin.write(`Content-Length: ${body.length}${HEADER_DELIMITER}`);
		stdin.write(body);
	}

	private receive(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		while (true) {
			const headerEnd = this.buffer.indexOf(HEADER_DELIMITER);
			if (headerEnd < 0) return;
			const header = this.buffer.subarray(0, headerEnd).toString('ascii');
			const match = /^Content-Length:\s*(\d+)\s*$/im.exec(header);
			if (!match) {
				this.fail(new CoreClrDebugError('protocol_error', 'The CoreCLR debugger sent a message without Content-Length.'));
				return;
			}
			const start = headerEnd + HEADER_DELIMITER.length;
			const end = start + Number(match[1]);
			if (this.buffer.length < end) return;
			const body = this.buffer.subarray(start, end).toString('utf8');
			this.buffer = this.buffer.subarray(end);
			let message: DapMessage;
			try {
				message = JSON.parse(body) as DapMessage;
			} catch {
				this.fail(new CoreClrDebugError('protocol_error', 'The CoreCLR debugger sent invalid JSON.'));
				return;
			}
			this.observe(message);
			this.emit(message);
		}
	}

	private observe(message: DapMessage): void {
		if (message.type === 'response' && typeof message.request_seq === 'number') {
			const command = this.pendingRequests.get(message.request_seq);
			this.pendingRequests.delete(message.request_seq);
			if (command === 'attach' && message.success === true) this.attached = true;
			if (message.request_seq === CLEANUP_DISCONNECT_SEQ) this.cleanupDisconnectAnswered?.();
		} else if (message.type === 'event' && message.event === 'terminated') {
			this.terminatedSent = true;
		}
	}

	/** Fails every open request, ends the session, and stops only the debugger process. */
	private fail(error: CoreClrDebugError): void {
		this.failure ??= error;
		if (this.terminatedSent && this.pendingRequests.size === 0 && this.queued.length === 0) {
			this.killDebugger();
			return;
		}
		for (const message of this.queued.splice(0)) {
			if (message.type === 'request') this.respondError(message, error);
		}
		for (const [seq, command] of this.pendingRequests) {
			this.respondError({ seq, command }, error);
		}
		this.pendingRequests.clear();
		if (!this.disposed) {
			this.emit({ seq: 0, type: 'event', event: 'output', body: { category: 'stderr', output: `${error.message}\n` } });
		}
		if (!this.terminatedSent) {
			this.terminatedSent = true;
			this.emit({ seq: 0, type: 'event', event: 'terminated' });
		}
		this.killDebugger();
	}

	private respondError(request: DapMessage, error: CoreClrDebugError): void {
		this.emit({
			seq: 0,
			type: 'response',
			request_seq: request.seq ?? 0,
			command: request.command,
			success: false,
			message: error.message,
			body: { error: { id: 1, format: error.message, showUser: true, variables: { code: error.code } } }
		});
	}

	private emit(message: DapMessage): void {
		for (const listener of [...this.listeners]) listener(message);
	}

	private async shutdown(): Promise<void> {
		const child = this.child;
		this.listeners.clear();
		if (!child || this.exited) {
			this.queued.length = 0;
			return;
		}
		const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
		if (this.attached && !this.disconnectSent) {
			this.disconnectSent = true;
			const answered = new Promise<void>(resolve => { this.cleanupDisconnectAnswered = resolve; });
			this.write({ seq: CLEANUP_DISCONNECT_SEQ, type: 'request', command: 'disconnect', arguments: { terminateDebuggee: false } });
			await Promise.race([exited, answered, delay(this.disconnectTimeoutMs)]);
		}
		if (!this.exited) {
			child.stdin?.end();
			await Promise.race([exited, delay(this.exitTimeoutMs)]);
		}
		if (!this.exited) {
			this.killDebugger();
			await Promise.race([exited, delay(this.exitTimeoutMs)]);
		}
	}

	private killDebugger(): void {
		const child = this.child;
		if (child && !this.exited && child.exitCode == null) child.kill();
	}

	private stderrSuffix(): string {
		const tail = this.stderrTail.trim();
		return tail ? ` ${tail.slice(-512)}` : '';
	}
}

function delay(ms: number): Promise<void> {
	return new Promise(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
