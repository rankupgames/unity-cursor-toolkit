import { spawn, execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { readUnityProjectVersion } from './unityEditorLauncher';
import { PIPELINE_CATALOG_PAGE_SIZE, PIPELINE_COMMAND_REVIEWS } from './pipelineCommandPolicy';

export const UNITY_CLI_EXPECTED_VERSION = '1.0.0-beta.12';

export type UnityCliErrorCode = 'cli_not_found' | 'unsupported_binary' | 'version_mismatch'
	| 'invalid_arguments' | 'invalid_project' | 'tests_failed' | 'timed_out' | 'cancelled' | 'missing_editor' | 'ambiguous_editor' | 'missing_module' | 'project_locked'
	| 'authentication_failed' | 'compile_failed' | 'build_failed' | 'operation_failed' | 'unknown_exit' | 'invalid_output' | 'policy_refused' | 'spawn_failed' | 'cleanup_failed';

export interface UnityCliError {
	code: UnityCliErrorCode;
	message: string;
	recovery: string;
	nativeCode?: string;
	editorVersion?: string;
	moduleId?: string;
	expectedVersion?: string;
	foundVersion?: string;
	outputExcerpt?: string;
	terminationReason?: 'timed_out' | 'cancelled';
}

interface UnityCliOutput {
	binaryPath?: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

export type UnityCliResult<T = unknown> = UnityCliOutput & (
	{ ok: true; data: T; warnings: string[] } | { ok: false; error: UnityCliError }
);

export interface UnityCliInvocationOptions {
	timeoutMs: number;
	signal?: AbortSignal;
	cwd?: string;
	readOnly?: boolean;
}

const BUILD_SUPPORT_MODULES = {
	Android: 'android',
	iOS: 'ios',
	WebGL: 'webgl',
	tvOS: 'appletv',
	VisionOS: 'visionos',
	WSAPlayer: 'universal-windows-platform'
} as const;

export interface UnityCliBuildRequest {
	projectPath: string;
	target: keyof typeof BUILD_SUPPORT_MODULES;
	outputPath: string;
	executeMethod?: string;
}

const OUTPUT_LIMIT = 1024 * 1024;
const CLEANUP_TIMEOUT_MS = 2000;
const EMPTY_OUTPUT: UnityCliOutput = { exitCode: null, signal: null, stdout: '', stderr: '' };

function failure(code: UnityCliErrorCode, message: string, recovery: string, output: UnityCliOutput = EMPTY_OUTPUT): Extract<UnityCliResult<never>, { ok: false }> {
	return { binaryPath: output.binaryPath, exitCode: output.exitCode, signal: output.signal, stdout: output.stdout, stderr: output.stderr, ok: false, error: { code, message, recovery } };
}

/**
 * Terminates the process tree rooted at a child this process spawned. POSIX callers must spawn with
 * `detached: true` so the child leads its own process group. Returns false when delivery fails.
 */
export async function terminateOwnedProcessTree(pid: number, env: NodeJS.ProcessEnv): Promise<boolean> {
	if (process.platform === 'win32') {
		const systemRoot = env.SystemRoot || env.SYSTEMROOT;
		if (!systemRoot) { return false; }
		return new Promise<boolean>(done => execFile(path.join(systemRoot, 'System32', 'taskkill.exe'),
			['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: CLEANUP_TIMEOUT_MS }, error => done(!error)));
	}
	const signalGroup = (signal: NodeJS.Signals): boolean => {
		try { process.kill(-pid, signal); return true; } catch (error) {
			return (error as NodeJS.ErrnoException).code === 'ESRCH';
		}
	};
	if (!signalGroup('SIGTERM')) { return false; }
	await new Promise(done => setTimeout(done, 250));
	return signalGroup('SIGKILL');
}

function resolveBinary(configuredPath: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
	const override = configuredPath?.trim() || env.UNITY_CURSOR_TOOLKIT_UNITY_CLI_PATH?.trim();
	const candidates = override ? [override] : (env.PATH || env.Path || '').split(path.delimiter)
		.filter(Boolean).map(directory => path.join(directory, process.platform === 'win32' ? 'unity.exe' : 'unity'));
	const found = candidates.find(candidate => {
		try {
			if (!fs.statSync(candidate).isFile()) { return false; }
			fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
			return true;
		} catch { return false; }
	});
	return found ? path.resolve(found) : undefined;
}

interface UnityCliEnvelope {
	success?: unknown;
	command?: unknown;
	data?: unknown;
	errors?: unknown;
	warnings?: unknown;
}

function parseBuildResult(stdout: string): UnityCliEnvelope | undefined {
	const lines = stdout.trimEnd().split(/\r?\n/);
	const terminal = JSON.parse(lines.pop()!);
	if (terminal?.type !== 'result') { return undefined; }
	for (const line of lines) {
		const progress = JSON.parse(line);
		if (progress?.type !== 'progress' || !Number.isFinite(progress.pct) || typeof progress.msg !== 'string') {
			return undefined;
		}
	}
	return terminal;
}

function parseOutput(output: UnityCliOutput, command: string, truncated: boolean, format: 'json' | 'ndjson', authStatus: boolean): UnityCliResult {
	if (output.exitCode === 130 || output.exitCode === 143) {
		return failure('cancelled', 'Unity CLI was interrupted (exit ' + output.exitCode + ').', 'Retry the diagnostic when ready.', output);
	}
	let envelope: UnityCliEnvelope | undefined;
	try { envelope = format === 'ndjson' ? parseBuildResult(output.stdout) : JSON.parse(output.stdout); } catch { /* The envelope is incomplete. */ }
	const errors = envelope?.errors;
	const warnings = envelope?.warnings;
	const valid = !truncated && envelope != null && typeof envelope === 'object'
		&& typeof envelope.success === 'boolean' && typeof envelope.command === 'string'
		&& Object.prototype.hasOwnProperty.call(envelope, 'data')
		&& Array.isArray(errors) && errors.every(error => error != null && typeof error === 'object'
			&& typeof error.code === 'string' && typeof error.message === 'string')
		&& Array.isArray(warnings) && warnings.every(warning => typeof warning === 'string');
	const documentedExit = output.exitCode !== null && [0, 1, 2, 3, 4, 6, 7, 8].includes(output.exitCode);
	const matchesCommand = envelope?.command === command;
	const signedOut = authStatus && output.exitCode === 3 && envelope?.success === true
		&& (envelope.data as { loggedIn?: unknown } | null)?.loggedIn === false;
	if (!envelope || !valid || (documentedExit && (!matchesCommand || (envelope.success === true
		? (!signedOut && output.exitCode !== 0) || (errors as unknown[]).length !== 0
		: output.exitCode === 0 || (errors as unknown[]).length === 0)))) {
		const result = failure('invalid_output', 'Unity CLI did not return one complete JSON result.', 'Keep the CLI version pinned and inspect the command output.', output);
		result.error.outputExcerpt = output.stdout.slice(0, 500);
		return result;
	}
	// Documented CLI exits; undocumented numeric codes must not collapse into an operation failure.
	if (!documentedExit) {
		const result = failure('unknown_exit', 'Unity CLI returned an undocumented exit: ' + (output.exitCode ?? output.signal ?? 'unknown') + '.', 'Inspect the pinned CLI output; do not retry as a classified operation failure.', output);
		if (matchesCommand && envelope.success === false) { result.error.nativeCode = (errors as { code: string }[])[0]?.code; }
		return result;
	}
	const native = (errors as { code: string; message: string }[])[0];
	if (output.exitCode === 3) {
		const result = failure('authentication_failed', signedOut ? 'Unity CLI is signed out.' : native.message,
			'Sign in to Unity with an account that can access this operation, then retry.', output);
		if (native) { result.error.nativeCode = native.code; }
		return result;
	}
	if (envelope.success === true) {
		return { ...output, ok: true, data: envelope.data, warnings: warnings as string[] };
	}
	if (command === 'build' && output.exitCode === 6 && native.code === 'BUILD_FAILED') {
		const result = failure('build_failed', native.message, 'Inspect the Editor build log, fix the build errors, and retry.', output);
		result.error.nativeCode = native.code;
		return result;
	}
	const runTimedOut = command === 'run' && output.exitCode === 6 && native.code === 'COMMAND_FAILED'
		&& /^Unity process timed out after [1-9]\d* seconds\. Terminating\.$/.test(native.message);
	const code: UnityCliErrorCode = native.code === 'INVALID_COMMAND_ARGS' ? 'invalid_arguments'
		: native.code === 'TESTS_FAILED' ? 'tests_failed'
		: native.code === 'TEST_TIMED_OUT' || runTimedOut ? 'timed_out' : 'operation_failed';
	const result = failure(code, native.message, code === 'invalid_arguments' ? 'Check the arguments against the pinned CLI help.'
		: code === 'tests_failed' ? 'Inspect the test results and fix the failing tests.'
		: code === 'timed_out' ? 'Inspect the Editor log before retrying with a longer deadline.'
		: 'Inspect the CLI diagnostic and Editor log; do not substitute another Editor.', output);
	if (!result.ok) {
		result.error.nativeCode = native.code;
		// These local diagnoses use the recorded messages; the CLI still reports COMMAND_FAILED.
		const missingEditor = native.code === 'COMMAND_FAILED' && /^Editor ([^\s]+)(?: \([^)]+\))? is not installed\. /.exec(native.message);
		if (missingEditor) {
			result.error.code = 'missing_editor';
			result.error.editorVersion = missingEditor[1];
			result.error.recovery = 'Install the declared Editor ' + missingEditor[1] + ' with the required modules, then retry.';
		} else if (native.code === 'COMMAND_FAILED' && /^The project at ".+" is already open in a running Editor \(PID \d+\)\. /.test(native.message)) {
			result.error.code = 'project_locked';
			result.error.recovery = 'Close the project normally in the running Editor, then retry.';
		} else if (command === 'run' && output.exitCode === 6 && native.code === 'COMMAND_FAILED'
			&& native.message === 'Unity process exited with code 1.'
			&& /^Aborting batchmode due to failure:\r?\nScripts have compiler errors\.\r?$/m.test(output.stderr)) {
			result.error.code = 'compile_failed';
			result.error.message = 'Unity scripts failed to compile.';
			result.error.recovery = 'Fix the C# compiler errors in the Editor log, then retry.';
		}
	}
	return result;
}

function parsePipelineOutput(output: UnityCliOutput, truncated: boolean, commandId?: string): UnityCliResult {
	if (truncated) { return failure('invalid_output', 'Pipeline output exceeded the transport bound.', 'Reduce the output size and retry.', output); }
	// The pinned CLI emits no JSON when these SDK handlers write zero selection records.
	if (output.exitCode === 0 && !output.stdout.trim() && !output.stderr.trim()
		&& (commandId === 'gameobject.get_selection' || commandId === 'gameobject.set_selection')) {
		return { ...output, ok: true, data: [], warnings: [] };
	}
	try {
		const value: unknown = JSON.parse(output.stdout);
		if (value && typeof value === 'object') {
			if ('success' in value) { return parseOutput(output, 'command', false, 'json', false); }
			if (output.exitCode === 0) {
				// A single SDK selection record is emitted as an object rather than an array.
				const data = commandId === 'gameobject.get_selection' && 'active' in value && typeof value.active === 'boolean' ? [value] : value;
				return { ...output, ok: true, data, warnings: [] };
			}
		}
	} catch { /* Native command failures can return a nonzero exit with no JSON. */ }
	return output.exitCode === 0
		? failure('invalid_output', 'Pipeline returned an invalid JSON result.', 'Check the exact CLI and Pipeline version.', output)
		: failure('operation_failed', 'The Pipeline command returned a failure.', 'Inspect the selected Editor and the reviewed command arguments.', output);
}

/** Shell-free CLI transport. No Editor discovery, installation, or backend fallback. */
export class UnityCliAdapter {
	constructor(private readonly configuredPath?: string, private readonly env: NodeJS.ProcessEnv = process.env) {}

	public async probe(options: UnityCliInvocationOptions, expectedVersion = UNITY_CLI_EXPECTED_VERSION): Promise<UnityCliResult<{ version: string; expectedVersion: string }>> {
		const result = await this.invoke('version', [], options);
		if (!result.ok) { return result; }
		const version = (result.data as { version?: unknown } | null)?.version;
		if (typeof version !== 'string' || version.length === 0) {
			return failure('invalid_output', 'Unity CLI version data is missing.', 'Check the pinned CLI installation.', result);
		}
		if (version !== expectedVersion) {
			return { ...failure('version_mismatch', '', '', result), error: {
				code: 'version_mismatch', message: 'Expected Unity CLI ' + expectedVersion + '; found ' + version + '.',
				recovery: 'Select the pinned CLI binary; no automatic install or upgrade is performed.',
				expectedVersion, foundVersion: version
			} };
		}
		return { ...result, data: { version, expectedVersion } };
	}

	public async build(request: UnityCliBuildRequest, options: UnityCliInvocationOptions): Promise<UnityCliResult> {
		if (options.readOnly !== false) {
			return failure('policy_refused', 'Read-only CLI policy refused the build.', 'Start the build from an approved writable invocation.');
		}
		if (options.signal?.aborted) {
			return failure('cancelled', 'Unity CLI build was cancelled before preflight.', 'Retry the build when ready.');
		}
		const moduleId = request && BUILD_SUPPORT_MODULES[request.target];
		if (typeof moduleId !== 'string' || typeof request.projectPath !== 'string' || typeof request.outputPath !== 'string'
			|| !path.isAbsolute(request.projectPath) || !path.isAbsolute(request.outputPath)
			|| request.projectPath.includes('\0') || request.outputPath.includes('\0')
			|| (request.executeMethod !== undefined && (typeof request.executeMethod !== 'string' || !request.executeMethod.trim()
				|| request.executeMethod.startsWith('-') || request.executeMethod.includes('\0')))) {
			return failure('invalid_arguments', 'The CLI build request is invalid.', 'Set a supported build target, absolute project and output paths, and an optional C# method name.');
		}
		if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2_147_483_647) {
			return failure('invalid_arguments', 'A positive bounded CLI deadline is required.', 'Provide timeoutMs for this build.');
		}
		const deadline = Date.now() + options.timeoutMs;
		const invoke = async (command: string, args: readonly string[]): Promise<UnityCliResult> => {
			const timeoutMs = deadline - Date.now();
			if (timeoutMs <= 0) {
				return failure('timed_out', 'The Unity CLI build deadline expired during preflight.', 'Retry with enough time to check the Editor and its modules.');
			}
			return this.invoke(command, args, { ...options, timeoutMs });
		};
		const editorVersion = readUnityProjectVersion(request.projectPath);
		if (!editorVersion) {
			return failure('invalid_project', 'The Unity project has no valid Editor version.', 'Check ProjectSettings/ProjectVersion.txt before building.');
		}
		const version = await this.probe(options);
		if (!version.ok) { return version; }

		const installed = await invoke('editors', ['-i']);
		if (!installed.ok) { return installed; }
		if (!Array.isArray(installed.data)) {
			return failure('invalid_output', 'The CLI did not return an installed Editor list.', 'Check the pinned CLI Editor inventory.', installed);
		}
		const editors = installed.data.filter(editor => editor?.version === editorVersion);
		if (editors.length > 1) {
			const result = failure('ambiguous_editor', 'Multiple Editor installations match Unity ' + editorVersion + '.', 'Correct the duplicate entries in unity editors -i before building.', installed);
			result.error.editorVersion = editorVersion;
			return result;
		}
		const editorPath = editors[0]?.location;
		if (typeof editorPath !== 'string' || !path.isAbsolute(editorPath) || editorPath.includes('\0')) {
			const result = failure('missing_editor', 'The exact Editor for Unity ' + editorVersion + ' is unavailable.', 'Install or repair Unity ' + editorVersion + ' before building.', installed);
			result.error.editorVersion = editorVersion;
			return result;
		}

		let editorFile: fs.Stats | undefined;
		try { editorFile = fs.statSync(editorPath, { throwIfNoEntry: false }); } catch {
			return failure('invalid_output', 'The selected Editor executable could not be inspected.', 'Check access to the exact installed Editor before retrying.', installed);
		}
		if (!editorFile?.isFile()) {
			const result = failure('missing_editor', 'The exact Editor executable for Unity ' + editorVersion + ' is missing.', 'Repair Unity ' + editorVersion + ' before building.', installed);
			result.error.editorVersion = editorVersion;
			return result;
		}

		const inventory = await invoke('editors', ['module', 'list', editorVersion]);
		if (!inventory.ok) { return inventory; }
		const modules = Array.isArray(inventory.data) ? inventory.data.filter(module => module?.id === moduleId) : [];
		const module = modules[0];
		if (modules.length !== 1 || typeof module.name !== 'string' || !module.name.trim()
			|| (module.status !== 'Installed' && module.status !== 'Available')) {
			return failure('invalid_output', 'The CLI did not verify the module ' + moduleId + ' for Unity ' + editorVersion + '.', 'Check the selected Editor module inventory.', inventory);
		}
		if (module.status === 'Available') {
			const moduleDescription = module.name + ' for Unity ' + editorVersion;
			const result = failure('missing_module', moduleDescription + ' is missing.', 'Install ' + moduleDescription + ' in Unity Hub before building.', inventory);
			result.error.editorVersion = editorVersion;
			result.error.moduleId = moduleId;
			return result;
		}
		if (readUnityProjectVersion(request.projectPath) !== editorVersion) {
			return failure('invalid_project', 'The project Editor version changed during the build preflight.', 'Review ProjectSettings/ProjectVersion.txt and retry.');
		}
		const args = [request.projectPath, '--target', request.target, '--editor-path', editorPath, '--output-path', request.outputPath];
		if (request.executeMethod) { args.push('--execute-method', request.executeMethod); }
		return invoke('build', [...args, '--no-tail']);
	}

	public async invoke(command: string, args: readonly string[], options: UnityCliInvocationOptions): Promise<UnityCliResult> {
		if (!command || command.includes('\0') || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
			return failure('invalid_arguments', 'CLI command and arguments must be valid strings.', 'Remove invalid argument characters.');
		}
		if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
			return failure('invalid_arguments', 'A positive CLI deadline is required.', 'Provide timeoutMs for this invocation.');
		}
		if (options.signal?.aborted) {
			return failure('cancelled', 'Unity CLI invocation was cancelled before starting.', 'Retry the diagnostic when ready.');
		}
		const transportArgs = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--'));
		if (transportArgs.some(arg => /^--(?:format|non-interactive|no-banner|no-log-proxy)(?:=|$)/.test(arg))) {
			return failure('invalid_arguments', 'CLI transport flags are managed by the adapter.', 'Remove format and interaction overrides.');
		}
		// Unstreamed builds use NDJSON so Editor log text cannot mix with the result.
		const format = command === 'build' && transportArgs.includes('--no-tail') ? 'ndjson' : 'json';
		const authStatus = command === 'auth' && args.length === 1 && args[0] === 'status';
		const pipelineVersions = command === 'pipeline' && args.length === 1 && args[0] === 'list-versions';
		const pipelineList = command === 'list' && args.length === 2 && args[0] === '--project-path' && args[1].length > 0;
		const pipelineTarget = command === 'command' && args[0] === '--pid' && /^[1-9]\d{0,9}$/.test(args[1] ?? '');
		const pipelineCatalog = pipelineTarget && args.length === 8 && args[2] === '--detail' && args[3] === 'full'
			&& args[4] === '--limit' && args[5] === String(PIPELINE_CATALOG_PAGE_SIZE) && args[6] === '--offset' && /^\d{1,3}$/.test(args[7]);
		const pipelineReview = pipelineTarget && args[2] === '--timeout' && /^[1-9]\d{0,2}$/.test(args[3] ?? '') ? PIPELINE_COMMAND_REVIEWS.get(args[4]) : undefined;
		const pipelineRead = pipelineReview?.classification === 'read_only' && (args.length === 5 && args[4] !== 'asset.read_text'
			|| args.length === 9 && args[4] === 'asset.read_text' && args[5] === '--path' && args[6].startsWith('Assets/')
			&& args[7] === '--max-bytes' && /^[1-9]\d{0,4}$/.test(args[8]));
		if (command === 'command' && !pipelineCatalog && !pipelineReview?.parameters) {
			return failure('policy_refused', 'Pipeline command is outside the reviewed transport.', 'Use the Toolkit Pipeline catalog and a reviewed command.');
		}
		const diagnostic = pipelineList || pipelineCatalog || pipelineRead || pipelineVersions || (['version', 'doctor'].includes(command) && args.length === 0)
			|| (command === 'status' && (args.length === 0 || (args.length === 2 && ['--project-path', '--project', '-p'].includes(args[0]) && args[1].length > 0)));
		if (options.readOnly !== false && !diagnostic) {
			return failure('policy_refused', 'Read-only CLI policy refused this invocation.', 'Use an approved diagnostic command and arguments.');
		}
		const binaryPath = resolveBinary(this.configuredPath, this.env);
		if (!binaryPath) {
			return failure('cli_not_found', 'Unity CLI binary was not found.', 'Set unityCursorToolkit.unityCli.path, UNITY_CURSOR_TOOLKIT_UNITY_CLI_PATH, or PATH.');
		}
		if (process.platform === 'win32' && !/\.exe$/i.test(binaryPath)) {
			return failure('unsupported_binary', 'Unity CLI requires a native executable on Windows.', 'Select unity.exe; shell wrappers are not used.');
		}
		let responseCommand = command;
		if (command === 'editors' && args[0] === 'module' && args[1] === 'list') {
			responseCommand = 'editor-modules';
		} else if (command === 'pipeline' && ['list-versions', 'install', 'list'].includes(args[0])) {
			responseCommand = 'pipeline ' + args[0];
		}
		return new Promise<UnityCliResult>(resolve => {
			let stdout = '', stderr = '', truncated = false, finished = false, stopping = false, exited = false, closed = false;
			let exitCode: number | null = null, signal: NodeJS.Signals | null = null;
			let closeResolve: () => void;
			const closePromise = new Promise<void>(done => { closeResolve = done; });
			const output = (): UnityCliOutput => ({ binaryPath, stdout, stderr, exitCode, signal });
			const finish = (result: UnityCliResult): void => {
				if (finished) { return; }
				finished = true;
				clearTimeout(deadline);
				options.signal?.removeEventListener('abort', cancel);
				resolve(result);
			};
			let child: ReturnType<typeof spawn>;
			try { child = spawn(binaryPath, [command, '--format', format, '--non-interactive', '--no-banner', '--no-log-proxy', ...args], {
				cwd: options.cwd, env: this.env, shell: false, windowsHide: true,
				detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
			}); } catch (error) {
				resolve(failure('spawn_failed', 'Unity CLI could not start: ' + (error as Error).message, 'Check the configured executable and permissions.', output()));
				return;
			}
			const waitForClose = (): Promise<boolean> => closed ? Promise.resolve(true) : new Promise(done => {
				const timer = setTimeout(() => done(false), CLEANUP_TIMEOUT_MS);
				void closePromise.then(() => { clearTimeout(timer); done(true); });
			});
			const stop = async (reason: 'cancelled' | 'timed_out'): Promise<void> => {
				if (finished || stopping) { return; }
				stopping = true;
				const terminated = !child.pid || (process.platform === 'win32' && exited)
					? closed
					: await terminateOwnedProcessTree(child.pid, this.env) && await waitForClose();
				const result = terminated
					? failure(reason, reason === 'timed_out' ? 'Unity CLI exceeded the caller deadline; its owned process tree was terminated.'
						: 'Unity CLI was cancelled; its owned process tree was terminated.', 'Inspect partial artifacts before retrying.', output())
					: failure('cleanup_failed', 'Unity CLI ' + reason + '; owned-process termination could not be confirmed.',
						'Inspect the owned CLI process before retrying. User Editor processes were not targeted.', output());
				if (!result.ok) { result.error.terminationReason = reason; }
				finish(result);
			};
			const cancel = (): void => { void stop('cancelled'); };
			const deadline = setTimeout(() => { void stop('timed_out'); }, options.timeoutMs);
			options.signal?.addEventListener('abort', cancel, { once: true });
			const collect = (stream: 'stdout' | 'stderr', chunk: string): void => {
				const current = stream === 'stdout' ? stdout : stderr;
				if (current.length + chunk.length > OUTPUT_LIMIT) { truncated = true; }
				const text = (current + chunk).slice(0, OUTPUT_LIMIT);
				if (stream === 'stdout') { stdout = text; } else { stderr = text; }
			};
			child.stdout?.setEncoding('utf8');
			child.stderr?.setEncoding('utf8');
			child.stdout?.on('data', (chunk: string) => collect('stdout', chunk));
			child.stderr?.on('data', (chunk: string) => collect('stderr', chunk));
			child.once('error', error => finish(failure('spawn_failed', 'Unity CLI could not start: ' + error.message, 'Check the configured executable and permissions.', output())));
			child.once('exit', (code, exitSignal) => { exited = true; exitCode = code; signal = exitSignal; });
			child.once('close', (code, exitSignal) => {
				closed = true; exitCode = code; signal = exitSignal; closeResolve();
				if (!stopping) { finish(command === 'command' ? parsePipelineOutput(output(), truncated, pipelineReview ? args[4] : undefined) : parseOutput(output(), responseCommand, truncated, format, authStatus)); }
			});
		});
	}
}
