// Private RUG-526 experiment. No toolkit adapter or user project is loaded.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
// Pinned debugger candidates. netcoredbg stays the default; dncdbg is an opt-in alternate.
const DEBUGGERS = {
	netcoredbg: { release: '3.2.0-1092', source: '9744e1f051866215611b8440c638042aa2aa2f72', archive: 'netcoredbg-win64.zip',
		sha256: '3c410a45fa502415203a94fcb88654af65bf8e3dac158a5527a722e7a6b9274a', executable: 'unpacked/netcoredbg/netcoredbg.exe',
		notices: ['LICENSE'], logArgument: '--engineLogging=' },
	dncdbg: { release: 'v1.3.0', source: '7b4e1600b1f20aaff71c0f204a2ccafec8766f7b', archive: 'dncdbg-1.3.0-windows-x64.zip',
		sha256: '6da4486a2a7922e0a696d370e1bb0cb639281c87119f457d542d9d145efc4ae3', executable: 'unpacked/dncdbg/dncdbg.exe',
		executableSha256: 'e71d96b3a52911afe59f6d0bf5c1d9f55940e09969913d2eb3bf3c28ddce1e3a',
		dbgshimSha256: '6dc6b7e2cc48be6cc0b88c3c58373d62f331f985f59ddc3b32494e5a53013bdb',
		notices: ['LICENSE', 'THIRD-PARTY-NOTICES.md'], logArgument: '--log=',
		env: { DNCDBG_STARTUP_TIMEOUT: '60000', DNCDBG_DAP_REQUEST_TIMEOUT: '60000' }, attachTimeoutMs: 65000 }
};
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const REVIEWED_EDITORS = new Map([
	['7000.0.0a7', '581996e1a8f7'],
	['7000.0.0a16', '0745a91df592'],
	['7000.0.0a23', '44b2333ec962']
]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function argument(name) { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; }
async function until(probe, milliseconds, label) {
	const deadline = Date.now() + milliseconds;
	while (Date.now() < deadline) { const result = probe(); if (result) return result; await sleep(50); }
	throw new Error(label + ' timed out after ' + milliseconds + 'ms.');
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } }
function launch(executable, args, env, cwd, logFile) {
	const output = fs.openSync(logFile, 'a');
	const child = spawn(executable, args, { env, cwd, windowsHide: true, stdio: ['ignore', output, output] });
	fs.closeSync(output);
	const record = { child, command: { executable, args, cwd }, exited: false };
	child.once('error', error => { record.error = error.message; record.exited = true; });
	child.once('exit', (code, signal) => { record.exited = true; record.code = code; record.signal = signal; });
	return record;
}
class Dap {
	constructor(executable, { logArgument, env, attachTimeoutMs = 30000 }, cwd, engineLog, adapterTarget, verifyTarget) {
		this.deadline = Date.now() + 60000 + attachTimeoutMs;
		this.messages = []; this.pending = new Map(); this.seq = 0; this.buffer = Buffer.alloc(0); this.stderr = '';
		if (adapterTarget) {
			const { CoreClrDebugSession } = require('../../unity-cursor-toolkit/out/debug/coreclrDebugSession');
			this.adapter = new CoreClrDebugSession(adapterTarget, async () => executable, {
				verifyTarget,
				spawn: (command, args, options) => {
					this.child = spawn(command, args, options);
					this.trackExit();
					return this.child;
				}
			});
			this.adapter.onDidSendMessage(message => this.receiveMessage(message));
			return;
		}
		this.child = spawn(executable, ['--interpreter=vscode', logArgument + engineLog],
			{ cwd, env: { ...process.env, ...env }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
		this.child.stdin.on('error', error => this.finish(error.message));
		this.child.stdout.on('data', data => this.receive(data));
		this.trackExit();
	}
	trackExit() {
		this.child.stderr.on('data', data => { this.stderr += data.toString(); });
		this.child.once('error', error => this.finish(error.message));
		this.child.once('exit', (code, signal) => { this.exit = { code, signal }; this.finish('Debugger exited.'); });
	}
	close() {
		if (this.adapter) this.adapter.dispose();
		else this.child.stdin.end();
	}
	finish(message) {
		for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
		this.pending.clear();
	}
	receive(data) {
		this.buffer = Buffer.concat([this.buffer, data]);
		for (;;) {
			const headerEnd = this.buffer.indexOf('\r\n\r\n');
			if (headerEnd < 0) return;
			const match = /Content-Length:\s*(\d+)/i.exec(this.buffer.subarray(0, headerEnd).toString());
			if (!match) { this.finish('Invalid DAP header.'); return; }
			const length = Number(match[1]);
			if (this.buffer.length < headerEnd + 4 + length) return;
			let message;
			try { message = JSON.parse(this.buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString()); }
			catch (error) { this.finish('Invalid DAP JSON: ' + error.message); return; }
			this.buffer = this.buffer.subarray(headerEnd + 4 + length);
			this.receiveMessage(message);
		}
	}
	receiveMessage(message) {
		this.messages.push({ at: new Date().toISOString(), direction: 'receive', message });
		if (message.type !== 'response') return;
		const pending = this.pending.get(message.request_seq);
		if (!pending) return;
		this.pending.delete(message.request_seq); clearTimeout(pending.timer);
		if (message.success) pending.resolve(message); else pending.reject(new Error(message.command + ': ' + message.message));
	}
	request(command, args = {}, milliseconds = 10000) {
		milliseconds = Math.min(milliseconds, this.deadline - Date.now());
		if (milliseconds <= 0) return Promise.reject(new Error('DAP execution exceeded its deadline.'));
		const message = { seq: ++this.seq, type: 'request', command, arguments: args };
		this.messages.push({ at: new Date().toISOString(), direction: 'send', message });
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(message.seq); reject(new Error(command + ' response timed out.')); }, milliseconds);
			this.pending.set(message.seq, { resolve, reject, timer });
			if (this.adapter) {
				this.adapter.handleMessage(message);
				return;
			}
			const body = Buffer.from(JSON.stringify(message));
			this.child.stdin.write('Content-Length: ' + body.length + '\r\n\r\n');
			this.child.stdin.write(body);
		});
	}
	event(name, after, predicate = () => true, timeout = 10000) {
		return until(() => this.messages.slice(after).find(item => item.direction === 'receive'
			&& item.message.type === 'event' && item.message.event === name && predicate(item.message.body))?.message, Math.min(timeout, this.deadline - Date.now()), name);
	}
	async frame(threadId) {
		const response = await this.request('stackTrace', { threadId, startFrame: 0, levels: 10 });
		const frame = response.body.stackFrames[0];
		if (!frame) throw new Error('Stopped thread has no managed frame.');
		return frame;
	}
	async locals(frameId) {
		const response = await this.request('scopes', { frameId });
		const values = [];
		for (const scope of response.body.scopes) {
			if (!scope.expensive) {
				const variables = await this.request('variables', { variablesReference: scope.variablesReference });
				values.push(...variables.body.variables);
			}
		}
		return values;
	}
	async step(command, threadId) {
		const after = this.messages.length;
		await this.request(command, { threadId });
		const stopped = await this.event('stopped', after, body => body.reason === 'step');
		return this.frame(stopped.body.threadId);
	}
}
async function attempt(mode, executable, args, fixture, debuggerPath, debugger_, results, { observeLateAttach, waitAtStartup, toolkitAdapter } = {}) {
	const evidence = path.join(fixture, mode + '.state.json');
	const logFile = path.join(fixture, mode + '.log');
	const commandLog = path.join(fixture, mode + '.stdout.log');
	const target = launch(executable, args.concat(['-logFile', logFile]),
		{ ...process.env, UCT_DEBUG_EVIDENCE: evidence }, fixture, commandLog);
	results.push({ mode, pid: target.child.pid, command: target.command, tests: { attach: false, breakpoint: false, stepOver: false, stepIn: false, stepOut: false, locals: false, detach: false } });
	const result = results[results.length - 1];
	console.log(JSON.stringify({ mode, pid: target.child.pid, fixture }));
	const readRuntime = async () => {
		const runtime = await until(() => {
			if (target.exited) throw new Error('Target exited before fixture startup: ' + target.code + ' ' + target.error);
			return readJson(evidence);
		}, mode === 'editor' ? 300000 : 180000, mode + ' startup');
		if (runtime.pid !== target.child.pid || !runtime.coreLibrary.startsWith('System.Private.CoreLib,')
			|| runtime.version !== argument('--version') || runtime.architecture !== 'x64') {
			throw new Error('Target runtime identity does not match the selected CoreCLR x64 Editor/player.');
		}
		return runtime;
	};
	let dap;
	try {
		if (waitAtStartup) {
			const marker = 'You can attach a managed debugger now if you want. PID: ' + target.child.pid;
			result.startupAttachPhase = await until(() => {
				if (target.exited) throw new Error('Target exited before reporting its debugger wait: ' + target.code);
				if (readJson(evidence)) throw new Error('Fixture started before the debugger wait was observed.');
				const editorLog = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
				if (editorLog.includes(marker) || (fs.existsSync(commandLog) && fs.readFileSync(commandLog, 'utf8').includes(marker))) {
					return 'owned-pid-wait-marker';
				}
				// This alpha can pause after CoreCLR initializes without logging the PID marker.
				return editorLog.includes('Initialize CoreCLR') && editorLog.includes('Initialized ClrProfiler')
					&& !editorLog.includes('CodeReloadManager initialized') ? 'coreclr-initialized-before-code-reload' : false;
			}, 180000, 'owned Editor debugger wait');
		} else {
			result.runtime = await readRuntime();
		}
		let adapterTarget, verifyTarget;
		if (toolkitAdapter) {
			if (mode === 'editor') {
				adapterTarget = { processId: target.child.pid, projectPath: fixture };
			} else {
				const { resolveCoreClrPlayerTarget, verifyCoreClrPlayerTarget } = require('../../unity-cursor-toolkit/out/debug/coreclrPlayerTarget');
				const verifiedPlayer = await resolveCoreClrPlayerTarget([executable], { processId: target.child.pid });
				result.playerTarget = verifiedPlayer;
				adapterTarget = { processId: verifiedPlayer.processId };
				verifyTarget = () => verifyCoreClrPlayerTarget(verifiedPlayer);
			}
		}
		dap = new Dap(debuggerPath, debugger_, fixture, path.join(fixture, mode + '.engine.log'), adapterTarget, verifyTarget);
		result.debuggerCommand = { executable: debuggerPath, args: toolkitAdapter ? ['--interpreter=vscode'] : ['--interpreter=vscode', debugger_.logArgument + '<engine.log>'], transport: 'stdio', tcpPorts: [], env: debugger_.env ?? null };
		const beforeInitialize = dap.messages.length;
		await dap.request('initialize', { adapterID: 'uct-private-proof', linesStartAt1: true, columnsStartAt1: true, pathFormat: 'path' });
		await dap.event('initialized', beforeInitialize);
		const attached = dap.request('attach', adapterTarget ?? { processId: target.child.pid }, debugger_.attachTimeoutMs ?? 30000)
			.then(response => ({ response }), error => ({ error }));
		const sourcePath = path.join(fixture, 'Assets/ProbeTarget.cs');
		const breakpointLine = fs.readFileSync(sourcePath, 'utf8').split('\n').findIndex(line => line.includes('PROBE_BREAKPOINT')) + 1;
		const breakpointArgs = { source: { path: sourcePath }, breakpoints: [{ line: breakpointLine }] };
		const breakpoints = await dap.request('setBreakpoints', breakpointArgs);
		result.breakpointResponse = breakpoints.body;
		try {
			await dap.request('configurationDone');
		} catch (error) {
			if (!observeLateAttach || !/0x80004005/i.test(error.message)) throw error;
			const failedAt = Date.now();
			result.configurationDoneFailure = error.message;
			result.lateAttachChecks = [];
			for (const delay of [10000, 60000]) {
				await until(() => target.exited || dap.exit || Date.now() - failedAt >= delay,
					Math.max(0, failedAt + delay - Date.now()) + 2000, 'late attach observation');
				if (target.exited || dap.exit) break;
				const check = { elapsedMs: Date.now() - failedAt };
				result.lateAttachChecks.push(check);
				try { check.threadCount = (await dap.request('threads', {}, 5000)).body.threads.length; }
				catch (threadError) { check.threadsFailure = threadError.message; }
				try { check.breakpointResponse = (await dap.request('setBreakpoints', breakpointArgs, 5000)).body; }
				catch (breakpointError) { check.breakpointFailure = breakpointError.message; }
				if (check.threadCount > 0) break;
			}
			if (!result.lateAttachChecks.some(check => check.threadCount > 0)) throw error;
		}
		const attachOutcome = await attached;
		if (attachOutcome.error) throw attachOutcome.error;
		if (waitAtStartup) result.runtime = await readRuntime();
		result.tests.attach = true;
		const triggerAt = dap.messages.length;
		fs.writeFileSync(evidence + '.trigger', 'invoke fixture arithmetic');
		const stopped = await dap.event('stopped', triggerAt, body => body.reason === 'breakpoint');
		const threadId = stopped.body.threadId;
		result.breakpointFrame = await dap.frame(threadId);
		result.breakpointLocals = await dap.locals(result.breakpointFrame.id);
		result.tests.breakpoint = result.breakpointFrame.name.includes('Exercise') && result.breakpointFrame.line === breakpointLine;
		result.tests.locals = result.breakpointLocals.some(value => value.name === 'seed' && value.value === '7');
		result.stepOverFrame = await dap.step('next', threadId);
		result.stepOverLocals = await dap.locals(result.stepOverFrame.id);
		result.tests.stepOver = result.stepOverFrame.name.includes('Exercise')
			&& result.stepOverFrame.line > result.breakpointFrame.line
			&& result.stepOverLocals.some(value => value.name === 'value' && value.value === '10');
		result.callFrame = await dap.step('next', threadId);
		result.stepInFrame = await dap.step('stepIn', threadId);
		result.stepInLocals = await dap.locals(result.stepInFrame.id);
		result.tests.stepIn = result.stepInFrame.name.includes('.Add(')
			&& result.stepInLocals.some(value => value.name === 'input' && value.value === '20');
		result.stepOutFrame = await dap.step('stepOut', threadId);
		result.tests.stepOut = result.stepOutFrame.name.includes('Exercise');
		await dap.request('continue', { threadId });
		await until(() => readJson(evidence)?.phase === 'arithmeticComplete', 10000, 'arithmetic completion');
		const heartbeat = readJson(evidence).heartbeats;
		await dap.request('disconnect', { terminateDebuggee: false });
		result.detachedState = await until(() => {
			const state = readJson(evidence);
			return state && !state.debuggerAttached && state.heartbeats > heartbeat && state.result === 25 ? state : false;
		}, 10000, 'detach heartbeat');
		result.tests.detach = true;
	} catch (error) {
		result.failure = error.message;
	} finally {
		if (dap) {
			if (!result.tests.detach && !dap.exit) {
				dap.deadline = Date.now() + 10000; // Separate bounded detach cleanup after a failed execution deadline.
				try { await dap.request('disconnect', { terminateDebuggee: false }, 10000); result.cleanupDisconnectAccepted = true; }
				catch (error) { result.detachCleanupFailure = error.message; }
			}
			dap.close();
			try { if (dap.child) await until(() => dap.exit, 5000, 'debugger exit'); }
			catch (error) { result.debuggerExitFailure = error.message; dap.child.unref(); }
			result.debuggerExit = dap.exit;
			result.dap = dap.messages;
			result.debuggerStderr = dap.stderr;
		}
		fs.writeFileSync(evidence + '.stop', 'normal owned fixture exit requested');
		try { await until(() => target.exited, 15000, 'target normal exit'); }
		catch (error) {
			result.exitFailure = error.message;
			if (waitAtStartup && !target.exited && !readJson(evidence) && target.child.kill()) {
				result.ownedStartupTermination = true;
				try { await until(() => target.exited, 5000, 'owned startup process exit'); }
				catch (terminationError) { result.terminationFailure = terminationError.message; }
			}
			if (!target.exited) target.child.unref();
		}
		result.exit = { code: target.code, hexadecimal: Number.isInteger(target.code) ? '0x' + target.code.toString(16).toUpperCase() : null,
			signal: target.signal, exited: target.exited,
			normalExit: target.exited && target.signal === null && Number.isInteger(target.code) && target.code >= 0 && target.code <= 255 };
		result.behaviorEvidence = Object.fromEntries(Object.entries(result.tests).map(([name, passed]) =>
			[name, { passed, observation: passed ? 'Observed in raw DAP and fixture state.' : 'Not observed: ' + (result.failure || 'required source frame/primitive value/target heartbeat missing') }]));
		result.finalState = readJson(evidence);
		result.passed = ['attach', 'breakpoint', 'stepOver', 'stepIn', 'stepOut', 'locals', 'detach'].every(name => result.tests[name] === true)
			&& target.exited && target.code === 0 && target.signal === null && dap?.exit?.code === 0;
	}
	return target.exited && (!dap?.child || !!dap.exit);
}
async function main() {
	const unity = argument('--unity'), version = argument('--version'), debugRoot = argument('--debugger-root');
	const observeLateAttach = process.argv.includes('--observe-late-attach');
	const waitAtStartup = process.argv.includes('--startup-debugger-wait');
	const editorAdapter = process.argv.includes('--toolkit-editor-adapter');
	const toolkitAdapter = editorAdapter || process.argv.includes('--toolkit-adapter');
	const revision = REVIEWED_EDITORS.get(version);
	if (!unity || !fs.existsSync(unity) || !revision || !debugRoot) {
		throw new Error('Pass --unity <exact executable> --version <' + [...REVIEWED_EDITORS.keys()].join('|')
			+ '> --debugger-root <verified archive and extracted directory>.');
	}
	const metadata = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
		'(Get-Item -LiteralPath $env:UCT_DEBUG_UNITY_EXE).VersionInfo.ProductVersion'],
		{ env: { ...process.env, UCT_DEBUG_UNITY_EXE: unity }, encoding: 'utf8', windowsHide: true, timeout: 10000 });
	const productVersion = metadata.stdout?.trim();
	if (metadata.status !== 0 || productVersion !== version + '_' + revision || os.arch() !== 'x64') {
		throw new Error('Exact reviewed Unity revision or Windows x64 host identity does not match.');
	}
	const debuggerName = argument('--debugger') ?? 'netcoredbg';
	if (!Object.hasOwn(DEBUGGERS, debuggerName)) throw new Error('Pass --debugger <' + Object.keys(DEBUGGERS).join('|') + '>.');
	if (toolkitAdapter && (debuggerName !== 'dncdbg' || observeLateAttach || waitAtStartup)) {
		throw new Error('The toolkit adapter proof requires --debugger dncdbg and the standard attach scenario.');
	}
	if (toolkitAdapter) require.resolve('../../unity-cursor-toolkit/out/debug/coreclrDebugSession');
	if (toolkitAdapter && !editorAdapter) require.resolve('../../unity-cursor-toolkit/out/debug/coreclrPlayerTarget');
	const debugger_ = DEBUGGERS[debuggerName];
	if (sha256(path.join(debugRoot, debugger_.archive)) !== debugger_.sha256) throw new Error('Pinned archive checksum mismatch.');
	const debuggerPath = path.join(debugRoot, debugger_.executable);
	if (!fs.existsSync(debuggerPath) || !fs.readFileSync(path.join(debugRoot, 'LICENSE'), 'utf8').includes('MIT License')
		|| !debugger_.notices.every(notice => fs.existsSync(path.join(debugRoot, notice)))) {
		throw new Error('Verified debugger or retained MIT notices missing.');
	}
	if (debugger_.executableSha256 && sha256(debuggerPath) !== debugger_.executableSha256) throw new Error('Extracted debugger checksum mismatch.');
	if (debugger_.dbgshimSha256 && sha256(path.join(path.dirname(debuggerPath), 'dbgshim.dll')) !== debugger_.dbgshimSha256) {
		throw new Error('Extracted dbgshim.dll checksum mismatch.');
	}
	const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-coreclr-debug-'));
	const results = []; const processes = []; let cleanupAllowed = true;
	const buildLog = path.join(fixture, 'build.log'), buildResultPath = path.join(fixture, 'build.json');
	const observation = { observedAt: new Date().toISOString(), version, productVersion,
		acquisition: 'Exact Unity executable supplied by the caller.', revision,
		os: os.type() + ' ' + os.release(), arch: os.arch(), debugger: { name: debuggerName, release: debugger_.release, source: debugger_.source, sha256: debugger_.sha256, executableSha256: debugger_.executableSha256 ?? null },
		environment: Object.fromEntries(['DOTNET_EnableDiagnostics', 'COMPlus_EnableDiagnostics', 'DOTNET_EnableDiagnostics_Debugger', 'COMPlus_EnableDiagnostics_Debugger']
			.map(name => [name, process.env[name] ?? null])), overrides: ['UCT_DEBUG_EVIDENCE', 'UCT_DEBUG_BUILD_RESULT'],
		shipsDebugging: false, attempts: results };
	if (toolkitAdapter) observation.diagnostic = editorAdapter ? 'toolkit CoreCLR Editor debug session' : 'toolkit CoreCLR Editor and Player debug sessions';
	else if (waitAtStartup) observation.diagnostic = 'editor-only startup debugger wait';
	else if (observeLateAttach) observation.diagnostic = 'editor-only late attach observation';
	try {
		fs.mkdirSync(path.join(fixture, 'Assets/Editor'), { recursive: true });
		fs.mkdirSync(path.join(fixture, 'Packages')); fs.mkdirSync(path.join(fixture, 'ProjectSettings'));
		fs.writeFileSync(path.join(fixture, 'Packages/manifest.json'), '{"dependencies":{}}');
		fs.writeFileSync(path.join(fixture, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + version + '\n');
		fs.copyFileSync(path.join(__dirname, 'ProbeTarget.cs'), path.join(fixture, 'Assets/ProbeTarget.cs'));
		fs.writeFileSync(path.join(fixture, 'Assets/EditorProbe.cs'), '#if UNITY_EDITOR\n' + fs.readFileSync(path.join(__dirname, 'EditorProbe.cs'), 'utf8') + '\n#endif\n');
		const editorArgs = ['-batchmode', '-nographics', '-debugCodeOptimization', '-projectPath', fixture,
			'-executeMethod', 'UCTDebugProbe.EditorProbe.Run'];
		if (waitAtStartup) editorArgs.push('-wait-for-managed-debugger');
		cleanupAllowed = await attempt('editor', unity, editorArgs, fixture, debuggerPath, debugger_, results, { observeLateAttach, waitAtStartup, toolkitAdapter });
		if (!cleanupAllowed) throw new Error('Owned Editor still running; no player build launched.');
		if (observeLateAttach || waitAtStartup || editorAdapter) return;
		if (debuggerName === 'dncdbg' && !results[0].passed) return;
		const build = launch(unity, ['-batchmode', '-nographics', '-debugCodeOptimization', '-buildTarget', 'Win64', '-projectPath', fixture,
			'-executeMethod', 'UCTDebugProbe.EditorProbe.BuildPlayer', '-logFile', buildLog], { ...process.env, UCT_DEBUG_BUILD_RESULT: buildResultPath }, fixture, path.join(fixture, 'build.stdout.log'));
		processes.push(build); console.log(JSON.stringify({ mode: 'build', pid: build.child.pid, fixture }));
		await until(() => build.exited, 180000, 'player build');
		observation.build = { command: build.command, code: build.code, signal: build.signal, result: readJson(buildResultPath) };
		if (build.code !== 0 || observation.build.result?.result !== 'Succeeded' || observation.build.result.backend !== 'CoreCLR') {
			throw new Error('CoreCLR player build failed; no player attach attempted.');
		}
		cleanupAllowed = await attempt('player', path.join(fixture, 'Build/Probe.exe'), ['-batchmode', '-nographics'], fixture, debuggerPath, debugger_, results, { toolkitAdapter });
	} catch (error) {
		observation.failure = error.message;
	} finally {
		cleanupAllowed = cleanupAllowed && processes.every(item => item.exited);
		const sanitize = value => {
			for (const [location, label] of [[fixture, '<disposable-project>'], [debugRoot, '<debugger-root>'], [unity, '<unity-executable>'],
				[path.dirname(unity), '<unity-install>'], [os.homedir(), '<user-home>'], [os.hostname(), '<host-name>'],
				...Object.values(os.networkInterfaces()).flat().filter(item => item && !item.internal).map(item => [item.address, '<local-ip>'])]) {
				value = value.split(location).join(label).split(location.split(path.sep).join('/')).join(label);
			}
			return value.replace(/^\s*-hubSessionId\r?\n[^\r\n]*/gim, '<credential line omitted>')
				.split(/\r?\n/).map(line => /licensing|license|access.token|auth.token|serial.number|machine.?id|session.?id|correlation.?id|bearer|hardware.?id|user.?id|account.?id|^\s*(?:Id|Product|Type|Expiration):/i.test(line)
				? '<credential or licensing line omitted>' : line.trimEnd()).join('\n');
		};
		const clean = value => typeof value === 'string' ? sanitize(value) : Array.isArray(value) ? value.map(clean)
			: value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)])) : value;
		observation.passed = results.length === (editorAdapter ? 1 : 2) && results.every(result => result.passed) && cleanupAllowed;
		observation.recommendation = observation.passed ? (toolkitAdapter ? 'proceed: toolkit sessions verified against the controlled fixture.' : 'proceed: controlled Editor/player feasibility observed; this ships nothing and grants no permission to ship.')
			: 'stop: required Editor/player debugger behavior remains unproved; see observed failures. This ships nothing and grants no permission to ship.';
		const output = path.join(__dirname, 'results', 'unity7-' + debuggerName + '-' + observation.observedAt.replace(/[:.]/g, '-'));
		fs.mkdirSync(output, { recursive: true });
		fs.writeFileSync(path.join(output, 'observation.json'), JSON.stringify(clean(observation), null, 2) + '\n');
		for (const mode of ['editor', 'player']) {
			const attemptResult = results.find(item => item.mode === mode);
			if (attemptResult?.dap) fs.writeFileSync(path.join(output, mode + '.dap.jsonl'), attemptResult.dap.map(item => JSON.stringify(clean(item))).join('\n') + '\n');
		}
		for (const file of fs.readdirSync(fixture).filter(name => /\.(log|json)$/.test(name))) {
			if (file.endsWith('.state.json')) continue;
			fs.writeFileSync(path.join(output, file), sanitize(fs.readFileSync(path.join(fixture, file), 'utf8')));
		}
		console.log(JSON.stringify({ output, passed: observation.passed, recommendation: observation.recommendation, cleanupAllowed }));
		if (!cleanupAllowed) { console.error('Owned fixture may have a running process: ' + fixture); }
		if (!observation.passed) process.exitCode = 1;
	}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
