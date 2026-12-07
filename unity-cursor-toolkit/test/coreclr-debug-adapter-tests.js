'use strict';
// Issue #41: unity-coreclr adapter. Stubs the vscode host and the debugger process; no Unity or debugger runs.
const assert = require('assert');
const cp = require('child_process');
const Module = require('module');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

class StubEventEmitter {
	constructor() { this.listeners = new Set(); this.event = listener => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; }; }
	fire(value) { for (const listener of [...this.listeners]) listener(value); }
	dispose() { this.listeners.clear(); }
}
class DebugAdapterInlineImplementation { constructor(implementation) { this.implementation = implementation; } }
const vscodeStub = { EventEmitter: StubEventEmitter, DebugAdapterInlineImplementation };
const originalResolve = Module._resolveFilename;
const originalLoad = Module._load;
Module._resolveFilename = function (request, ...rest) { return request === 'vscode' ? request : originalResolve.call(this, request, ...rest); };
Module._load = function (request, ...rest) { return request === 'vscode' ? vscodeStub : originalLoad.call(this, request, ...rest); };

const out = path.join(__dirname, '..', 'out');
const { ConnectionManager } = require(path.join(out, 'core/connection'));
const { RuntimeCapabilityError } = require(path.join(out, 'core/runtimeCapabilities'));
const { CoreClrDebugSession, CoreClrDebugError, DNCDBG_ARGS, DNCDBG_ENV } = require(path.join(out, 'debug/coreclrDebugSession'));
const {
	CORECLR_DEBUG_TYPE, CoreClrDebugAdapterDescriptorFactory, resolveCoreClrAttachTarget, resolveCoreClrDebugConfiguration
} = require(path.join(out, 'debug/coreclrDebugAdapter'));

let passed = 0, failed = 0;
async function test(name, run) {
	try { await run(); passed++; console.log('PASS ' + name); }
	catch (error) { failed++; console.error('FAIL ' + name + ': ' + (error && error.stack || error)); }
}

const PROJECT = path.join(os.tmpdir(), 'uct-coreclr-bound-project');
const BOUND_PID = 2222, OTHER_EDITOR_PID = 1111;
const DEBUGGER = path.join(os.tmpdir(), 'uct-dncdbg', 'dncdbg.exe');
const coreclr = { isCoreCLR: true, hasDomainReload: false, source: 'handshake' };
const mono = { isCoreCLR: false, hasDomainReload: true, source: 'handshake' };
const connection = (overrides = {}) => ({
	getRuntimeCapabilities: () => coreclr,
	getVerifiedProjectPath: () => PROJECT,
	getVerifiedEditorPid: () => BOUND_PID,
	...overrides
});
const target = { processId: BOUND_PID, projectPath: PROJECT };
const resolver = async () => DEBUGGER;

function frame(message) {
	const body = Buffer.from(JSON.stringify(message), 'utf8');
	return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}
function readFrames(stream, onMessage) {
	let buffer = Buffer.alloc(0);
	stream.on('data', chunk => {
		buffer = Buffer.concat([buffer, chunk]);
		for (let end = buffer.indexOf('\r\n\r\n'); end >= 0; end = buffer.indexOf('\r\n\r\n')) {
			const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())[1]);
			if (buffer.length < end + 4 + length) return;
			onMessage(JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString('utf8')));
			buffer = buffer.subarray(end + 4 + length);
		}
	});
}

/** Fake DNCDbg process. `respond` decides how it answers each request. */
function fakeDebugger(respond = defaultRespond, { exitOnStdinEnd = true } = {}) {
	const child = new EventEmitter();
	child.pid = 777001; child.exitCode = null; child.kills = [];
	child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
	child.received = [];
	child.send = message => child.stdout.write(frame(message));
	child.exit = (code = 0, signal = null) => { if (child.exitCode != null) return; child.exitCode = code ?? 1; setImmediate(() => child.emit('exit', code, signal)); };
	child.kill = signal => { child.kills.push(signal); child.exit(null, 'SIGTERM'); return true; };
	readFrames(child.stdin, message => { child.received.push(message); respond(child, message); });
	child.stdin.on('finish', () => { if (exitOnStdinEnd) child.exit(0); });
	setImmediate(() => { if (child.pid != null) child.emit('spawn'); });
	return child;
}
function defaultRespond(child, request) {
	child.send({ seq: 100 + request.seq, type: 'response', request_seq: request.seq, command: request.command, success: true, body: request.command === 'initialize' ? { supportsConfigurationDoneRequest: true } : undefined });
	if (request.command === 'initialize') child.send({ seq: 900, type: 'event', event: 'initialized' });
}
function harness(child, options = {}) {
	const spawns = [];
	const session = new CoreClrDebugSession(options.target ?? target, options.resolver ?? resolver, {
		spawn: (command, args, spawnOptions) => { spawns.push({ command, args, spawnOptions }); if (options.spawnThrows) throw options.spawnThrows; return child; },
		verifyTarget: options.verifyTarget,
		disconnectTimeoutMs: options.disconnectTimeoutMs ?? 200,
		exitTimeoutMs: options.exitTimeoutMs ?? 200
	});
	const sent = [];
	session.onDidSendMessage(message => sent.push(message));
	return { session, sent, spawns };
}
const until = async (condition, label, timeoutMs = 2000) => {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) { if (Date.now() > deadline) throw new Error('Timed out waiting for ' + label); await new Promise(resolve => setTimeout(resolve, 5)); }
};
const errorCode = message => message.body && message.body.error && message.body.error.variables.code;
const withProcessKillSpy = async run => {
	const original = process.kill, killed = [];
	process.kill = (pid, signal) => { killed.push(pid); return original.call(process, pid, signal); };
	try { await run(killed); } finally { process.kill = original; }
};

(async () => {
	await test('handshake keeps the verified editorPid and clears it on disconnect', () => {
		const conn = new ConnectionManager();
		const info = console.info; console.info = () => {};
		try {
			const projectInfo = { runtime: { isCoreCLR: true, hasDomainReload: false }, editorPid: BOUND_PID };
			conn.acceptProjectInfo(projectInfo, PROJECT);
			assert.strictEqual(conn.getVerifiedEditorPid(), BOUND_PID);
			conn.disconnect();
			assert.strictEqual(conn.getVerifiedEditorPid(), undefined);
			conn.acceptProjectInfo(projectInfo);
			assert.strictEqual(conn.getVerifiedEditorPid(), undefined, 'unverified project must not bind a pid');
			conn.disconnect();
			for (const editorPid of [0, -1, 1.5, '2222', null]) {
				conn.acceptProjectInfo({ ...projectInfo, editorPid }, PROJECT);
				assert.strictEqual(conn.getVerifiedEditorPid(), undefined, String(editorPid));
				conn.disconnect();
			}
		} finally { console.info = info; conn.dispose(); }
	});

	await test('selects the Editor bound to the connection when another Editor runs', () => {
		assert.strictEqual(CORECLR_DEBUG_TYPE, 'unity-coreclr');
		const resolved = resolveCoreClrDebugConfiguration({ type: CORECLR_DEBUG_TYPE, request: 'attach', name: 'Unity Editor (CoreCLR)' }, connection());
		assert.strictEqual(resolved.processId, BOUND_PID);
		assert.strictEqual(resolved.projectPath, PROJECT);
		assert.throws(() => resolveCoreClrDebugConfiguration({ request: 'attach', processId: OTHER_EDITOR_PID }, connection()),
			error => error instanceof CoreClrDebugError && error.code === 'target_mismatch');
		assert.throws(() => resolveCoreClrDebugConfiguration({ request: 'attach', projectPath: path.join(PROJECT, 'Other') }, connection()),
			error => error instanceof CoreClrDebugError && error.code === 'project_mismatch');
		assert.throws(() => resolveCoreClrDebugConfiguration({ request: 'launch' }, connection()),
			error => error instanceof CoreClrDebugError && error.code === 'unsupported_request');
	});

	await test('refuses missing editorPid, Mono runtime and unverified project with typed errors', () => {
		const cases = [
			[connection({ getVerifiedEditorPid: () => undefined }), 'editorPid'],
			[connection({ getRuntimeCapabilities: () => mono }), 'coreclrDebugger'],
			[connection({ getVerifiedProjectPath: () => undefined }), 'projectPath']
		];
		for (const [conn, capability] of cases) {
			assert.throws(() => resolveCoreClrAttachTarget(conn), error => error instanceof RuntimeCapabilityError
				&& error.code === 'capability_unavailable' && error.capability === capability);
		}
	});

	await test('factory creates an inline adapter only for the bound Editor', () => {
		const factory = new CoreClrDebugAdapterDescriptorFactory(connection(), resolver);
		const descriptor = factory.createDebugAdapterDescriptor({ configuration: { request: 'attach', processId: BOUND_PID } });
		assert.ok(descriptor instanceof DebugAdapterInlineImplementation);
		assert.ok(descriptor.implementation instanceof CoreClrDebugSession);
		assert.throws(() => factory.createDebugAdapterDescriptor({ configuration: { request: 'attach', processId: OTHER_EDITOR_PID } }), CoreClrDebugError);
		const noPid = new CoreClrDebugAdapterDescriptorFactory(connection({ getVerifiedEditorPid: () => undefined }), resolver);
		assert.throws(() => noPid.createDebugAdapterDescriptor({ configuration: { request: 'attach' } }), error => error.capability === 'editorPid');
	});

	await test('spawns DNCDbg with the validated invocation and proxies DAP unchanged', async () => {
		const child = fakeDebugger((debuggerChild, request) => {
			defaultRespond(debuggerChild, request);
			if (request.command === 'attach') debuggerChild.send({ seq: 950, type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 4, extra: { kept: true } } });
		});
		const { session, sent, spawns } = harness(child);
		const initialize = { seq: 1, type: 'request', command: 'initialize', arguments: { adapterID: 'unity-coreclr', linesStartAt1: true, custom: [1, 'x'] } };
		const attach = { seq: 2, type: 'request', command: 'attach', arguments: { processId: BOUND_PID, projectPath: PROJECT, justMyCode: false } };
		session.handleMessage(initialize);
		session.handleMessage(attach);
		await until(() => sent.some(message => message.event === 'stopped'), 'stopped event');
		assert.deepStrictEqual(spawns.map(({ command, args, spawnOptions }) => ({ command, args, shell: spawnOptions.shell, stdio: spawnOptions.stdio })),
			[{ command: DEBUGGER, args: ['--interpreter=vscode'], shell: false, stdio: ['pipe', 'pipe', 'pipe'] }]);
		assert.deepStrictEqual([...DNCDBG_ARGS], ['--interpreter=vscode']);
		assert.strictEqual(spawns[0].spawnOptions.env.DNCDBG_STARTUP_TIMEOUT, '60000');
		assert.strictEqual(spawns[0].spawnOptions.env.DNCDBG_DAP_REQUEST_TIMEOUT, '60000');
		assert.deepStrictEqual(DNCDBG_ENV, { DNCDBG_STARTUP_TIMEOUT: '60000', DNCDBG_DAP_REQUEST_TIMEOUT: '60000' });
		assert.deepStrictEqual(child.received, [initialize, attach]);
		assert.deepStrictEqual(sent.find(message => message.event === 'stopped'), { seq: 950, type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 4, extra: { kept: true } } });
		assert.deepStrictEqual(sent.find(message => message.request_seq === 1), { seq: 101, type: 'response', request_seq: 1, command: 'initialize', success: true, body: { supportsConfigurationDoneRequest: true } });
		session.dispose(); await session.closed;
	});

	await test('player verification gates attach and preserves request order', async () => {
		const child = fakeDebugger();
		let finishVerification;
		const verification = new Promise(resolve => { finishVerification = resolve; });
		const { session } = harness(child, { target: { processId: BOUND_PID }, verifyTarget: () => verification });
		try {
			session.handleMessage({ seq: 1, type: 'request', command: 'initialize' });
			await until(() => child.received.length === 1, 'initialize forwarded');
			session.handleMessage({ seq: 2, type: 'request', command: 'attach', arguments: { processId: BOUND_PID } });
			session.handleMessage({ seq: 3, type: 'request', command: 'configurationDone' });
			assert.deepStrictEqual(child.received.map(message => message.command), ['initialize']);
			finishVerification();
			await until(() => child.received.length === 3, 'verified attach forwarded');
			assert.deepStrictEqual(child.received.map(message => message.command), ['initialize', 'attach', 'configurationDone']);
		} finally { session.dispose(); await session.closed; }
	});

	await test('a player that restarts before attach is refused without reaching the debugger', async () => {
		const child = fakeDebugger();
		const { session, sent } = harness(child, {
			target: { processId: BOUND_PID },
			verifyTarget: async () => { throw new Error('Player identity changed.'); }
		});
		try {
			session.handleMessage({ seq: 1, type: 'request', command: 'initialize' });
			await until(() => child.received.length === 1, 'initialize forwarded');
			session.handleMessage({ seq: 2, type: 'request', command: 'attach', arguments: { processId: BOUND_PID } });
			await until(() => sent.some(message => message.event === 'terminated'), 'changed player refused');
			assert.strictEqual(errorCode(sent.find(message => message.request_seq === 2)), 'target_mismatch');
			assert.deepStrictEqual(child.received.map(message => message.command), ['initialize']);
		} finally { session.dispose(); await session.closed; }
	});

	await test('refuses other targets and Editor termination without forwarding', async () => {
		const child = fakeDebugger();
		const { session, sent } = harness(child);
		session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
		const refused = [
			[{ seq: 2, type: 'request', command: 'attach', arguments: { processId: OTHER_EDITOR_PID } }, 'target_mismatch'],
			[{ seq: 3, type: 'request', command: 'attach', arguments: {} }, 'target_mismatch'],
			[{ seq: 4, type: 'request', command: 'attach', arguments: { processId: BOUND_PID, projectPath: path.join(os.tmpdir(), 'other') } }, 'project_mismatch'],
			[{ seq: 5, type: 'request', command: 'launch', arguments: {} }, 'unsupported_request'],
			[{ seq: 6, type: 'request', command: 'terminate', arguments: {} }, 'unsupported_request'],
			[{ seq: 7, type: 'request', command: 'disconnect', arguments: { terminateDebuggee: true } }, 'unsupported_request']
		];
		for (const [request] of refused) session.handleMessage(request);
		await until(() => child.received.length === 1, 'initialize forwarded');
		for (const [request, code] of refused) {
			const response = sent.find(message => message.type === 'response' && message.request_seq === request.seq);
			assert.strictEqual(response.success, false, request.command);
			assert.strictEqual(errorCode(response), code, request.command);
		}
		await new Promise(resolve => setTimeout(resolve, 20));
		assert.deepStrictEqual(child.received.map(message => message.command), ['initialize']);
		session.dispose(); await session.closed;
	});

	await test('reports an unavailable debugger as a typed failure, not a silent session', async () => {
		for (const failingResolver of [async () => { throw new Error('not acquired'); }, async () => 'dncdbg.exe']) {
			const { session, sent, spawns } = harness(fakeDebugger(), { resolver: failingResolver });
			session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
			await until(() => sent.some(message => message.event === 'terminated'), 'terminated');
			assert.strictEqual(spawns.length, 0);
			assert.strictEqual(errorCode(sent.find(message => message.request_seq === 1)), 'debugger_unavailable');
			session.dispose(); await session.closed;
		}
	});

	await test('reports spawn failure for a missing or non-executable binary', async () => {
		const enoent = fakeDebugger();
		enoent.pid = undefined;
		const missing = harness(enoent);
		missing.session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
		setImmediate(() => enoent.emit('error', Object.assign(new Error('spawn dncdbg.exe EACCES'), { code: 'EACCES' })));
		await until(() => missing.sent.some(message => message.event === 'terminated'), 'terminated');
		assert.deepStrictEqual(enoent.received, [], 'nothing is written to a process that never started');
		const response = missing.sent.find(message => message.request_seq === 1);
		assert.strictEqual(response.success, false);
		assert.strictEqual(errorCode(response), 'debugger_spawn_failed');
		assert.match(response.message, /EACCES/);
		missing.session.dispose(); await missing.session.closed;

		const thrown = harness(fakeDebugger(), { spawnThrows: new Error('invalid executable') });
		thrown.session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
		await until(() => thrown.sent.some(message => message.event === 'terminated'), 'terminated');
		assert.strictEqual(errorCode(thrown.sent.find(message => message.request_seq === 1)), 'debugger_spawn_failed');
	});

	await test('unexpected debugger exit fails open requests and ends the session', async () => {
		const child = fakeDebugger((debuggerChild, request) => { if (request.command === 'threads') { debuggerChild.stderr.write('engine crashed'); debuggerChild.exit(3); } else defaultRespond(debuggerChild, request); });
		const { session, sent } = harness(child);
		session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
		session.handleMessage({ seq: 2, type: 'request', command: 'threads' });
		await until(() => sent.some(message => message.event === 'terminated'), 'terminated');
		const response = sent.find(message => message.request_seq === 2);
		assert.strictEqual(errorCode(response), 'debugger_exited');
		assert.match(response.message, /engine crashed/);
		session.handleMessage({ seq: 3, type: 'request', command: 'threads' });
		session.handleMessage({ seq: 4, type: 'request', command: 'disconnect', arguments: { terminateDebuggee: false } });
		assert.strictEqual(errorCode(sent.find(message => message.request_seq === 3)), 'debugger_exited');
		assert.strictEqual(sent.find(message => message.request_seq === 4).success, true);
		session.dispose(); await session.closed;
	});

	await test('dispose detaches without terminating the Editor and lets the debugger exit', async () => {
		await withProcessKillSpy(async killed => {
			const child = fakeDebugger();
			const { session } = harness(child);
			session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
			session.handleMessage({ seq: 2, type: 'request', command: 'attach', arguments: { processId: BOUND_PID } });
			await until(() => child.received.length === 2, 'attach forwarded');
			await new Promise(resolve => setTimeout(resolve, 10));
			session.dispose(); await session.closed;
			const disconnect = child.received.find(message => message.command === 'disconnect');
			assert.deepStrictEqual(disconnect.arguments, { terminateDebuggee: false });
			assert.strictEqual(child.exitCode, 0, 'debugger exits after stdin closes');
			assert.deepStrictEqual(child.kills, []);
			assert.deepStrictEqual(killed, [], 'no process.kill, so the Editor pid is never signalled');
		});
	});

	await test('orphan check: a real debugger process that ignores shutdown is killed', async () => {
		const script = 'process.stdin.resume(); process.stdin.on("end", () => {}); setInterval(() => {}, 1000);';
		let spawned;
		const session = new CoreClrDebugSession(target, async () => process.execPath, {
			spawn: (command, args, options) => (spawned = cp.spawn(command, ['-e', script, '--', ...args], options)),
			disconnectTimeoutMs: 100,
			exitTimeoutMs: 300
		});
		session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
		await until(() => spawned != null && spawned.pid != null, 'debugger spawn');
		const pid = spawned.pid;
		assert.notStrictEqual(pid, BOUND_PID);
		session.dispose();
		await session.closed;
		await until(() => spawned.exitCode != null || spawned.signalCode != null, 'debugger exit', 3000);
		assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH', 'debugger process must not outlive the session');
	});

	await test('dispose before spawn completes starts no debugger', async () => {
		let release;
		const spawns = [];
		const session = new CoreClrDebugSession(target, () => new Promise(resolve => { release = resolve; }), { spawn: (...args) => { spawns.push(args); return fakeDebugger(); } });
		session.handleMessage({ seq: 1, type: 'request', command: 'initialize', arguments: {} });
		session.dispose();
		release(DEBUGGER);
		await new Promise(resolve => setTimeout(resolve, 20));
		await session.closed;
		assert.strictEqual(spawns.length, 0);
	});

	Module._resolveFilename = originalResolve;
	Module._load = originalLoad;
	console.log(`\n  ${passed} passed, ${failed} failed, ${passed + failed} total`);
	process.exitCode = failed === 0 ? 0 : 1;
})();
