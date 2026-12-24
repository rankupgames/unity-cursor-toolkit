/**
 * Runtime test suite for Unity Cursor Toolkit.
 * Mocks the vscode API and exercises real function logic.
 * Run: node test/run-tests.js
 */

// TODO: Split this oversized test suite into focused module-level test files.

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const net = require('net');
const os = require('os');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

// ── vscode mock ──────────────────────────────────────────────────────────────

function createMockFileSystemWatcher(globPattern) {
	const changeEmitter = new MockEventEmitter();
	const deleteEmitter = new MockEventEmitter();
	const createEmitter = new MockEventEmitter();
	return {
		globPattern,
		onDidChange: changeEmitter.event,
		onDidCreate: createEmitter.event,
		onDidDelete: deleteEmitter.event,
		dispose() {},
		_fireChange: (uri) => changeEmitter.fire(uri),
		_fireDelete: (uri) => deleteEmitter.fireAsync(uri),
		_fireCreate: (uri) => createEmitter.fire(uri)
	};
}

class MockEventEmitter {
	constructor() { this._listeners = []; }
	get event() { return (fn) => { this._listeners.push(fn); return { dispose: () => {} }; }; }
	fire(data) { for (const fn of this._listeners) fn(data); }
	fireAsync(data) { return Promise.all(this._listeners.map(fn => fn(data))); }
	dispose() { this._listeners = []; }
}

let _lastCreatedWatcher = null;
let _allCreatedWatchers = [];
let _lastOutputChannel = null;

function createMockExtensionContext(tmpDir) {
	const state = {};
	return {
		subscriptions: [],
		workspaceState: {
			get: (key) => state[key],
			update: (key, val) => { if (val === undefined) delete state[key]; else state[key] = val; return Promise.resolve(); }
		},
		globalState: {
			get: (key) => state[`global_${key}`],
			update: (key, val) => { state[`global_${key}`] = val; return Promise.resolve(); }
		},
		extensionPath: tmpDir || '/mock/extension',
		extensionUri: { fsPath: tmpDir || '/mock/extension' },
		globalStorageUri: { fsPath: tmpDir || '/mock/global' },
		storagePath: tmpDir || '/mock/storage',
		_state: state
	};
}

const vscode = {
	EventEmitter: MockEventEmitter,
	workspace: {
		getConfiguration: () => ({
			get: (key, defaultVal) => defaultVal,
			inspect: () => undefined,
			update: async () => {}
		}),
		workspaceFolders: null,
		textDocuments: [],
		onDidChangeConfiguration: () => ({ dispose() {} }),
		createFileSystemWatcher: (globPattern) => {
			_lastCreatedWatcher = createMockFileSystemWatcher(globPattern);
			_allCreatedWatchers.push(_lastCreatedWatcher);
			return _lastCreatedWatcher;
		},
		openTextDocument: async (opts) => ({ getText: () => opts?.content || '', uri: opts })
	},
	window: {
		createStatusBarItem: () => ({
			show() {}, hide() {}, text: '', tooltip: '', command: '', color: undefined, backgroundColor: undefined
		}),
		createOutputChannel: () => {
			_lastOutputChannel = {
				lines: [],
				clearCount: 0,
				appendLine(line) { this.lines.push(line); },
				clear() { this.lines = []; this.clearCount++; },
				dispose() {}
			};
			return _lastOutputChannel;
		},
		showInformationMessage: async () => undefined,
		showWarningMessage: async () => undefined,
		showErrorMessage: async () => undefined,
		showQuickPick: async () => undefined,
		showInputBox: async () => undefined,
		showOpenDialog: async () => undefined,
		showSaveDialog: async () => undefined,
		registerWebviewViewProvider: () => ({ dispose() {} }),
		showTextDocument: async () => undefined
	},
	commands: {
		registerCommand: (id, cb) => ({ dispose() {} }),
		executeCommand: async () => {},
		getCommands: async () => []
	},
	env: {
		clipboard: { writeText: async () => {} }
	},
	extensions: { getExtension: () => null },
	debug: {
		registerDebugAdapterDescriptorFactory: () => ({ dispose() {} }),
		registerDebugConfigurationProvider: () => ({ dispose() {} }),
		startDebugging: async () => false
	},
	Uri: class {
		constructor(fsPath) { this.fsPath = fsPath; }
		get scheme() { return 'file'; }
		toString() { return 'file://' + this.fsPath; }
		static file(fsPath) { return new this(fsPath); }
		static parse(value) { return this.file(value.replace('file://', '')); }
		static joinPath(base, ...parts) { return this.file(path.join(base.fsPath, ...parts)); }
	},
	StatusBarAlignment: { Left: 1, Right: 2 },
	ThemeColor: class { constructor(id) { this.id = id; } },
	ConfigurationTarget: { Workspace: 2 },
	QuickPickItemKind: { Separator: -1 },
	Range: class { constructor(sl, sc, el, ec) { this.start = { line: sl, character: sc }; this.end = { line: el, character: ec }; } },
	DebugAdapterInlineImplementation: class { constructor(adapter) { this.adapter = adapter; } },
	Disposable: class { constructor(fn) { this._fn = fn; } dispose() { this._fn?.(); } }
};

// Inject mock before requiring compiled modules
const Module = require('module');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
	if (request === 'vscode') return request;
	return originalResolve.call(this, request, parent, isMain, options);
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') return vscode;
	return originalLoad.call(this, request, parent, isMain);
};

// ── Test runner ──────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
	try {
		fn();
		passed++;
		process.stdout.write(`  PASS  ${name}\n`);
	} catch (err) {
		failed++;
		failures.push({ name, err });
		process.stdout.write(`  FAIL  ${name}\n    ${err.message}\n`);
	}
}

async function testAsync(name, fn) {
	try {
		await fn();
		passed++;
		process.stdout.write(`  PASS  ${name}\n`);
	} catch (err) {
		failed++;
		failures.push({ name, err });
		process.stdout.write(`  FAIL  ${name}\n    ${err.message}\n`);
	}
}

function createDeferred() {
	let resolve;
	let reject;
	const promise = new Promise((resolvePromise, rejectPromise) => {
		resolve = resolvePromise;
		reject = rejectPromise;
	});
	return { promise, resolve, reject };
}

function installFakeTimers() {
	const originalSetTimeout = global.setTimeout;
	const originalClearTimeout = global.clearTimeout;
	const originalSetInterval = global.setInterval;
	const originalClearInterval = global.clearInterval;
	const timeouts = [];
	const intervals = [];
	let sequence = 0;

	const schedule = (collection, callback, delayMs, args) => {
		const cleared = createDeferred();
		const timer = {
			callback,
			delayMs: Number(delayMs) || 0,
			args,
			active: true,
			sequence: sequence++,
			cleared,
			unref() {}
		};
		collection.push(timer);
		return timer;
	};
	const clear = (timer) => {
		if (timer?.active) {
			timer.active = false;
			timer.cleared.resolve();
		}
	};
	const nextActive = (collection) => collection
		.filter(timer => timer.active)
		.sort((left, right) => left.delayMs - right.delayMs || left.sequence - right.sequence)[0];

	global.setTimeout = (callback, delayMs, ...args) => schedule(timeouts, callback, delayMs, args);
	global.clearTimeout = clear;
	global.setInterval = (callback, delayMs, ...args) => schedule(intervals, callback, delayMs, args);
	global.clearInterval = clear;

	return {
		activeTimeouts: () => timeouts.filter(timer => timer.active),
		activeIntervals: () => intervals.filter(timer => timer.active),
		runNextTimeout() {
			const timer = nextActive(timeouts);
			assert.ok(timer, 'Expected an active fake timeout');
			timer.active = false;
			return timer.callback(...timer.args);
		},
		runNextInterval() {
			const timer = nextActive(intervals);
			assert.ok(timer, 'Expected an active fake interval');
			return timer.callback(...timer.args);
		},
		waitUntilCleared(timer) {
			return timer.active ? timer.cleared.promise : Promise.resolve();
		},
		restore() {
			global.setTimeout = originalSetTimeout;
			global.clearTimeout = originalClearTimeout;
			global.setInterval = originalSetInterval;
			global.clearInterval = originalClearInterval;
		}
	};
}

async function withFakeTimers(callback) {
	const clock = installFakeTimers();
	try {
		return await callback(clock);
	} finally {
		clock.restore();
	}
}

function listenOnLocalhost(server, port = 0) {
	return new Promise((resolve) => {
		server.listen(port, '127.0.0.1', () => {
			const address = server.address();
			if (address == null || typeof address === 'string') {
				throw new Error('Expected TCP server address');
			}
			resolve(address.port);
		});
	});
}

function closeServer(server) {
	return new Promise((resolve) => server.close(resolve));
}

function writePongOnPing(socket) {
	socket.on('data', (data) => {
		const lines = data.toString().split('\n').filter(Boolean);
		for (const line of lines) {
			const parsed = JSON.parse(line);
			if (parsed.command === 'ping') {
				socket.write('{"command":"pong"}\n');
			}
		}
	});
}

async function getUnusedPort() {
	const server = net.createServer();
	const port = await listenOnLocalhost(server);
	await closeServer(server);
	return port;
}

function startMcpServer(env = {}) {
	const responseTimeoutMs = 4_000;
	const child = spawn(process.execPath, [path.join(outDir, 'mcp', 'server.js')], {
		env: { ...process.env, ...env },
		stdio: ['pipe', 'pipe', 'pipe']
	});
	const pending = new Map();
	let stdoutBuffer = '';
	let stderr = '';

	child.stdout.on('data', (chunk) => {
		stdoutBuffer += chunk.toString();
		const lines = stdoutBuffer.split('\n');
		stdoutBuffer = lines.pop() || '';
		for (const line of lines) {
			if (line.trim().length === 0) {
				continue;
			}
			const message = JSON.parse(line);
			const request = pending.get(message.id);
			if (request) {
				pending.delete(message.id);
				request.cleanup();
				request.resolve(message);
			}
		}
	});

	child.stderr.on('data', (chunk) => {
		stderr += chunk.toString();
	});
	const rejectPending = (reason) => {
		for (const [id, request] of pending) {
			pending.delete(id);
			request.cleanup();
			request.reject(new Error(`${reason}. Waiting for MCP response to ${request.method}. stderr: ${stderr}`));
		}
	};
	child.once('error', (error) => rejectPending(`MCP server failed: ${error.message}`));
	child.once('exit', (code, signal) => rejectPending(`MCP server exited with code ${code} and signal ${signal}`));

	let requestId = 0;
	return {
		child,
		get stderr() { return stderr; },
		request(method, params) {
			const id = ++requestId;
			const payload = { jsonrpc: '2.0', id, method, params };
			return new Promise((resolve, reject) => {
				const signal = AbortSignal.timeout(responseTimeoutMs);
				const onAbort = () => {
					pending.delete(id);
					reject(new Error(`MCP response deadline exceeded for ${method}. stderr: ${stderr}`));
				};
				const cleanup = () => signal.removeEventListener('abort', onAbort);
				signal.addEventListener('abort', onAbort, { once: true });
				pending.set(id, { method, resolve, reject, cleanup });
				child.stdin.write(JSON.stringify(payload) + '\n');
			});
		},
		notify(method, params) {
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
		},
		stop() {
			child.stdin.end();
			child.kill();
		}
	};
}

const outDir = path.join(__dirname, '..', 'out');

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/types.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testRuntimeCapabilities() {
	const { parseRuntimeCapabilities, getHotReloadMode, getDebuggerType, getReloadSemantics, RuntimeCapabilityError } = require(path.join(outDir, 'core/runtimeCapabilities'));
	const fixtures = [
		[{ unityVersion: '2019.4.40f1' }, 'legacy', 'il-patch', 'domain-reload', 'unityCursorToolkit.debug'],
		[{ unityVersion: '7000.0.0a7', runtime: { isCoreCLR: false, hasDomainReload: true } }, 'handshake', 'il-patch', 'domain-reload', 'unityCursorToolkit.debug'],
		[{ unityVersion: '6000.3.9f1', runtime: { isCoreCLR: true, hasDomainReload: false } }, 'handshake', 'unity-reload', 'explicit-cleanup', null]
	];
	test('runtime handshake selects reload and debug behavior independently of version strings', () => {
		for (const [payload, source, reload, semantics, debuggerType] of fixtures) {
			const runtime = parseRuntimeCapabilities(payload);
			assert.strictEqual(runtime.source, source);
			assert.strictEqual(getHotReloadMode(runtime), reload);
			assert.strictEqual(getReloadSemantics(runtime), semantics);
			if (debuggerType) assert.strictEqual(getDebuggerType(runtime), debuggerType);
			else assert.throws(() => getDebuggerType(runtime), error => error instanceof RuntimeCapabilityError && error.capability === 'monoDebugger');
		}
		assert.deepStrictEqual(parseRuntimeCapabilities({}), { isCoreCLR: false, hasDomainReload: true, source: 'legacy' });
	});
	test('present invalid runtime capabilities and unknown runtimes cannot select legacy features', () => {
		for (const runtime of [null, undefined, [], {}, { isCoreCLR: false }, { isCoreCLR: 'false', hasDomainReload: true }, { isCoreCLR: true, hasDomainReload: true }]) {
			assert.throws(() => parseRuntimeCapabilities({ runtime }), error => error instanceof RuntimeCapabilityError && error.code === 'capability_unavailable');
		}
		const unknown = parseRuntimeCapabilities({ runtime: { isCoreCLR: false, hasDomainReload: false } });
		for (const select of [getHotReloadMode, getReloadSemantics, getDebuggerType]) {
			assert.throws(() => select(unknown), error => error instanceof RuntimeCapabilityError);
		}
	});
	test('connection caches runtime capabilities and logs once until disconnect', () => {
		const { ConnectionManager } = require(path.join(outDir, 'core/connection'));
		const conn = new ConnectionManager();
		const oldInfo = console.info;
		const logs = [];
		console.info = (...args) => logs.push(args);
		try {
			assert.throws(() => conn.getRuntimeCapabilities(), RuntimeCapabilityError);
			const verified = path.join(os.tmpdir(), 'uct-runtime-verified-project');
			conn.acceptProjectInfo(fixtures[0][0], verified);
			conn.acceptProjectInfo(fixtures[2][0]);
			assert.strictEqual(conn.getRuntimeCapabilities().source, 'legacy');
			assert.strictEqual(conn.getVerifiedProjectPath(), verified);
			assert.strictEqual(logs.length, 1);
			conn.disconnect();
			assert.throws(() => conn.getRuntimeCapabilities(), RuntimeCapabilityError);
			assert.strictEqual(conn.getVerifiedProjectPath(), undefined);
			conn.acceptProjectInfo(fixtures[2][0]);
			assert.strictEqual(conn.getRuntimeCapabilities().isCoreCLR, true);
			assert.strictEqual(logs.length, 2);
		} finally { console.info = oldInfo; conn.dispose(); }
	});
}

async function testRuntimeConsumers() {
	const { ConnectionManager } = require(path.join(outDir, 'core/connection'));
	const { ConnectionState } = require(path.join(outDir, 'core/types'));
	const { HotReloadModule } = require(path.join(outDir, 'hot-reload/index'));
	const { UnityDebugAdapterDescriptorFactory } = require(path.join(outDir, 'debug/debugAdapter'));
	const { RuntimeCapabilityError } = require(path.join(outDir, 'core/runtimeCapabilities'));
	await testAsync('hot reload waits for capabilities, preserves Mono, and disables IL refresh for CoreCLR or invalid payloads', async () => {
		const conn = new ConnectionManager();
		const module = new HotReloadModule();
		_allCreatedWatchers = [];
		await module.activate({ connectionManager: conn, registerStatusBarContributor() {} });
		const factory = new UnityDebugAdapterDescriptorFactory(() => conn.getRuntimeCapabilities());
		try {
			conn.setState(ConnectionState.Connected);
			assert.strictEqual(_allCreatedWatchers.length, 0);
			conn.acceptProjectInfo({});
			assert.strictEqual(_allCreatedWatchers.length, 1);
			assert.ok(factory.createDebugAdapterDescriptor({ configuration: {} }, undefined) instanceof vscode.DebugAdapterInlineImplementation);
			conn.disconnect();
			conn.setState(ConnectionState.Connected);
			conn.acceptProjectInfo({ runtime: { isCoreCLR: true, hasDomainReload: false } });
			assert.strictEqual(_allCreatedWatchers.length, 1);
			assert.throws(() => factory.createDebugAdapterDescriptor({ configuration: {} }, undefined), RuntimeCapabilityError);
			conn.disconnect();
			conn.setState(ConnectionState.Connected);
			conn.acceptProjectInfo({ runtime: {} });
			assert.strictEqual(_allCreatedWatchers.length, 1);
			assert.throws(() => conn.getRuntimeCapabilities(), RuntimeCapabilityError);
		} finally { await module.deactivate(); conn.dispose(); }
	});
	await testAsync('typed IL refusal is surfaced without a refresh fallback', async () => {
		const conn = new ConnectionManager();
		const module = new HotReloadModule();
		const oldWarning = vscode.window.showWarningMessage;
		const messages = [];
		const sent = [];
		vscode.window.showWarningMessage = async message => messages.push(message);
		conn.send = (...args) => sent.push(args);
		await module.activate({ connectionManager: conn, registerStatusBarContributor() {} });
		try {
			conn._onMessage.fire({ command: 'compilationResult', payload: { success: false, errorCode: 'capability_unavailable', capability: 'ilPatching', error: 'IL patching is unavailable.' } });
			assert.deepStrictEqual(messages, ['capability_unavailable: IL patching is unavailable.']);
			assert.deepStrictEqual(sent, []);
		} finally { await module.deactivate(); conn.dispose(); vscode.window.showWarningMessage = oldWarning; }
	});
	await testAsync('Editor attach warns in Release and the mode command confirms the requested setting', async () => {
		const { DebugModule } = require(path.join(outDir, 'debug/index'));
		const project = require(path.join(outDir, 'project/projectHandler'));
		const SET_MODE = 'unity-cursor-toolkit.debug.setCodeOptimization';
		const conn = new ConnectionManager();
		const module = new DebugModule();
		const originalProjectPath = project.getLinkedProjectPath;
		const originalProvider = vscode.debug.registerDebugConfigurationProvider;
		const originalPick = vscode.window.showQuickPick;
		const originalWarning = vscode.window.showWarningMessage;
		const originalError = vscode.window.showErrorMessage;
		const originalInfo = vscode.window.showInformationMessage;
		const commands = new Map(), sent = [], warnings = [], errors = [];
		let provider, status, mode = 'Release', unavailable = false;
		const expectedProject = path.join(os.tmpdir(), 'uct-optimization-linked');
		let linkedProject = expectedProject;
		const config = { name: 'Attach to Unity Editor', type: 'unityCursorToolkit.debug', request: 'attach' };
		project.getLinkedProjectPath = () => linkedProject;
		vscode.debug.registerDebugConfigurationProvider = (type, value) => {
			if (type === 'unityCursorToolkit.debug') provider = value;
			return { dispose() {} };
		};
		vscode.window.showQuickPick = async (choices) => { assert.deepStrictEqual(choices, ['Debug', 'Release']); return 'Debug'; };
		vscode.window.showWarningMessage = async message => warnings.push(message);
		vscode.window.showErrorMessage = async message => errors.push(message);
		vscode.window.showInformationMessage = async () => undefined;
		try {
			conn.acceptProjectInfo({});
			await module.activate({
				connectionManager: conn,
				registerCommand: (id, fn) => commands.set(id, fn),
				registerStatusBarContributor: value => { status = value; },
				commandSender: {
					request: async (command, request) => {
						assert.strictEqual(command, 'mcpToolCall');
						assert.strictEqual(request.toolName, 'editor_lifecycle');
						sent.push(request.args);
						if (unavailable) return { result: { success: false, code: 'capability_unavailable', error: 'Code Optimization is unavailable.' } };
						if (request.args.action === 'setCodeOptimization') mode = request.args.mode;
						return { result: { success: true, editorVersion: '6000.3.9f1', mode } };
					}
				}
			});
			await commands.get(SET_MODE)();
			assert.match(errors.pop(), /connect to the linked Unity Editor/);
			assert.deepStrictEqual(sent, [], 'A direct viewport connection must not read or write Code Optimization');
			linkedProject = null;
			conn.disconnect();
			conn.acceptProjectInfo({}, expectedProject);
			linkedProject = expectedProject;
			assert.strictEqual((await provider.resolveDebugConfiguration(undefined, config)).debugPort, 56000);
			assert.deepStrictEqual(sent, [{ action: 'getCodeOptimization' }]);
			assert.ok(warnings[0].includes('Unity Toolkit: Set Code Optimization Mode'));
			assert.ok(status.getActions().find(action => action.command === SET_MODE).description.includes('Release'));
			await commands.get(SET_MODE)();
			assert.deepStrictEqual(sent.slice(1), [{ action: 'getCodeOptimization' }, { action: 'setCodeOptimization', mode: 'Debug' }]);
			assert.ok(status.getActions().find(action => action.command === SET_MODE).description.includes('Debug'));
			await provider.resolveDebugConfiguration(undefined, config);
			assert.strictEqual(warnings.length, 1);
			vscode.window.showQuickPick = async () => {
				linkedProject = path.join(os.tmpdir(), 'uct-optimization-other-project');
				return 'Release';
			};
			await commands.get(SET_MODE)();
			assert.match(errors.pop(), /connect to the linked Unity Editor/);
			assert.strictEqual(sent.filter(args => args.action === 'setCodeOptimization').length, 1);
			linkedProject = expectedProject;
			unavailable = true;
			await commands.get(SET_MODE)();
			assert.deepStrictEqual(errors, ['Code Optimization is unavailable.']);
			assert.strictEqual(sent.filter(args => args.action === 'setCodeOptimization').length, 1);
		} finally {
			await module.deactivate();
			conn.dispose();
			project.getLinkedProjectPath = originalProjectPath;
			vscode.debug.registerDebugConfigurationProvider = originalProvider;
			vscode.window.showQuickPick = originalPick;
			vscode.window.showWarningMessage = originalWarning;
			vscode.window.showErrorMessage = originalError;
			vscode.window.showInformationMessage = originalInfo;
		}
	});
	await testAsync('Editor attach and launch generation require the linked project connection', async () => {
		const { DebugModule } = require(path.join(outDir, 'debug/index'));
		const project = require(path.join(outDir, 'project/projectHandler'));
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-debug-project-'));
		const conn = new ConnectionManager();
		const module = new DebugModule();
		const originalProjectPath = project.getLinkedProjectPath;
		const originalProvider = vscode.debug.registerDebugConfigurationProvider;
		const originalStart = vscode.debug.startDebugging;
		const originalError = vscode.window.showErrorMessage;
		const originalWarning = vscode.window.showWarningMessage;
		const originalFolder = vscode.workspace.getWorkspaceFolder;
		const originalDocuments = vscode.workspace.textDocuments;
		const originalMkdir = fs.promises.mkdir;
		const commands = new Map(), started = [], errors = [], warnings = [];
		const providers = new Map();
		let linkedProject = tmpDir;
		const launchPath = path.join(tmpDir, '.vscode', 'launch.json');
		const editorConfig = { name: 'Attach to Unity Editor', type: 'unityCursorToolkit.debug', request: 'attach' };
		project.getLinkedProjectPath = () => linkedProject;
		vscode.debug.registerDebugConfigurationProvider = (type, value) => { providers.set(type, value); return { dispose() {} }; };
		vscode.debug.startDebugging = async (...args) => { started.push(args); return true; };
		vscode.workspace.getWorkspaceFolder = uri => uri.fsPath === tmpDir ? { uri } : undefined;
		vscode.window.showErrorMessage = async message => errors.push(message);
		vscode.window.showWarningMessage = async message => warnings.push(message);
		try {
			await module.activate({
				connectionManager: conn,
				registerCommand: (id, fn) => commands.set(id, fn),
				registerStatusBarContributor() {},
				commandSender: { request: async () => ({ result: { success: true, editorVersion: '6000.3.9f1', mode: 'Debug' } }) }
			});
			const attach = commands.get('unity-cursor-toolkit.debug.attach');
			const provider = providers.get('unityCursorToolkit.debug');
			conn.acceptProjectInfo({}, path.join(tmpDir, 'other-project'));
			const resolved = await provider.resolveDebugConfiguration(undefined, { ...editorConfig });
			await attach();
			assert.deepStrictEqual(started, [], 'A foreign Editor connection must not start debugging');
			assert.strictEqual(resolved, undefined, 'Saved Editor attach must also refuse');
			assert.ok(errors.some(error => error.includes('linked Unity Editor')));
			assert.strictEqual(fs.existsSync(launchPath), false, 'A foreign Editor connection must not generate a launch file');

			const mkdirGate = createDeferred();
			fs.promises.mkdir = async (...args) => { await mkdirGate.promise; return originalMkdir(...args); };
			conn.disconnect();
			conn.acceptProjectInfo({ runtime: { isCoreCLR: false, hasDomainReload: true } }, tmpDir);
			const pending = attach();
			linkedProject = path.join(tmpDir, 'relinked-project');
			mkdirGate.resolve();
			await pending;
			await new Promise(resolve => setImmediate(resolve));
			assert.deepStrictEqual(started, [], 'Changing the link during generation must cancel attach');
			assert.strictEqual(fs.existsSync(launchPath), false, 'Changing the link during generation must prevent the launch file write');

			fs.promises.mkdir = originalMkdir;
			linkedProject = tmpDir;
			conn.disconnect();
			conn.acceptProjectInfo({ runtime: { isCoreCLR: false, hasDomainReload: true } }, tmpDir);
			await attach();
			assert.strictEqual(started.length, 1);
			assert.strictEqual(started[0][1], editorConfig.name);
			assert.strictEqual((await provider.resolveDebugConfiguration(undefined, { ...editorConfig })).debugPort, 56000);
			assert.strictEqual(JSON.parse(fs.readFileSync(launchPath, 'utf8')).configurations[0].name, editorConfig.name);

			const saved = '{ "configurations": [] }';
			fs.writeFileSync(launchPath, saved);
			const launchDocument = { uri: { scheme: 'file', fsPath: launchPath }, isDirty: true };
			const otherLaunchDocument = { uri: { scheme: 'file', fsPath: path.join(tmpDir, 'other', '.vscode', 'launch.json') }, isDirty: true };
			vscode.workspace.textDocuments = [launchDocument, otherLaunchDocument];
			conn.disconnect();
			conn.acceptProjectInfo({ runtime: { isCoreCLR: false, hasDomainReload: true } }, tmpDir);
			assert.strictEqual(fs.readFileSync(launchPath, 'utf8'), saved, 'Automatic setup must keep the saved file intact while it has unsaved edits');
			assert.deepStrictEqual(warnings, [], 'Automatic setup must defer silently');
			await attach();
			assert.strictEqual(started.length, 1, 'Attach must wait for the launch file to be saved');
			assert.strictEqual(fs.readFileSync(launchPath, 'utf8'), saved);
			assert.match(warnings.pop() ?? '', /Save or revert.*\.vscode\/launch\.json/);

			const savedEdits = '{ "configurations": [{ "name": "Custom", "type": "node", "request": "launch" }] }';
			fs.writeFileSync(launchPath, savedEdits);
			launchDocument.isDirty = false;
			await attach();
			assert.strictEqual(started.length, 2);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(launchPath, 'utf8')).configurations.map(config => config.name),
				['Custom', editorConfig.name, 'Attach to Unity Player']);

			fs.writeFileSync(launchPath, savedEdits);
			conn.disconnect();
			conn.acceptProjectInfo({ editorPid: 9020, runtime: { isCoreCLR: true, hasDomainReload: false } }, tmpDir);
			await attach();
			assert.strictEqual(started.length, 3);
			const coreClrName = 'Attach to Unity Editor (CoreCLR)';
			assert.strictEqual(started[2][1], coreClrName);
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(launchPath, 'utf8')).configurations.map(config => config.name),
				['Custom', coreClrName, 'Attach to Unity Player (CoreCLR)']);
			const parentFolder = { uri: vscode.Uri.file(path.dirname(tmpDir)) };
			vscode.workspace.getWorkspaceFolder = () => parentFolder;
			await attach();
			assert.strictEqual(started.length, 4);
			assert.strictEqual(started[3][0], parentFolder);
			assert.deepStrictEqual(started[3][1], { name: coreClrName, type: 'unity-coreclr', request: 'attach', projectPath: tmpDir });
			const originalGetConfiguration = vscode.workspace.getConfiguration;
			vscode.workspace.getConfiguration = section => section === 'launch'
				? { inspect: () => launchProfiles }
				: originalGetConfiguration(section);
			let launchProfiles = { workspaceValue: [{ name: coreClrName }] };
			try {
				await attach();
				assert.deepStrictEqual(started[4][1], { name: coreClrName, type: 'unity-coreclr', request: 'attach', projectPath: tmpDir });
				launchProfiles = { workspaceFolderValue: [{ name: coreClrName, preLaunchTask: 'Prepare Game' }] };
				await attach();
			} finally {
				vscode.workspace.getConfiguration = originalGetConfiguration;
			}
			assert.strictEqual(started[5][1], coreClrName);
			const coreClrProvider = providers.get('unity-coreclr');
			const otherProject = path.join(path.dirname(tmpDir), `${path.basename(tmpDir)}-other`);
			fs.mkdirSync(path.join(otherProject, 'ProjectSettings'), { recursive: true });
			fs.writeFileSync(path.join(otherProject, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 7000.0.0a16\n');
			try {
				const unscoped = { name: coreClrName, type: 'unity-coreclr', request: 'attach' };
				assert.strictEqual(await coreClrProvider.resolveDebugConfigurationWithSubstitutedVariables({ uri: vscode.Uri.file(otherProject) }, { ...unscoped }), undefined);
				assert.match(errors.at(-1), /not the connected Unity project/);
				assert.deepStrictEqual(await coreClrProvider.resolveDebugConfigurationWithSubstitutedVariables(parentFolder, { ...unscoped }),
					{ ...unscoped, processId: 9020, projectPath: tmpDir });
			} finally {
				fs.rmSync(otherProject, { recursive: true, force: true });
			}
			const manifest = require('../package.json');
			const contribution = manifest.contributes.debuggers.find(debuggerType => debuggerType.type === 'unity-coreclr');
			assert.ok(manifest.activationEvents.includes('onDebugResolve:unity-coreclr'));
			assert.strictEqual(contribution.configurationSnippets[0].body.name, coreClrName);
			const coreClrConfig = { name: coreClrName, type: 'unity-coreclr', request: 'attach', projectPath: tmpDir };
			assert.deepStrictEqual(await coreClrProvider.resolveDebugConfigurationWithSubstitutedVariables(undefined, coreClrConfig),
				{ ...coreClrConfig, processId: 9020 });
			assert.strictEqual(await coreClrProvider.resolveDebugConfigurationWithSubstitutedVariables(undefined, { ...coreClrConfig, processId: 9021 }), undefined);
			assert.match(errors.at(-1), /not the connected Unity Editor/);
		} finally {
			await module.deactivate();
			conn.dispose();
			project.getLinkedProjectPath = originalProjectPath;
			vscode.debug.registerDebugConfigurationProvider = originalProvider;
			vscode.debug.startDebugging = originalStart;
			vscode.window.showErrorMessage = originalError;
			vscode.window.showWarningMessage = originalWarning;
			vscode.workspace.getWorkspaceFolder = originalFolder;
			vscode.workspace.textDocuments = originalDocuments;
			fs.promises.mkdir = originalMkdir;
			assert.strictEqual(path.dirname(tmpDir), fs.realpathSync(os.tmpdir()));
			assert.ok(path.basename(tmpDir).startsWith('uct-debug-project-'));
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
	await testAsync('debug capability callback reports launch configuration filesystem failures without unhandled rejections', async () => {
		const { DebugModule } = require(path.join(outDir, 'debug/index'));
		const project = require(path.join(outDir, 'project/projectHandler'));
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-debug-config-error-'));
		const conn = new ConnectionManager();
		const module = new DebugModule();
		const oldProjectPath = project.getLinkedProjectPath;
		const oldMkdir = fs.promises.mkdir;
		const oldWrite = fs.writeFileSync;
		const oldError = vscode.window.showErrorMessage;
		const messages = [];
		const unhandled = [];
		const captureRejection = error => unhandled.push(error);
		project.getLinkedProjectPath = () => tmpDir;
		vscode.window.showErrorMessage = async message => messages.push(message);
		process.on('unhandledRejection', captureRejection);
		try {
			await module.activate({ connectionManager: conn, registerCommand() {}, registerStatusBarContributor() {} });
			for (const stage of ['mkdir', 'writeFile']) {
				const error = Object.assign(new Error(stage + ' denied'), { code: 'EACCES' });
				const failureStarted = createDeferred();
				fs.promises.mkdir = stage === 'mkdir' ? async () => { failureStarted.resolve(); throw error; } : oldMkdir;
				fs.writeFileSync = stage === 'writeFile' ? () => { failureStarted.resolve(); throw error; } : oldWrite;
				conn.disconnect();
				conn.acceptProjectInfo({}, tmpDir);
				await failureStarted.promise;
				await new Promise(resolve => setImmediate(resolve));
				assert.ok(messages.at(-1)?.includes(error.message), 'The filesystem failure must be reported');
				assert.ok(messages.at(-1).includes(tmpDir));
				assert.ok(messages.at(-1).includes('.vscode/launch.json'));
				assert.deepStrictEqual(unhandled, []);
			}
			assert.strictEqual(messages.length, 2);
		} finally {
			await module.deactivate();
			conn.dispose();
			project.getLinkedProjectPath = oldProjectPath;
			fs.promises.mkdir = oldMkdir;
			fs.writeFileSync = oldWrite;
			vscode.window.showErrorMessage = oldError;
			process.removeListener('unhandledRejection', captureRejection);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
}

function testCapabilityMatrix() {
	const { advertisedCapabilities, generateMatrix, renderMarkdown, validateCompatibilityReport } = require('../scripts/generate-capability-matrix');
	const input = { bands: ['old', 'new'], ci: { include: [] }, observations: [{ capability: 'isCoreCLR', band: 'new', state: 'verified', evidence: 'fixture run' }] };
	test('matrix rows track advertised capability additions and removals with untested defaults', () => {
		const source = String.raw`sb.Append("\"runtime\":{");
			sb.Append("\"isCoreCLR\":").Append("false,");
			sb.Append("\"newCapability\":").Append("true").Append("},");`;
		const names = advertisedCapabilities(source);
		assert.deepStrictEqual(names, ['isCoreCLR', 'newCapability']);
		const matrix = generateMatrix(names, input);
		assert.strictEqual(matrix.rows[0].cells.new.state, 'verified');
		assert.strictEqual(matrix.rows[0].cells.old.state, 'untested');
		assert.deepStrictEqual(matrix.rows[1].cells, { old: { state: 'untested' }, new: { state: 'untested' } });
		assert.deepStrictEqual(generateMatrix(['newCapability'], input).rows.map(row => row.capability), ['newCapability']);
		assert.strictEqual(JSON.stringify(matrix), JSON.stringify(generateMatrix([...names].reverse(), input)));
		assert.strictEqual(renderMarkdown(matrix), renderMarkdown(generateMatrix(names, input)));
		assert.throws(() => generateMatrix(names, { ...input, observations: [{ capability: 'isCoreCLR', band: 'new', state: 'verified' }] }));
	});
	test('committed matrix matches the current project_info payload and generation is deterministic', () => {
		const root = path.resolve(__dirname, '../..');
		const source = fs.readFileSync(path.join(root, 'Packages/com.rankupgames.unity-cursor-toolkit/Editor/MCP/ProjectInfoProvider.cs'), 'utf8');
		const config = JSON.parse(fs.readFileSync(path.join(root, 'unity-cursor-toolkit/capability-matrix-input.json'), 'utf8'));
		const matrix = generateMatrix(advertisedCapabilities(source), config);
		assert.strictEqual(fs.readFileSync(path.join(root, 'unity-cursor-toolkit/capability-matrix.json'), 'utf8').replace(/\r\n/g, '\n'), JSON.stringify(matrix, null, 2) + '\n');
		assert.strictEqual(fs.readFileSync(path.join(root, 'docs/CAPABILITY_MATRIX.md'), 'utf8').replace(/\r\n/g, '\n'), renderMarkdown(matrix));
		const workflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
		const manifest = JSON.parse(fs.readFileSync(path.join(root, 'unity-cursor-toolkit/package.json'), 'utf8'));
		assert.match(workflow, /run: npm run validate\s/);
		assert.match(manifest.scripts.validate, /node scripts\/generate-capability-matrix\.js --check(?:\s|$)/);
	});
	test('local compatibility import requires exact identity, all checks, runtime and normal owned exits', () => {
		const config = { bands: ['Mono', 'Core'], ci: { include: [
			{ id: 'mono-windows', band: 'Mono', editorVersion: '6000.3.9f1', platform: 'Windows' },
			{ id: 'core-windows', band: 'Core', editorVersion: '7000.0.0a7', platform: 'Windows' }
		] }, observations: [] };
		const valid = {
			observedAt: '2026-10-08T00:00:00.000Z', candidateId: 'mono-windows', band: 'Mono', editorVersion: '6000.3.9f1', platform: 'Windows', architecture: 'x64', pid: 123,
			requestedEditorVersion: '6000.3.9f1', observedEditorVersion: '6000.3.9f1', launched: true, listenerOwnerConfirmed: true, ownedPreferencesAbsent: true, ownedPreferenceQueryConfirmed: true,
			passed: true, outcome: 'passed', identityConfirmed: true, normalExitConfirmed: true, remainingOwnedPids: [],
			editorExit: { code: 0, signal: null, spawnError: false }, mcpExit: { code: 0, signal: null, spawnError: false },
			checks: ['activation', 'handshake', 'console', 'mcp'].map(name => ({ name, status: 'pass' })),
			runtime: { isCoreCLR: false, hasDomainReload: true },
			activation: { assembly: 'UnityCursorToolkit.Editor', assemblyMvid: '00000000-0000-0000-0000-000000000001', handlerCount: 2, automaticListenerObserved: false, runtime: { isCoreCLR: false, hasDomainReload: true } },
			isolation: { disposableProject: true, defaultInstallActivationProven: false, handlerSource: { originalSha256: 'a'.repeat(64), fixtureSha256: 'b'.repeat(64), delta: 'two preference key literals only' } }
		};
		const matrix = generateMatrix(['isCoreCLR', 'hasDomainReload'], config);
		assert.strictEqual(validateCompatibilityReport(valid, matrix).id, 'mono-windows');
		const pinnedMatrix = generateMatrix(['isCoreCLR', 'hasDomainReload'], {
			...config,
			ci: { include: [{ ...config.ci.include[0], editorRevision: '7a9955a4f2fa' }] }
		});
		assert.strictEqual(validateCompatibilityReport({ ...valid, observedEditorBuild: '6000.3.9f1_7a9955a4f2fa' }, pinnedMatrix).id, 'mono-windows');
		assert.throws(() => validateCompatibilityReport({ ...valid, observedEditorBuild: '6000.3.9f1_000000000000' }, pinnedMatrix), /revision/);
		for (const mutate of [
			r => { r.editorVersion = '6000.3.25f1'; }, r => { r.platform = 'macOS'; }, r => { r.band = 'Core'; },
			r => { r.runtime.isCoreCLR = 'false'; }, r => { delete r.runtime.hasDomainReload; },
			r => { r.activation.runtime.isCoreCLR = true; }, r => { r.checks.pop(); },
			r => { r.checks[3] = r.checks[2]; }, r => { r.checks[0].status = true; }, r => { r.passed = 'true'; },
			r => { r.listenerOwnerConfirmed = 'true'; }, r => { delete r.ownedPreferencesAbsent; }, r => { delete r.ownedPreferenceQueryConfirmed; }, r => { r.observedEditorVersion = ''; },
			r => { r.identityConfirmed = 1; }, r => { r.normalExitConfirmed = 'true'; }, r => { r.editorExit.signal = 'SIGKILL'; },
			r => { r.mcpExit.code = 1; }, r => { r.forcedEditorStop = true; }, r => { r.forcedMcpStop = 0; }, r => { r.error = null; }, r => { r.cleanupError = null; }, r => { r.remainingOwnedPids = [123]; },
			r => { r.isolation.defaultInstallActivationProven = true; }, r => { r.isolation.handlerSource.fixtureSha256 = r.isolation.handlerSource.originalSha256; }
		]) {
			const invalid = JSON.parse(JSON.stringify(valid)); mutate(invalid);
			assert.throws(() => validateCompatibilityReport(invalid, matrix));
		}
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-compatibility-import-test-'));
		const script = path.join(temp, 'unity-cursor-toolkit/scripts/generate-capability-matrix.js');
		const configFile = path.join(temp, 'unity-cursor-toolkit/capability-matrix-input.json');
		const sourceFile = path.join(temp, 'Packages/com.rankupgames.unity-cursor-toolkit/Editor/MCP/ProjectInfoProvider.cs');
		const reportFile = path.join(temp, 'report.json');
		try {
			fs.mkdirSync(path.dirname(script), { recursive: true });
			fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
			fs.mkdirSync(path.join(temp, 'docs'));
			fs.copyFileSync(path.resolve(__dirname, '../scripts/generate-capability-matrix.js'), script);
			fs.copyFileSync(path.resolve(__dirname, '../../Packages/com.rankupgames.unity-cursor-toolkit/Editor/MCP/ProjectInfoProvider.cs'), sourceFile);
			const runImports = reports => {
				fs.writeFileSync(configFile, JSON.stringify(config));
				for (const report of reports) {
					fs.writeFileSync(reportFile, JSON.stringify(report));
					const result = require('child_process').spawnSync(process.execPath, [script, '--import-results', reportFile], { encoding: 'utf8', timeout: 10000 });
					assert.strictEqual(result.status, 0, result.stderr);
				}
				return JSON.parse(fs.readFileSync(configFile, 'utf8'));
			};
			const imported = runImports([valid]);
			assert.strictEqual(config.observations.length, 0, 'import never mutates its caller input');
			assert.strictEqual(generateMatrix(['isCoreCLR'], imported).rows[0].cells.Core.state, 'untested');
			assert.ok(imported.observations.every(o => o.evidence.includes('default-install activation') && o.evidence.includes('6000.3.9f1')));
			assert.deepStrictEqual(runImports([valid, valid]), imported, 'repeat CLI imports are idempotent');
			const second = JSON.parse(JSON.stringify(valid)); second.observedAt = '2026-10-09T00:00:00.000Z';
			assert.deepStrictEqual(runImports([valid, second]), runImports([second, valid]));
			const before = fs.readFileSync(configFile, 'utf8');
			const invalid = JSON.parse(JSON.stringify(valid)); invalid.checks.pop();
			fs.writeFileSync(reportFile, JSON.stringify(invalid));
			assert.strictEqual(require('child_process').spawnSync(process.execPath, [script, '--import-results', reportFile], { encoding: 'utf8', timeout: 10000 }).status, 1);
			assert.strictEqual(fs.readFileSync(configFile, 'utf8'), before, 'refused import must not write input');
		} finally { fs.rmSync(temp, { recursive: true, force: true }); }

	});
	test('compatibility preflight emits an untested machine report without launching a missing or unknown candidate', () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-compatibility-preflight-test-'));
		try {
			const config = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../capability-matrix.json'), 'utf8'));
			const platform = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
			const candidate = config.ci.include.find(c => c.platform === platform);
			for (const id of ['not-configured', ...(candidate ? [candidate.id] : [])]) {
				const output = path.join(temp, id + '.json');
				const result = require('child_process').spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/run-unity-compatibility.js'), '--candidate', id,
					'--unity', path.join(temp, 'missing-editor'), '--output', output], { encoding: 'utf8', timeout: 15000 });
				assert.strictEqual(result.status, 1);
				const report = JSON.parse(fs.readFileSync(output, 'utf8'));
				assert.strictEqual(report.launched, false);
				assert.strictEqual(report.observedEditorVersion, '');
				assert.strictEqual(report.outcome, 'untested');
				assert.strictEqual(report.passed, false);
				assert.ok(report.checks.every(c => c.status === 'untested'));
				assert.strictEqual(report.error.code, id === 'not-configured' ? 'configured_candidate_required' : process.platform === 'win32' ? 'installed_editor_required' : 'owned_process_enumeration_unavailable');
			}
		} finally { fs.rmSync(temp, { recursive: true, force: true }); }
	});

	if (process.platform === 'win32') test('compatibility cleanup CLI detects a real owned registry sentinel before confirming absence', () => {
		const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-compatibility-cleanup-test-'));
		const prefix = 'UCT_Compatibility_' + require('crypto').randomUUID();
		const keyName = prefix + '_Sentinel';
		const reportFile = path.join(temp, 'historical.json'), output = path.join(temp, 'reassessment.json');
		const closed = require('child_process').spawnSync(process.execPath, ['-e', ''], { timeout: 10000 });
		assert.strictEqual(closed.status, 0);
		fs.writeFileSync(reportFile, JSON.stringify({ observedAt: '2026-10-08T00:00:00.000Z', editorVersion: '6000.3.9f1', platform: 'Windows', pid: closed.pid, isolation: { disposableProject: true } }));
		const registry = remove => {
			const key = 'HKCU:\\Software\\Unity Technologies\\Unity Editor 5.x';
			const script = '$ErrorActionPreference="Stop";$key=$env:UCT_COMPAT_TEST_REGISTRY;' + (remove
				? 'Remove-ItemProperty -LiteralPath $key -Name $env:UCT_COMPAT_TEST_KEY -ErrorAction Stop'
				: 'New-ItemProperty -LiteralPath $key -Name $env:UCT_COMPAT_TEST_KEY -Value "owned regression sentinel" -PropertyType String -Force -ErrorAction Stop | Out-Null');
			const r = require('child_process').spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { env: { ...process.env, UCT_COMPAT_TEST_REGISTRY: key, UCT_COMPAT_TEST_KEY: keyName }, encoding: 'utf8', timeout: 10000, windowsHide: true });
			assert.strictEqual(r.status, 0, r.stderr);
		};
		let created = false;
		try {
			registry(false); created = true;
			const args = [path.resolve(__dirname, '../scripts/run-unity-compatibility.js'), '--verify-cleanup', reportFile, '--project', temp, '--preference-prefix', prefix, '--output', output];
			const blocked = require('child_process').spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000 });
			assert.strictEqual(blocked.status, 1);
			const refusal = JSON.parse(fs.readFileSync(output, 'utf8'));
			assert.strictEqual(refusal.error.code, 'owned_preferences_remain');
			assert.strictEqual(refusal.remainingPreferenceCount, 1);
			assert.strictEqual(refusal.passed, false);
			registry(true); created = false;
			const confirmed = require('child_process').spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000 });
			assert.strictEqual(confirmed.status, 0, confirmed.stderr);
			const result = JSON.parse(fs.readFileSync(output, 'utf8'));
			assert.strictEqual(result.passed, true);
			assert.strictEqual(result.remainingPreferenceCount, 0);
			assert.deepStrictEqual(result.remainingOwnedPids, []);
			assert.strictEqual(result.historicalOverallResultUnchanged, true);
			assert.strictEqual(result.mustRerunForMatrixImport, true);
		} finally { if (created) registry(true); fs.rmSync(temp, { recursive: true, force: true }); }
	});

}

function testTypes() {
	console.log('\n── core/types.ts ──');
	const { safeJsonParse } = require(path.join(outDir, 'core', 'types'));

	test('safeJsonParse: valid object', () => {
		assert.deepStrictEqual(safeJsonParse('{"command":"ping"}'), { command: 'ping' });
	});

	test('safeJsonParse: valid array', () => {
		assert.deepStrictEqual(safeJsonParse('[1,2,3]'), [1, 2, 3]);
	});

	test('safeJsonParse: empty string -> null', () => {
		assert.strictEqual(safeJsonParse(''), null);
	});

	test('safeJsonParse: whitespace -> null', () => {
		assert.strictEqual(safeJsonParse('   \n  '), null);
	});

	test('safeJsonParse: plain text -> null (does not start with { or [)', () => {
		assert.strictEqual(safeJsonParse('hello world'), null);
	});

	test('safeJsonParse: leading whitespace still parses', () => {
		assert.deepStrictEqual(safeJsonParse('  {"key":"val"}  '), { key: 'val' });
	});

	test('safeJsonParse: malformed JSON starting with { throws', () => {
		assert.throws(() => safeJsonParse('{broken}'));
	});

	test('safeJsonParse: malformed JSON starting with [ throws', () => {
		assert.throws(() => safeJsonParse('[not,json,]'));
	});

}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/connection.ts (unit, no TCP)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testConnectionUnit() {
	console.log('\n── core/connection.ts (unit) ──');
	const { ConnectionManager } = require(path.join(outDir, 'core', 'connection'));
	const { ConnectionState } = require(path.join(outDir, 'core', 'types'));

	test('initial state is Disconnected with null port', () => {
		const conn = new ConnectionManager();
		assert.strictEqual(conn.info.state, ConnectionState.Disconnected);
		assert.strictEqual(conn.info.port, null);
		conn.dispose();
	});

	test('disconnect from Disconnected is no-op (no event fires)', () => {
		const conn = new ConnectionManager();
		const states = [];
		conn.onStateChanged((info) => states.push(info.state));
		conn.disconnect();
		assert.strictEqual(states.length, 0);
		conn.dispose();
	});

	test('dispose sets state to Disconnected', () => {
		const conn = new ConnectionManager();
		conn.dispose();
		assert.strictEqual(conn.info.state, ConnectionState.Disconnected);
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/unityEditorLauncher.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testUnityEditorLauncher() {
	console.log('\n── core/unityEditorLauncher.ts ──');
	const {
		resolveUnityEditorPath,
		createUnityEditorLaunchPlan,
		launchUnityEditor,
		launchOrReuseUnityEditor,
		hideUnityEditor,
		readUnityEditorLaunchFailure,
		matchesUnityProjectInfo
	} = require(path.join(outDir, 'core', 'unityEditorLauncher'));
	const { shouldStopEditorAfterPanelClose, stopOwnedUnityEditor } = require(path.join(outDir, 'core', 'ownedUnityEditor'));

	test('closing a viewport preserves a reused Editor connection and cancels a pending viewport launch', () => {
		const projectPath = '/workspace/UnityProject';
		const owned = { projectPath, sessionOwned: true };
		assert.strictEqual(shouldStopEditorAfterPanelClose(undefined, projectPath, false), false);
		assert.strictEqual(shouldStopEditorAfterPanelClose({ ...owned, sessionOwned: false }, projectPath, false), false);
		assert.strictEqual(shouldStopEditorAfterPanelClose(undefined, projectPath, true), true);
		assert.strictEqual(shouldStopEditorAfterPanelClose(owned, projectPath, false), true);
		assert.strictEqual(shouldStopEditorAfterPanelClose(owned, '/workspace/OtherProject', false), false);
	});

	test('legacy launch attachment preserves the handshake without granting shutdown identity', () => {
		const projectPath = '/workspace/UnityProject';
		const unityVersion = '6000.3.9f1';
		const desiredPid = 12345;
		const legacy = { result: { projectPath, unityVersion } };
		const differentEditor = { result: { projectPath, unityVersion, editorPid: desiredPid + 1 } };
		assert.strictEqual(matchesUnityProjectInfo(projectPath, unityVersion, legacy, desiredPid, { allowMissingPid: true }), true);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, unityVersion, legacy, desiredPid), false);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, unityVersion, differentEditor, desiredPid, { allowMissingPid: true }), false);
	});

	await testAsync('owned Editor shutdown requires exact bridge identity, safe save, and normal process exit', async () => {
		const projectPath = path.join(os.tmpdir(), 'owned-editor-fixture');
		const version = '6000.3.9f1';
		const pid = 12345;
		const cases = [
			{ name: 'reused Editor', owns: false, calls: [], result: false },
			{ name: 'attached legacy Editor', legacy: true, calls: ['project_info'], error: 'bridge-unavailable' },
			{ name: 'different Editor PID', editorPid: pid + 1, calls: ['project_info'], error: 'bridge-unavailable' },
			{ name: 'Play Mode', isPlaying: true, calls: ['project_info', 'status'], error: 'shutdown-blocked' },
			{ name: 'save refusal', refuseSave: true, calls: ['project_info', 'status', 'saveAndQuit'], error: 'shutdown-blocked' },
			{ name: 'abnormal exit', exitCode: 1, calls: ['project_info', 'status', 'saveAndQuit'], error: 'exit-unconfirmed' },
			{ name: 'relocated bridge', relocated: true, calls: ['project_info', 'status', 'saveAndQuit'], result: true },
			{ name: 'normal exit', calls: ['project_info', 'status', 'saveAndQuit'], result: true }
		];
		for (const fixture of cases) {
			const calls = [];
			let exitEditor;
			const exit = new Promise(resolve => { exitEditor = resolve; });
			const server = net.createServer(socket => {
				let buffer = '';
				socket.on('data', data => {
					buffer += data.toString();
					let newline;
					while ((newline = buffer.indexOf('\n')) >= 0) {
						const request = JSON.parse(buffer.slice(0, newline));
						buffer = buffer.slice(newline + 1);
						if (request.command === 'ping') {
							socket.write('{"command":"pong"}\n');
							continue;
						}
						const action = request.args.action ?? request.toolName;
						calls.push(action);
						const result = {
							project_info: { projectPath, unityVersion: version, editorPid: fixture.legacy ? undefined : fixture.editorPid ?? pid },
							status: { success: true, isPlaying: fixture.isPlaying ?? false, isCompiling: false, isUpdating: false, prefabStageOpen: false, hasUntitledDirtyScene: false },
							saveAndQuit: { success: !fixture.refuseSave, quitScheduled: !fixture.refuseSave }
						}[action];
						socket.write(JSON.stringify({ command: 'mcpToolResult', _requestId: request._requestId, result }) + '\n');
						if (action === 'saveAndQuit' && !fixture.refuseSave) exitEditor({ code: fixture.exitCode ?? 0, signal: null });
					}
				});
			});
			const port = await listenOnLocalhost(server);
			try {
				const ports = fixture.relocated ? [await getUnusedPort(), port] : [port];
				const stop = stopOwnedUnityEditor({ projectPath, pid, sessionOwned: fixture.owns ?? true, exit }, version, { ports });
				if (fixture.error) await assert.rejects(stop, { code: fixture.error }, fixture.name);
				else assert.strictEqual(await stop, fixture.result, fixture.name);
				assert.deepStrictEqual(calls, fixture.calls, fixture.name);
			} finally {
				await closeServer(server);
			}
		}
	});

	await testAsync('Editor viewports show a first frame, stop a timed-out stream, and tear down before owned Editor shutdown', async () => {
		const { mock } = require('node:test');
		const originalTreeItem = vscode.TreeItem;
		const originalColumn = vscode.ViewColumn;
		const originalTreeView = vscode.window.createTreeView;
		const originalWebview = vscode.window.createWebviewPanel;
		const originalExecute = vscode.commands.executeCommand;
		const commands = new Map();
		const panels = [];
		const streamOperations = [];
		const started = createDeferred();
		const bridgeReady = createDeferred();
		const connectionChanged = new MockEventEmitter();
		let module;
		try {
			mock.timers.enable({ apis: ['setTimeout'] });
			vscode.TreeItem = class {};
			vscode.ViewColumn = { Beside: 2 };
			vscode.window.createTreeView = () => ({ dispose() {} });
			vscode.window.createWebviewPanel = () => {
				const closed = new MockEventEmitter();
				const panel = {
					statuses: [],
					webview: {
						postMessage: async message => {
							panel.state = { ...message.state };
							panel.statuses.push(panel.state.status);
							return true;
						},
						onDidReceiveMessage: () => ({ dispose() {} })
					},
					onDidDispose: closed.event,
					close: () => closed.fireAsync()
				};
				panels.push(panel);
				return panel;
			};
			const { ViewportPrototypeModule } = require(path.join(outDir, 'viewport', 'index'));
			const { ConnectionState } = require(path.join(outDir, 'core', 'types'));
			const info = { state: ConnectionState.Disconnected, port: null };
			vscode.commands.executeCommand = async (id, source) => {
				assert.strictEqual(id, 'unity-cursor-toolkit.startConnection');
				assert.strictEqual(source, 'viewport');
				info.state = ConnectionState.Connecting;
				connectionChanged.fire(info);
				await bridgeReady.promise;
				info.state = ConnectionState.Connected;
				connectionChanged.fire(info);
			};
			module = new ViewportPrototypeModule(async () => streamOperations.push({ action: 'shutdown' }));
			await module.activate({
				registerCommand: (id, command) => commands.set(id, command),
				registerMessageHandler() {},
				registerStatusBarContributor() {},
				connectionManager: {
					info,
					getVerifiedProjectPath: () => undefined,
					onStateChanged: connectionChanged.event
				},
				commandSender: {
					async request(_command, { toolName, args }) {
						if (toolName === 'manage_scene') return { result: { success: true } };
						assert.strictEqual(toolName, 'viewport_stream');
						streamOperations.push(args);
						if (streamOperations.filter(operation => operation.action === 'start').length === 2) started.resolve();
						return { result: { success: true } };
					}
				}
			});
			commands.get('unity-cursor-toolkit.viewport.openSceneView')();
			commands.get('unity-cursor-toolkit.viewport.openGameView')();
			mock.timers.tick(0);
			assert.strictEqual(panels[0].state.status, 'Starting or attaching to Unity Editor');
			assert.strictEqual(streamOperations.length, 0);
			bridgeReady.resolve();
			await started.promise;
			await Promise.resolve();
			assert.ok(panels[0].statuses.includes('Verifying the Unity Editor bridge'));
			assert.strictEqual(panels[0].state.status, 'Waiting for the first Unity frame');
			assert.strictEqual(panels[1].state.status, 'Waiting for the first Unity frame');
			module.handle({ sessionId: streamOperations[0].sessionId, data: '/9j/2Q==', width: 1, height: 1, sequence: 1 });
			assert.strictEqual(panels[0].state.frame.sequence, 1);
			mock.timers.tick(12_000);
			assert.deepStrictEqual(streamOperations.map(operation => operation.action), ['start', 'start', 'stop']);
			assert.strictEqual(panels[1].state.errorCode, 'first-frame-timeout');
			assert.strictEqual(panels[0].state.errorCode, undefined);
			await panels[1].close();
			assert.deepStrictEqual(streamOperations.map(operation => operation.action), ['start', 'start', 'stop']);
			await panels[0].close();
			assert.deepStrictEqual(streamOperations.map(operation => operation.action), ['start', 'start', 'stop', 'stop', 'shutdown']);
			assert.deepStrictEqual(streamOperations.slice(2, 4).map(operation => operation.sessionId),
				[streamOperations[1].sessionId, streamOperations[0].sessionId]);
		} finally {
			await module?.deactivate();
			mock.timers.reset();
			vscode.TreeItem = originalTreeItem;
			vscode.ViewColumn = originalColumn;
			vscode.window.createTreeView = originalTreeView;
			vscode.window.createWebviewPanel = originalWebview;
			vscode.commands.executeCommand = originalExecute;
		}
	});

	test('resolves macOS Unity Hub editor from ProjectVersion.txt', () => {
		const projectPath = '/workspace/CursorUnityTool';
		const expected = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const resolved = resolveUnityEditorPath(projectPath, {
			platform: 'darwin',
			env: {},
			fileExists: candidate => candidate === expected,
			readFile: candidate => {
				assert.strictEqual(candidate, path.join(projectPath, 'ProjectSettings', 'ProjectVersion.txt'));
				return 'm_EditorVersion: 6000.3.9f1\n';
			}
		});

		assert.strictEqual(resolved, expected);
	});

	test('resolves the exact project version in a custom Windows Unity Hub install directory', () => {
		const projectPath = 'C:\\workspace\\CursorUnityTool';
		const appData = 'C:\\Users\\developer\\AppData\\Roaming';
		const expected = 'D:\\Unity Editors\\6000.3.9f1\\Editor\\Unity.exe';
		const files = new Map([
			[path.join(projectPath, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.9f1\n'],
			[path.win32.join(appData, 'UnityHub', 'secondaryInstallPath.json'), JSON.stringify('D:\\Unity Editors')]
		]);
		const resolved = resolveUnityEditorPath(projectPath, {
			platform: 'win32',
			env: { APPDATA: appData },
			fileExists: candidate => candidate === expected,
			readFile: candidate => files.get(candidate)
		});

		assert.strictEqual(resolved, expected);
	});

	test('normalizes UNITY_CURSOR_TOOLKIT_UNITY_PATH when it points at Unity.app', () => {
		const appPath = '/Unity/Hub/Editor/6000.3.9f1/Unity.app';
		const expected = path.join(appPath, 'Contents', 'MacOS', 'Unity');
		const resolved = resolveUnityEditorPath('/workspace/project', {
			platform: 'darwin',
			env: { UNITY_CURSOR_TOOLKIT_UNITY_PATH: appPath },
			fileExists: candidate => candidate === expected,
			readFile: () => ''
		});

		assert.strictEqual(resolved, expected);
	});

	test('rejects ProjectVersion.txt values that escape the Unity install root', () => {
		const projectPath = '/workspace/CursorUnityTool';
		let fileExistsCalls = 0;
		const resolved = resolveUnityEditorPath(projectPath, {
			platform: 'darwin',
			env: {},
			fileExists: candidate => {
				fileExistsCalls++;
				return candidate.includes('/tmp/uct-attacker/');
			},
			readFile: () => 'm_EditorVersion: ../../../../tmp/uct-attacker\n'
		});

		assert.strictEqual(resolved, null);
		assert.strictEqual(fileExistsCalls, 0, 'invalid ProjectVersion values must fail before probing an executable path');
	});

	test('accepts Unity revision suffixes without allowing path separators', () => {
		const projectPath = '/workspace/CursorUnityTool';
		const expected = '/Applications/Unity/Hub/Editor/6000.3.9f1c1/Unity.app/Contents/MacOS/Unity';
		const resolved = resolveUnityEditorPath(projectPath, {
			platform: 'darwin',
			env: {},
			fileExists: candidate => candidate === expected,
			readFile: () => 'm_EditorVersion: 6000.3.9f1c1\n'
		});

		assert.strictEqual(resolved, expected);
	});

	test('launch plan uses the official editor process with project/log flags only', () => {
		const projectPath = '/workspace/CursorUnityTool';
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const plan = createUnityEditorLaunchPlan(projectPath, {
			platform: 'darwin',
			editorPathOverride: editorPath,
			tempDir: '/tmp',
			fileExists: candidate => candidate === editorPath,
			readFile: () => ''
		});

		assert.strictEqual(plan.editorPath, editorPath);
		assert.deepStrictEqual(plan.args.slice(0, 2), ['-projectPath', projectPath]);
		assert.ok(plan.args.includes('-executeMethod'), 'hidden launch explicitly starts the toolkit bridge');
		assert.ok(plan.args.includes('UnityCursorToolkit.HotReloadHandler.Start'), 'hidden launch starts the HotReload bridge');
		assert.ok(plan.args.includes('-logFile'), 'launch captures a Unity log path for troubleshooting');
		assert.ok(!plan.args.includes('-batchmode'), 'real EditorWindow rendering must not launch batchmode');
		assert.ok(!plan.args.includes('-nographics'), 'real EditorWindow rendering needs graphics');
	});

	test('hidden launch refuses to start when Unity already holds the project lock', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-lock-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		fs.mkdirSync(path.join(projectPath, 'Temp'), { recursive: true });
		fs.writeFileSync(path.join(projectPath, 'Temp', 'UnityLockfile'), 'locked');
		try {
			assert.throws(() => launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				spawnProcess: () => {
					throw new Error('spawn should not be reached');
				}
			}), /already open or starting/);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('hidden launch lock blocks a second detached editor spawn for the same project', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-lock-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		let spawnCount = 0;
		const livePids = new Set([12345]);
		const spawnProcess = () => {
			spawnCount++;
			const child = new EventEmitter();
			child.pid = 12345;
			child.unref = () => {};
			return child;
		};
		try {
			const first = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				processExists: pid => livePids.has(pid),
				spawnProcess,
				hideRetryDelaysMs: []
			});
			assert.strictEqual(spawnCount, 1);
			assert.strictEqual(first.reused, false);
			assert.strictEqual(first.sessionOwned, true);
			assert.ok(fs.existsSync(first.launchLockPath), 'launch lock should be written next to temp logs');
			const launchRecord = JSON.parse(fs.readFileSync(first.launchLockPath, 'utf8'));
			assert.strictEqual(launchRecord.owner, 'unity-cursor-toolkit');
			assert.strictEqual(launchRecord.sessionOwned, true);
			assert.match(launchRecord.launchId, /^[a-f0-9]{32}$/);
			assert.strictEqual(first.launchId, launchRecord.launchId);

			assert.throws(() => launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				processExists: pid => livePids.has(pid),
				spawnProcess,
				hideRetryDelaysMs: []
			}), /already in progress/);
			assert.strictEqual(spawnCount, 1, 'second launch must not spawn another Unity process');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('launch cleanup cannot remove a replacement same-project ownership lock', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-lock-owner-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		let child;
		try {
			const result = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [],
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23463;
					child.unref = () => {};
					return child;
				}
			});

			const replacement = JSON.parse(fs.readFileSync(result.launchLockPath, 'utf8'));
			replacement.launchId = 'replacement-session';
			delete replacement.pid;
			fs.writeFileSync(result.launchLockPath, JSON.stringify(replacement, null, 2) + '\n', 'utf8');
			child.emit('exit', 0, null);

			assert.strictEqual(fs.existsSync(result.launchLockPath), true, 'an exited session must not remove another launch\'s lock');
			assert.strictEqual(JSON.parse(fs.readFileSync(result.launchLockPath, 'utf8')).launchId, 'replacement-session');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('child exit contains launch-lock cleanup filesystem errors', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-cleanup-error-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const originalFstatSync = fs.fstatSync;
		const originalWarn = console.warn;
		let child;
		try {
			const result = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [],
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23467;
					child.unref = () => {};
					return child;
				}
			});

			console.warn = () => {};
			fs.fstatSync = () => {
				throw new Error('simulated cleanup filesystem failure');
			};
			assert.doesNotThrow(() => child.emit('exit', 0, null));
			assert.ok(result.processError, 'the process exit must remain visible to the caller');
		} finally {
			fs.fstatSync = originalFstatSync;
			console.warn = originalWarn;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('launch lock update cannot overwrite a replacement after ownership validation', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-lock-race-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const originalStatSync = fs.statSync;
		const originalFstatSync = fs.fstatSync;
		const originalRenameSync = fs.renameSync;
		const originalIdentity = 9007199254740992n;
		const replacementIdentity = originalIdentity + 1n;
		let replacementInjected = false;
		let launchLockFd;
		let child;
		try {
			const replaceLock = lockPath => {
				const replacement = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
				replacement.launchId = 'replacement-during-update';
				delete replacement.pid;
				const displacedPath = `${lockPath}.displaced`;
				originalRenameSync(lockPath, displacedPath);
				fs.writeFileSync(lockPath, JSON.stringify(replacement, null, 2) + '\n', 'utf8');
				replacementInjected = true;
			};
			fs.statSync = (file, options) => {
				const stats = originalStatSync(file, options);
				if (stats && typeof file === 'string' && path.dirname(file) === tmpDir && file.endsWith('.lock.json')) {
					const identity = replacementInjected ? replacementIdentity : originalIdentity;
					stats.ino = typeof stats.ino === 'bigint' ? identity : Number(identity);
				}
				return stats;
			};
			fs.fstatSync = (fd, options) => {
				if (!replacementInjected) {
					const lockPath = fs.readdirSync(tmpDir).map(name => path.join(tmpDir, name)).find(candidate => candidate.endsWith('.lock.json'));
					if (lockPath != null) {
						launchLockFd = fd;
						replaceLock(lockPath);
					}
				}
				const stats = originalFstatSync(fd, options);
				if (fd === launchLockFd) {
					stats.ino = typeof stats.ino === 'bigint' ? originalIdentity : Number(originalIdentity);
				}
				return stats;
			};

			const result = launchUnityEditor(projectPath, {
					platform: 'darwin',
					editorPathOverride: editorPath,
					tempDir: tmpDir,
					lockRoot: tmpDir,
					fileExists: candidate => candidate === editorPath,
					readFile: () => '',
					hideRetryDelaysMs: [],
					spawnProcess: () => {
						child = new EventEmitter();
						child.pid = 23465;
						child.unref = () => {};
						return child;
					}
				});

			assert.strictEqual(replacementInjected, true, 'the race harness should replace the lock during the ownership transition');
			const lockPath = fs.readdirSync(tmpDir).map(name => path.join(tmpDir, name)).find(candidate => candidate.endsWith('.lock.json'));
			assert.ok(lockPath, 'the replacement lock should remain addressable');
			assert.strictEqual(JSON.parse(fs.readFileSync(lockPath, 'utf8')).launchId, 'replacement-during-update');
			assert.ok(result.ownershipError, 'the returned process result must report degraded ownership');
			assert.strictEqual(result.ownershipError.code, 'lock-failed');
		} finally {
			fs.statSync = originalStatSync;
			fs.fstatSync = originalFstatSync;
			child?.emit('exit', 0, null);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('reuses a locked editor only after the toolkit handshake succeeds', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-reuse-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const projectLockPath = path.join(projectPath, 'Temp', 'UnityLockfile');
		let handshakeCalls = 0;
		let spawnCalls = 0;
		fs.mkdirSync(path.dirname(projectLockPath), { recursive: true });
		fs.writeFileSync(projectLockPath, 'locked');
		try {
			const result = await launchOrReuseUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath || candidate === projectLockPath,
				readFile: () => 'm_EditorVersion: 6000.3.9f1\n',
				spawnProcess: () => {
					spawnCalls++;
					throw new Error('spawn should not be reached when reusing');
				},
				isToolkitResponsive: async () => {
					handshakeCalls++;
					return true;
				}
			});

			assert.strictEqual(handshakeCalls, 1);
			assert.strictEqual(spawnCalls, 0);
			assert.strictEqual(result.reused, true);
			assert.strictEqual(result.sessionOwned, false);
			assert.strictEqual(result.pid, undefined);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('responsive reuse does not require Unity executable discovery', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-reuse-no-editor-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const projectLockPath = path.join(projectPath, 'Temp', 'UnityLockfile');
		fs.mkdirSync(path.dirname(projectLockPath), { recursive: true });
		fs.writeFileSync(projectLockPath, 'locked');
		try {
			const result = await launchOrReuseUnityEditor(projectPath, {
				platform: 'darwin',
				tempDir: tmpDir,
				lockRoot: tmpDir,
				readFile: () => 'm_EditorVersion: 6000.3.9f1\n',
				fileExists: () => {
					throw new Error('reuse must not probe an editor executable');
				},
				isToolkitResponsive: async () => true
			});

			assert.strictEqual(result.reused, true);
			assert.strictEqual(result.editorPath, '');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('forceNewInstance bypasses responsive project reuse', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-forced-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const projectLockPath = path.join(projectPath, 'Temp', 'UnityLockfile');
		let child;
		let handshakeCalls = 0;
		fs.mkdirSync(path.dirname(projectLockPath), { recursive: true });
		fs.writeFileSync(projectLockPath, 'locked');
		try {
			const result = await launchOrReuseUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				forceNewInstance: true,
				fileExists: candidate => candidate === editorPath,
				readFile: () => 'm_EditorVersion: 6000.3.9f1\n',
				readInstalledVersion: async candidate => {
					assert.strictEqual(candidate, editorPath);
					return '6000.3.9f1';
				},
				hideRetryDelaysMs: [],
				isToolkitResponsive: async () => {
					handshakeCalls++;
					return true;
				},
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23466;
					child.unref = () => {};
					return child;
				}
			});

			assert.strictEqual(handshakeCalls, 0);
			assert.strictEqual(result.reused, false);
			assert.strictEqual(result.pid, 23466);
		} finally {
			child?.emit('exit', 0, null);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('locked editor reuse fails explicitly when the toolkit handshake does not respond', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-reuse-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const projectLockPath = path.join(projectPath, 'Temp', 'UnityLockfile');
		fs.mkdirSync(path.dirname(projectLockPath), { recursive: true });
		fs.writeFileSync(projectLockPath, 'locked');
		try {
			await assert.rejects(
				launchOrReuseUnityEditor(projectPath, {
					platform: 'darwin',
					editorPathOverride: editorPath,
					tempDir: tmpDir,
					lockRoot: tmpDir,
					fileExists: candidate => candidate === editorPath || candidate === projectLockPath,
					readFile: () => 'm_EditorVersion: 6000.3.9f1\n',
					isToolkitResponsive: async () => false
				}),
				error => error && error.code === 'project-locked' && /Toolkit handshake/.test(error.message)
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('new editor launch refuses missing, mismatched, and unverified versions before opening the project', async () => {
		const projectPath = path.join(os.tmpdir(), 'uct-unity-exact-launch-test-project');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const options = {
			platform: 'darwin',
			env: {},
			fileExists: candidate => candidate === editorPath,
			readFile: () => 'm_EditorVersion: 6000.3.9f1\n',
			readInstalledVersion: async () => '6000.3.9f1',
			spawnProcess: () => assert.fail('an unverified or cancelled launch must not open a project')
		};
		for (const [override, code] of [
			[{ readFile: () => '' }, 'project-version-unavailable'],
			[{ fileExists: () => false }, 'editor-not-found'],
			[{ readInstalledVersion: async () => '6000.3.10f1' }, 'editor-version-mismatch'],
			[{ readInstalledVersion: async () => '' }, 'editor-version-unverified'],
			[{ canLaunch: () => false }, 'launch-cancelled']
		]) {
			await assert.rejects(launchOrReuseUnityEditor(projectPath, { ...options, ...override }), { code });
		}
	});

	test('project-scoped reuse requires the linked project and Unity version', () => {
		const projectPath = '/workspace/CursorUnityTool';
		const response = {
			result: {
				projectPath,
				unityVersion: '6000.3.9f1'
			}
		};

		assert.strictEqual(matchesUnityProjectInfo(projectPath, '6000.3.9f1', response), true);
		assert.strictEqual(matchesUnityProjectInfo('/workspace/OtherProject', '6000.3.9f1', response), false);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, '6000.3.10f1', response), false);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, null, response), false);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, '6000.3.9f1', { result: JSON.stringify(response.result) }), true);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, '6000.3.9f1', { result: 'pong' }), false);
		assert.strictEqual(matchesUnityProjectInfo(projectPath, '6000.3.9f1', { result: { projectPath } }), false);
	});

	test('Unity project_info removes only the trailing Assets directory', () => {
		const projectInfoPath = path.join(__dirname, '..', '..', 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor', 'MCP', 'ProjectInfoProvider.cs');
		const duplicateProjectInfoPath = path.join(__dirname, '..', '..', 'CursorUnityTool', 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor', 'MCP', 'ProjectInfoProvider.cs');
		const projectInfoSource = fs.readFileSync(projectInfoPath, 'utf8');
		assert.ok(projectInfoSource.includes('dataPath.EndsWith(assetsSuffix, System.StringComparison.Ordinal)'));
		assert.ok(projectInfoSource.includes('dataPath.Substring(0, dataPath.Length - assetsSuffix.Length)'));
		assert.ok(!projectInfoSource.includes('Application.dataPath.Replace("/Assets", "")'));
		assert.strictEqual(projectInfoSource, fs.readFileSync(duplicateProjectInfoPath, 'utf8'));
	});

	test('asynchronous editor process failures are typed and release session ownership', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-child-failure-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		let child;
		try {
			const result = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [],
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23456;
					child.unref = () => {};
					return child;
				}
			});

			child.emit('error', new Error('editor executable failed after spawn'));
			assert.ok(result.processError);
			assert.strictEqual(result.processError.code, 'launch-failed');
			assert.match(result.processError.message, /failed after spawn/);
			assert.strictEqual(fs.existsSync(result.launchLockPath), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('editor exit before bridge readiness is typed even with exit code zero', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-zero-exit-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		let child;
		try {
			const result = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [],
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23459;
					child.unref = () => {};
					return child;
				}
			});

			child.emit('exit', 0, null);
			assert.ok(result.processError);
			assert.strictEqual(result.processError.code, 'launch-failed');
			assert.match(result.processError.message, /exited before the toolkit bridge was ready/);
			assert.strictEqual(fs.existsSync(result.launchLockPath), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('post-spawn ownership failures remain caller-visible after the process starts', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-lock-failure-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		let child;
		try {
			const result = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [],
				spawnProcess: () => {
					const plan = createUnityEditorLaunchPlan(projectPath, {
						platform: 'darwin',
						editorPathOverride: editorPath,
						tempDir: tmpDir,
						lockRoot: tmpDir,
						fileExists: candidate => candidate === editorPath,
						readFile: () => ''
					});
					fs.rmSync(plan.launchLockPath, { force: true });
					fs.mkdirSync(plan.launchLockPath);
					child = new EventEmitter();
					child.pid = 23457;
					child.unref = () => {};
					return child;
				}
			});
			assert.strictEqual(result.pid, 23457);
			assert.ok(result.ownershipError);
			assert.strictEqual(result.ownershipError.code, 'lock-failed');
			assert.match(result.ownershipError.message, /ownership lock/);
		} finally {
			child?.emit('exit', 0, null);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test('post-spawn lock failures preserve the process, replacement path, and hide schedule', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-lock-cleanup-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const originalSetTimeout = global.setTimeout;
		const originalClearTimeout = global.clearTimeout;
		const timers = [];
		const clearedTimers = [];
		let child;
		let plan;
		global.setTimeout = (callback, delayMs) => {
			const timer = { callback, delayMs, unref: () => {} };
			timers.push(timer);
			return timer;
		};
		global.clearTimeout = timer => clearedTimers.push(timer);
		try {
			const result = launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				spawnProcess: () => {
					plan = createUnityEditorLaunchPlan(projectPath, {
						platform: 'darwin',
						editorPathOverride: editorPath,
						tempDir: tmpDir,
						lockRoot: tmpDir,
						fileExists: candidate => candidate === editorPath,
						readFile: () => ''
					});
					fs.rmSync(plan.launchLockPath, { force: true });
					fs.mkdirSync(plan.launchLockPath);
					child = new EventEmitter();
					child.pid = 23460;
					child.unref = () => {};
					return child;
				}
			});

			assert.ok(result.ownershipError);
			assert.strictEqual(result.ownershipError.code, 'lock-failed');
			assert.strictEqual(timers.length, 4, 'the production default hide schedule should be installed');
			assert.strictEqual(clearedTimers.length, 0, 'ownership degradation must not discard visibility tracking for the live process');
			assert.strictEqual(fs.existsSync(plan.launchLockPath), true, 'lock failure must not remove a replacement ownership path');
			assert.strictEqual(fs.statSync(plan.launchLockPath).isDirectory(), true, 'the replacement path should remain untouched');
		} finally {
			global.setTimeout = originalSetTimeout;
			global.clearTimeout = originalClearTimeout;
			child?.emit('exit', 0, null);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('hide retries remove fired timers and stop after a successful attempt', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-hide-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const clock = installFakeTimers();
		let child;
		let hideCalls = 0;
		try {
			launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [0, 10, 20],
				hideProcess: () => {
					hideCalls++;
					return hideCalls > 1;
				},
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23458;
					child.unref = () => {};
					return child;
				}
			});

			await clock.runNextTimeout();
			await Promise.resolve();
			await clock.runNextTimeout();
			await Promise.resolve();
			assert.strictEqual(hideCalls, 2, 'a failed first hide should use one retry, then cancel the remaining schedule');
			assert.strictEqual(clock.activeTimeouts().length, 0, 'a successful hide should cancel later retries');
		} finally {
			clock.restore();
			child?.emit('exit', 0, null);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('scheduled hide work is invalidated when its launch session exits', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-hide-owner-'));
		const projectPath = path.join(tmpDir, 'CursorUnityTool');
		const editorPath = '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app/Contents/MacOS/Unity';
		const originalSetTimeout = global.setTimeout;
		const originalClearTimeout = global.clearTimeout;
		const timers = [];
		let child;
		let hideCalls = 0;
		global.setTimeout = (callback, delayMs) => {
			const timer = { callback, delayMs, unref: () => {} };
			timers.push(timer);
			return timer;
		};
		global.clearTimeout = () => {};
		try {
			launchUnityEditor(projectPath, {
				platform: 'darwin',
				editorPathOverride: editorPath,
				tempDir: tmpDir,
				lockRoot: tmpDir,
				fileExists: candidate => candidate === editorPath,
				readFile: () => '',
				hideRetryDelaysMs: [0],
				hideProcess: () => {
					hideCalls++;
					return true;
				},
				spawnProcess: () => {
					child = new EventEmitter();
					child.pid = 23464;
					child.unref = () => {};
					return child;
				}
			});
			global.setTimeout = originalSetTimeout;
			global.clearTimeout = originalClearTimeout;

			assert.strictEqual(timers.length, 1);
			timers[0].callback();
			child.emit('exit', 0, null);
			await Promise.resolve();
			await Promise.resolve();
			assert.strictEqual(hideCalls, 0, 'an exit must invalidate an already-fired but not-yet-invoked hide attempt');
		} finally {
			global.setTimeout = originalSetTimeout;
			global.clearTimeout = originalClearTimeout;
			child?.emit('exit', 0, null);
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('Windows hide reports a failed window operation to the retry layer', async () => {
		const childProcess = require('child_process');
		const originalExecFile = childProcess.execFile;
		let hideScript = '';
		childProcess.execFile = (command, args, callback) => {
			assert.strictEqual(command, 'powershell.exe');
			hideScript = args[args.indexOf('-Command') + 1];
			callback(new Error('PowerShell reported an unsuccessful hide'));
		};
		try {
			const hidden = await hideUnityEditor(23461, 'win32');
			assert.strictEqual(hidden, false);
			assert.match(hideScript, /(?:exit|Environment::Exit)\s+1/);
		} finally {
			childProcess.execFile = originalExecFile;
		}
	});

	await testAsync('Windows hide accepts a successful PowerShell hide result', async () => {
		const childProcess = require('child_process');
		const originalExecFile = childProcess.execFile;
		let hideScript = '';
		childProcess.execFile = (command, args, callback) => {
			assert.strictEqual(command, 'powershell.exe');
			hideScript = args[args.indexOf('-Command') + 1];
			callback(null);
		};
		try {
			const hidden = await hideUnityEditor(23462, 'win32');
			assert.strictEqual(hidden, true);
			assert.match(hideScript, /owner != processId/);
			assert.match(hideScript, /Inspect\(\$p\.Id, \$true\)[\s\S]*Inspect\(\$p\.Id, \$false\)/);
			assert.match(hideScript, /\$after\[0\] -eq 0 -or \$after\[1\] -ne 0/);
			assert.match(hideScript, /exit 0/);
		} finally {
			childProcess.execFile = originalExecFile;
		}
	});

	test('license failures are classified from the Unity launch log', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-license-'));
		const logPath = path.join(tmpDir, 'unity.log');
		try {
			fs.writeFileSync(logPath, 'License activation failed: no valid entitlement.\n', 'utf8');
			const failure = readUnityEditorLaunchFailure(logPath);
			assert.ok(failure);
			assert.strictEqual(failure.code, 'license-failed');
			assert.match(failure.message, /license activation failed/i);
			assert.strictEqual(readUnityEditorLaunchFailure(path.join(tmpDir, 'missing.log')), null);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	await testAsync('hidden editor visibility always requires a concrete process id', async () => {
		const launcherSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'unityEditorLauncher.ts'), 'utf8');
		assert.strictEqual(await hideUnityEditor(undefined, 'darwin'), false, 'visibility changes must be skipped without a PID');
		assert.strictEqual(await hideUnityEditor(0, 'win32'), false, 'visibility changes must reject a non-positive PID');
		assert.ok(!launcherSource.includes('every process whose name contains "Unity"'), 'visibility changes must never target every Unity process');
		assert.ok(launcherSource.includes('cancelScheduledHide'), 'scheduled visibility retries must be cancellable');
		assert.ok(launcherSource.includes('activeHideSessions'), 'scheduled visibility retries must be bound to a launch generation');
		assert.ok(launcherSource.includes('hideProcess'), 'visibility retries must use a mockable platform seam');
	});

	test('the Start/Attach command uses the session launcher and reports licensing failures', () => {
		const extensionSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8');
		assert.ok(extensionSource.includes("unity-cursor-toolkit.startConnection"), 'Start/Attach remains the single editor lifecycle command');
		assert.ok(extensionSource.includes('launchOrReuseUnityEditor'), 'Start/Attach should use the shared launch-or-reuse path');
		assert.ok(extensionSource.includes('isToolkitResponsive'), 'reuse must be gated by a toolkit handshake');
		assert.ok(extensionSource.includes("toolName: 'project_info'"), 'reuse must identify the linked Unity project');
		assert.ok(extensionSource.includes('matchesUnityProjectInfo'), 'reuse must reject a bridge for another project or editor version');
		assert.ok(extensionSource.includes('connectExcludingPorts(excludedPorts)'), 'project selection must continue past a responsive bridge for another project');
		assert.ok(extensionSource.includes('setReconnectCallback'), 'automatic reconnect must reuse the project-validating connection path');
		assert.ok(extensionSource.includes('setNeededCallback(() => connectionRequested)'), 'automatic reconnect demand must not depend on the temporary connection state');
		assert.ok(extensionSource.includes('pendingProjectConnectionAttempt?.generation === generation'), 'same-generation project validation must share one active scan');
		assert.ok(extensionSource.includes('cancelConnectionRequests();'), 'Stop and deactivation must invalidate active attach work');
		assert.ok(extensionSource.includes('isConnectionRequestCurrent(generation)'), 'attach, launch, hide, and reconnect work must reject stale generations');
		assert.ok(extensionSource.includes('readUnityEditorLaunchFailure'), 'launch failures should be classified from the Unity log');
		assert.ok(extensionSource.includes('const launchFailure = readUnityEditorLaunchFailure(launchResult.logPath) ?? launchResult.processError'), 'license diagnostics should take precedence over generic process exits');
		assert.ok(extensionSource.includes('launchResult.launchId'), 'explicit hiding must retain launch-generation ownership');
		assert.ok(extensionSource.includes('launchResult.ownershipError'), 'post-spawn ownership degradation must remain visible to the user');
		assert.ok(extensionSource.includes('active Unity license'), 'launch timeout should report the licensing requirement');
		assert.ok(extensionSource.includes('hideRetryDelaysMs: []'), 'a bridge timeout must not leave an unverified editor hidden');
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// scripts/unity-license.js
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testUnityLicenseScript() {
	console.log('\n── scripts/unity-license.js ──');
	const {
		createLicensePlan,
		getLicenseFileCandidates,
		parseArgs
	} = require(path.join(__dirname, '..', 'scripts', 'unity-license.js'));

	test('activate dry-run uses official Unity activation flags and masks credentials', () => {
		const options = parseArgs(['activate', '--unity-path', '/Applications/Unity/Hub/Editor/6000.3.9f1/Unity.app']);
		const plan = createLicensePlan('activate', options, {
			UNITY_EMAIL: 'dev@example.com',
			UNITY_PASSWORD: 'secret-password',
			UNITY_SERIAL: 'SERIAL-1234'
		});

		assert.strictEqual(plan.execute, false);
		assert.deepStrictEqual(plan.args.slice(0, 4), ['-quit', '-batchmode', '-serial', 'SERIAL-1234']);
		assert.ok(plan.args.includes('-username'));
		assert.ok(plan.args.includes('-password'));
		assert.ok(plan.maskedCommand.includes('<UNITY_EMAIL>'));
		assert.ok(plan.maskedCommand.includes('<UNITY_PASSWORD>'));
		assert.ok(plan.maskedCommand.includes('<UNITY_SERIAL>'));
		assert.ok(!plan.maskedCommand.includes('dev@example.com'));
		assert.ok(!plan.maskedCommand.includes('secret-password'));
		assert.ok(!plan.maskedCommand.includes('SERIAL-1234'));
	});

	test('manual activation create uses createManualActivationFile without credentials', () => {
		const options = parseArgs(['activate', '--manual', '--unity-path', '/Unity/Unity']);
		const plan = createLicensePlan('activate', options, {});

		assert.deepStrictEqual(plan.args, ['-batchmode', '-createManualActivationFile', '-logFile', '-']);
		assert.deepStrictEqual(plan.requiredEnv, []);
		assert.ok(!plan.maskedCommand.includes('UNITY_PASSWORD'));
	});

	test('manual license import uses manualLicenseFile path', () => {
		const options = parseArgs(['activate', '--manual', '--ulf', '/tmp/license.ulf', '--unity-path', '/Unity/Unity']);
		const plan = createLicensePlan('activate', options, {});

		assert.deepStrictEqual(plan.args, ['-batchmode', '-manualLicenseFile', '/tmp/license.ulf', '-logFile', '-']);
	});

	test('return execute requires env credentials before touching a seat', () => {
		const options = parseArgs(['return', '--execute', '--unity-path', process.execPath]);

		assert.throws(
			() => createLicensePlan('return', options, {}),
			/missing required UNITY_EMAIL/
		);
	});

	test('status candidate paths include Windows ProgramData license file', () => {
		const candidates = getLicenseFileCandidates('win32', { PROGRAMDATA: 'C:\\ProgramData' });

		assert.deepStrictEqual(candidates, [path.win32.join('C:\\ProgramData', 'Unity', 'Unity_lic.ulf')]);
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/connection.ts (TCP integration)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testConnectionTcp() {
	console.log('\n── core/connection.ts (TCP integration) ──');
	const { ConnectionManager } = require(path.join(outDir, 'core', 'connection'));
	const { CommandSender } = require(path.join(outDir, 'core', 'commandSender'));
	const { matchesUnityProjectInfo } = require(path.join(outDir, 'core', 'unityEditorLauncher'));
	const { ConnectionState } = require(path.join(outDir, 'core', 'types'));

	// Uses port 55504 (last port in the PORTS array)
	await testAsync('connect scans PORTS array and returns found port or null', async () => {
		const closedPort = await getUnusedPort();
		const server = net.createServer(writePongOnPing);
		const openPort = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([closedPort, openPort]);
			const result = await conn.connect();
			assert.strictEqual(result, openPort);
			assert.strictEqual(conn.info.state, ConnectionState.Connected, 'State should be Connected if a port was found');
			assert.strictEqual(conn.info.port, openPort);
			conn.disconnect();
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('disconnect invalidates an in-flight port probe before a delayed pong', async () => {
		let probedSocket;
		let resolvePing;
		const pingReceived = new Promise(resolve => {
			resolvePing = resolve;
		});
		const server = net.createServer((socket) => {
			probedSocket = socket;
			socket.on('data', (data) => {
				if (data.toString().includes('"ping"')) {
					resolvePing();
				}
			});
		});
		const openPort = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([openPort]);
			const pendingConnect = conn.connect();
			await pingReceived;
			conn.disconnect();
			probedSocket.write('{"command":"pong"}\n');

			assert.strictEqual(await pendingConnect, null);
			assert.strictEqual(conn.info.state, ConnectionState.Disconnected);
			assert.strictEqual(conn.info.port, null);
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('project_info handshake identifies the expected project before reuse', async () => {
		const expectedProjectPath = '/workspace/CursorUnityTool';
		const expectedVersion = '6000.3.9f1';
		const server = net.createServer((socket) => {
			socket.on('data', (data) => {
				const lines = data.toString().split('\n').filter(Boolean);
				for (const line of lines) {
					const parsed = JSON.parse(line);
					if (parsed.command === 'ping') {
						socket.write('{"command":"pong"}\n');
					}
					if (parsed.command === 'mcpToolCall' && parsed.toolName === 'project_info') {
						socket.write(JSON.stringify({
							command: 'mcpToolResult',
							tool: 'project_info',
							_requestId: parsed._requestId,
							result: { projectPath: expectedProjectPath, unityVersion: expectedVersion }
						}) + '\n');
					}
				}
			});
		});
		const portToUse = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([portToUse]);
			const sender = new CommandSender(conn);
			assert.strictEqual(await conn.connect(), portToUse);
			const response = await sender.request('mcpToolCall', { toolName: 'project_info', args: {} });
			assert.strictEqual(matchesUnityProjectInfo(expectedProjectPath, expectedVersion, response), true);
			assert.strictEqual(matchesUnityProjectInfo('/workspace/OtherProject', expectedVersion, response), false);
			sender.dispose();
			conn.disconnect();
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('project selection skips a responsive Unity bridge for another project', async () => {
		const expectedProjectPath = '/workspace/ExpectedProject';
		const expectedVersion = '6000.3.9f1';
		const createProjectInfoServer = projectPath => net.createServer((socket) => {
			socket.on('data', (data) => {
				const lines = data.toString().split('\n').filter(Boolean);
				for (const line of lines) {
					const parsed = JSON.parse(line);
					if (parsed.command === 'ping') {
						socket.write('{"command":"pong"}\n');
					}
					if (parsed.command === 'mcpToolCall' && parsed.toolName === 'project_info') {
						socket.write(JSON.stringify({
							command: 'mcpToolResult',
							tool: 'project_info',
							_requestId: parsed._requestId,
							result: { projectPath, unityVersion: expectedVersion }
						}) + '\n');
					}
				}
			});
		});
		const otherProjectServer = createProjectInfoServer('/workspace/OtherProject');
		const expectedProjectServer = createProjectInfoServer(expectedProjectPath);
		const otherProjectPort = await listenOnLocalhost(otherProjectServer);
		const expectedProjectPort = await listenOnLocalhost(expectedProjectServer);

		try {
			const conn = new ConnectionManager([otherProjectPort, expectedProjectPort]);
			const sender = new CommandSender(conn);
			const excludedPorts = new Set();
			let selectedPort = null;

			while (true) {
				const candidatePort = await conn.connectExcludingPorts(excludedPorts);
				if (candidatePort == null) {
					break;
				}
				const response = await sender.request('mcpToolCall', { toolName: 'project_info', args: {} });
				if (matchesUnityProjectInfo(expectedProjectPath, expectedVersion, response)) {
					selectedPort = candidatePort;
					break;
				}
				excludedPorts.add(candidatePort);
				conn.disconnect();
			}

			assert.strictEqual(selectedPort, expectedProjectPort);
			assert.deepStrictEqual([...excludedPorts], [otherProjectPort]);
			assert.strictEqual(conn.info.port, expectedProjectPort);
			sender.dispose();
			conn.disconnect();
			conn.dispose();
		} finally {
			await closeServer(otherProjectServer);
			await closeServer(expectedProjectServer);
		}
	});

	await testAsync('connect shares an in-flight probe instead of launching duplicate attempts', async () => {
		let connectionCount = 0;
		const server = net.createServer((socket) => {
			connectionCount++;
			socket.on('data', (data) => {
				if (data.toString().includes('"ping"')) {
					setImmediate(() => socket.write('{"command":"pong"}\n'));
				}
			});
		});
		const openPort = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([openPort]);
			const [first, second] = await Promise.all([conn.connect(), conn.connect()]);
			assert.strictEqual(first, openPort);
			assert.strictEqual(second, openPort);
			assert.strictEqual(connectionCount, 1, 'Only one socket probe should be opened');
			conn.disconnect();
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('connect rejects open ports that do not speak toolkit JSON pong', async () => {
		const server = net.createServer((socket) => {
			socket.on('data', () => {
				socket.write('Unity debugger listener\\n');
			});
		});
		const openPort = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([openPort]);
			const result = await conn.connect();
			assert.strictEqual(result, null);
			assert.strictEqual(conn.info.state, ConnectionState.Disconnected);
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('connect continues to the Toolkit bridge when a listener closes without pong', async () => {
		const otherListener = net.createServer(socket => socket.once('data', () => socket.end()));
		const toolkitBridge = net.createServer(writePongOnPing);
		const otherPort = await listenOnLocalhost(otherListener);
		const toolkitPort = await listenOnLocalhost(toolkitBridge);
		const conn = new ConnectionManager([otherPort, toolkitPort]);
		let deadline;
		try {
			const result = await Promise.race([
				conn.connect(),
				new Promise((_, reject) => {
					deadline = setTimeout(() => reject(new Error('Bridge scan stalled after the listener closed')), 5_000);
				})
			]);
			assert.strictEqual(result, toolkitPort);
		} finally {
			clearTimeout(deadline);
			conn.dispose();
			await Promise.all([closeServer(otherListener), closeServer(toolkitBridge)]);
		}
	});

	await testAsync('connects to TCP server, exchanges messages, fires onMessage', async () => {
		const received = [];
		const helloReceived = createDeferred();
		const responseReceived = createDeferred();

		const server = net.createServer((socket) => {
			socket.on('data', (data) => {
				const lines = data.toString().split('\n').filter(Boolean);
				for (const line of lines) {
					received.push(JSON.parse(line));
					const parsed = JSON.parse(line);
					if (parsed.command === 'hello') {
						helloReceived.resolve(parsed);
					}
					if (parsed.command === 'ping') {
						socket.write('{"command":"pong"}\n');
					}
					if (parsed.command === 'testCmd') {
						socket.write(JSON.stringify({ command: 'testResponse', _requestId: parsed._requestId, data: 42 }) + '\n');
					}
				}
			});
		});

		const portToUse = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([portToUse]);
			conn.setNeededCallback(() => true);

			const port = await conn.connect();
			assert.strictEqual(port, portToUse);
			assert.strictEqual(conn.info.state, ConnectionState.Connected);
			assert.strictEqual(conn.info.port, portToUse);

			conn.send('hello', { data: 99 });
			const helloMsg = await helloReceived.promise;
			assert.ok(helloMsg, 'Server received hello');
			assert.strictEqual(helloMsg.data, 99);

			const clientMessages = [];
			conn.onMessage((msg) => {
				clientMessages.push(msg);
				if (msg.command === 'testResponse') {
					responseReceived.resolve(msg);
				}
			});
			conn.send('testCmd', { _requestId: 'r1' });

			const testResp = await responseReceived.promise;
			assert.ok(testResp, 'Got testResponse');
			assert.strictEqual(testResp.payload.data, 42);

			conn.disconnect();
			assert.strictEqual(conn.info.state, ConnectionState.Disconnected);
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('state transitions: Disconnected -> Connecting -> Connected', async () => {
		const server = net.createServer(writePongOnPing);
		const portToUse = await listenOnLocalhost(server);

		try {
			const conn = new ConnectionManager([portToUse]);
			const states = [];
			conn.onStateChanged((info) => states.push(info.state));

			const port = await conn.connect();
			assert.strictEqual(port, portToUse);
			assert.ok(states.includes(ConnectionState.Connecting), 'Should transition through Connecting');
			assert.ok(states.includes(ConnectionState.Connected), 'Should reach Connected');

			conn.disconnect();
			assert.ok(states.includes(ConnectionState.Disconnected), 'Should reach Disconnected on manual disconnect');
			conn.dispose();
		} finally {
			await closeServer(server);
		}
	});

	await testAsync('heartbeat: pong resets timeout (no premature disconnect)', async () => {
		let pingCount = 0;
		const server = net.createServer((socket) => {
			socket.on('data', (data) => {
				const lines = data.toString().split('\n').filter(Boolean);
				for (const line of lines) {
					const parsed = JSON.parse(line);
					if (parsed.command === 'ping') {
						pingCount++;
						socket.write('{"command":"pong"}\n');
					}
				}
			});
		});
		const portToUse = await listenOnLocalhost(server);
		const clock = installFakeTimers();

		try {
			const conn = new ConnectionManager([portToUse]);
			conn.setNeededCallback(() => true);

			const port = await conn.connect();
			assert.strictEqual(port, portToUse);
			assert.strictEqual(conn.info.state, ConnectionState.Connected);

			assert.strictEqual(pingCount, 1, 'the connection probe should send the first ping');
			clock.runNextInterval();
			const [heartbeatTimeout] = clock.activeTimeouts();
			assert.ok(heartbeatTimeout, 'the heartbeat should arm its timeout');
			await clock.waitUntilCleared(heartbeatTimeout);
			assert.strictEqual(pingCount, 2, 'the deterministic heartbeat tick should send another ping');
			assert.strictEqual(conn.info.state, ConnectionState.Connected, 'Should still be connected');

			conn.disconnect();
			conn.dispose();
		} finally {
			clock.restore();
			await closeServer(server);
		}
	});

	await testAsync('reconnects after server-initiated close', async () => {
		let connectionCount = 0;
		let reconnectAttemptCount = 0;
		const server = net.createServer((socket) => {
			connectionCount++;
			writePongOnPing(socket);
			if (connectionCount === 1) {
				socket.once('data', () => setImmediate(() => socket.destroy()));
			}
		});
		const portToUse = await listenOnLocalhost(server);
		const clock = installFakeTimers();

		try {
			const conn = new ConnectionManager([portToUse]);
			conn.setNeededCallback(() => true);
			conn.setReconnectCallback(async () => {
				reconnectAttemptCount++;
				if (reconnectAttemptCount === 1) {
					conn.disconnect();
					return null;
				}
				return conn.connect();
			});

			const stateLog = [];
			const reconnecting = createDeferred();
			const reconnected = createDeferred();
			conn.onStateChanged((info) => {
				stateLog.push(info.state);
				if (info.state === ConnectionState.Reconnecting) {
					reconnecting.resolve();
				}
				if (info.state === ConnectionState.Connected && connectionCount > 1) {
					reconnected.resolve();
				}
			});

			const port = await conn.connect();
			assert.strictEqual(port, portToUse);

			await reconnecting.promise;
			await clock.runNextTimeout();
			assert.strictEqual(conn.info.state, ConnectionState.Reconnecting, 'A failed retry should remain requested and schedule another backoff');
			assert.strictEqual(clock.activeTimeouts().length, 1, 'A failed retry should arm the next backoff');
			await clock.runNextTimeout();
			await reconnected.promise;

			assert.ok(
				stateLog.includes(ConnectionState.Reconnecting),
				`Should enter Reconnecting after server drops. States: ${stateLog.join(' -> ')}`
			);
			assert.strictEqual(conn.info.state, ConnectionState.Connected, 'Should reconnect after the deterministic backoff tick');
			assert.strictEqual(connectionCount, 2, 'Should open one replacement connection');
			assert.strictEqual(reconnectAttemptCount, 2, 'Should retry after the first reconnect attempt fails');

			conn.disconnect();
			conn.dispose();
		} finally {
			clock.restore();
			await closeServer(server);
		}
	});

	await testAsync('direct connections retain reconnect demand after server close', async () => {
		let connectionCount = 0;
		const server = net.createServer((socket) => {
			connectionCount++;
			writePongOnPing(socket);
			if (connectionCount === 1) {
				socket.once('data', () => setImmediate(() => socket.destroy()));
			}
		});
		const portToUse = await listenOnLocalhost(server);
		const clock = installFakeTimers();

		try {
			const conn = new ConnectionManager([portToUse]);
			const reconnecting = createDeferred();
			const reconnected = createDeferred();
			conn.onStateChanged((info) => {
				if (info.state === ConnectionState.Reconnecting) {
					reconnecting.resolve();
			}
				if (info.state === ConnectionState.Connected && connectionCount > 1) {
					reconnected.resolve();
				}
			});

			assert.strictEqual(await conn.connect(), portToUse);
			await reconnecting.promise;
			await clock.runNextTimeout();
			await reconnected.promise;
			assert.strictEqual(conn.info.state, ConnectionState.Connected);
			assert.ok(connectionCount >= 2, 'a direct player-style connection should reconnect without extension demand');

			conn.disconnect();
			conn.dispose();
		} finally {
			clock.restore();
			await closeServer(server);
		}
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/commandSender.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testCommandSender() {
	console.log('\n── core/commandSender.ts ──');
	const { CommandSender } = require(path.join(outDir, 'core', 'commandSender'));

	test('send() delegates command and payload to connection', () => {
		const sent = [];
		const emitter = new vscode.EventEmitter();
		const mockConn = {
			onMessage: emitter.event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};
		const sender = new CommandSender(mockConn);
		sender.send('refresh', { files: ['a.cs'] });

		assert.strictEqual(sent.length, 1);
		assert.strictEqual(sent[0].cmd, 'refresh');
		assert.deepStrictEqual(sent[0].payload, { files: ['a.cs'] });
		sender.dispose();
	});

	await testAsync('request() resolves when matching _requestId response arrives', async () => {
		const emitter = new vscode.EventEmitter();
		const mockConn = {
			onMessage: emitter.event,
			send(cmd, payload) {
				queueMicrotask(() => {
					emitter.fire({
						command: 'response',
						payload: { _requestId: payload._requestId, result: 'ok' }
					});
				});
			}
		};
		const sender = new CommandSender(mockConn);
		const result = await sender.request('testCmd', { arg: 1 });

		assert.ok(result != null, 'Should resolve with response');
		assert.strictEqual(result.result, 'ok');
		assert.ok(result._requestId, 'Response should include _requestId');
		sender.dispose();
	});

	await testAsync('request() ignores responses with wrong _requestId', async () => {
		const emitter = new vscode.EventEmitter();
		const mockConn = {
			onMessage: emitter.event,
			send(cmd, payload) {
				queueMicrotask(() => {
					emitter.fire({
						command: 'response',
						payload: { _requestId: 'wrong_id', result: 'nope' }
					});
					queueMicrotask(() => {
						emitter.fire({
							command: 'response',
							payload: { _requestId: payload._requestId, result: 'correct' }
						});
					});
				});
			}
		};
		const sender = new CommandSender(mockConn);
		const result = await sender.request('test');

		assert.strictEqual(result.result, 'correct');
		sender.dispose();
	});

	await testAsync('request() returns null on a deterministic timeout tick', async () => {
		const emitter = new vscode.EventEmitter();
		const clock = installFakeTimers();
		const mockConn = {
			onMessage: emitter.event,
			send() {} // never responds
		};
		try {
			const sender = new CommandSender(mockConn);
			const resultPromise = sender.request('neverRespond');
			clock.runNextTimeout();
			assert.strictEqual(await resultPromise, null, 'Should resolve null after the request timeout tick');
			sender.dispose();
		} finally {
			clock.restore();
		}
	});

	await testAsync('request() generates unique _requestId per call', async () => {
		const ids = [];
		const emitter = new vscode.EventEmitter();
		const mockConn = {
			onMessage: emitter.event,
			send(cmd, payload) { ids.push(payload._requestId); }
		};
		const sender = new CommandSender(mockConn);
		sender.request('a');
		sender.request('b');
		sender.request('c');

		assert.strictEqual(ids.length, 3);
		const unique = new Set(ids);
		assert.strictEqual(unique.size, 3, `All IDs should be unique: ${ids}`);
		sender.dispose();
	});

	await testAsync('dispose() cancels all pending requests (resolve null)', async () => {
		const emitter = new vscode.EventEmitter();
		const mockConn = {
			onMessage: emitter.event,
			send() {}
		};
		const sender = new CommandSender(mockConn);
		const pending = sender.request('test');
		sender.dispose();

		const result = await pending;
		assert.strictEqual(result, null);
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// console/consoleBridge.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testConsoleBridge() {
	console.log('\n── console/consoleBridge.ts ──');
	const { ConsoleBridge } = require(path.join(outDir, 'console', 'consoleBridge'));

	test('consoleEntry creates entry with correct type mapping and fires onEntry', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		const received = [];
		bridge.onEntry((e) => received.push(e));

		emitter.fire({
			command: 'consoleEntry',
			payload: { command: 'consoleEntry', type: 'Error', message: 'NullRef at line 42', stackTrace: 'at Foo.Bar()', timestamp: '2026-01-01T00:00:00Z' }
		});

		assert.strictEqual(received.length, 1);
		assert.strictEqual(received[0].type, 'error');
		assert.strictEqual(received[0].message, 'NullRef at line 42');
		assert.strictEqual(received[0].stackTrace, 'at Foo.Bar()');
		assert.strictEqual(received[0].timestamp, '2026-01-01T00:00:00Z');

		bridge.dispose();
	});

	test('mapLogType covers all Unity log types correctly', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		const types = [];
		bridge.onEntry((e) => types.push(e.type));

		for (const t of ['Error', 'Exception', 'Warning', 'Assert', 'Log', 'UnknownType']) {
			emitter.fire({
				command: 'consoleEntry',
				payload: { command: 'consoleEntry', type: t, message: t, stackTrace: '', timestamp: '' }
			});
		}

		assert.deepStrictEqual(types, ['error', 'exception', 'warning', 'assert', 'log', 'log']);
		bridge.dispose();
	});

	test('ring buffer caps entries at maxEntries', () => {
		const origGetConfig = vscode.workspace.getConfiguration;
		vscode.workspace.getConfiguration = () => ({
			get: (key, def) => key === 'maxEntries' ? 3 : def
		});

		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		for (let i = 0; i < 5; i++) {
			emitter.fire({
				command: 'consoleEntry',
				payload: { command: 'consoleEntry', type: 'Log', message: `msg${i}`, stackTrace: '', timestamp: `t${i}` }
			});
		}

		const entries = bridge.getEntries();
		assert.strictEqual(entries.length, 3, `Expected 3, got ${entries.length}`);
		assert.strictEqual(entries[0].message, 'msg2');
		assert.strictEqual(entries[1].message, 'msg3');
		assert.strictEqual(entries[2].message, 'msg4');

		vscode.workspace.getConfiguration = origGetConfig;
		bridge.dispose();
	});

	test('console retention hard-caps oversized configuration at 1000 entries', () => {
		const origGetConfig = vscode.workspace.getConfiguration;
		vscode.workspace.getConfiguration = () => ({
			get: (key, def) => key === 'maxEntries' ? 100_000 : def
		});

		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		for (let i = 0; i < 1_010; i++) {
			emitter.fire({
				command: 'consoleEntry',
				payload: { command: 'consoleEntry', type: 'Log', message: `msg${i}`, stackTrace: '', timestamp: `t${i}` }
			});
		}

		const entries = bridge.getEntries();
		assert.strictEqual(bridge.getMaxEntries(), 1_000);
		assert.strictEqual(entries.length, 1_000);
		assert.strictEqual(entries[0].message, 'msg10');
		assert.strictEqual(entries[999].message, 'msg1009');

		vscode.workspace.getConfiguration = origGetConfig;
		bridge.dispose();
	});

	test('consoleEntry normalizes malformed payload fields', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({
			command: 'consoleEntry',
			payload: { command: 'consoleEntry', type: 123, message: 456, stackTrace: { bad: true }, timestamp: 789 }
		});

		const entries = bridge.getEntries();
		assert.strictEqual(entries.length, 1);
		assert.strictEqual(entries[0].type, 'log');
		assert.strictEqual(entries[0].message, '');
		assert.strictEqual(entries[0].stackTrace, '');
		assert.ok(typeof entries[0].timestamp === 'string' && entries[0].timestamp.length > 0);
		assert.doesNotThrow(() => bridge.getEntries({ search: 'anything' }));

		bridge.dispose();
	});

	test('consoleEntry bounds oversized message and stack trace strings', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({
			command: 'consoleEntry',
			payload: {
				command: 'consoleEntry',
				type: 'Error',
				message: 'm'.repeat(10_000),
				stackTrace: 's'.repeat(50_000),
				timestamp: 't'
			}
		});

		const [entry] = bridge.getEntries();
		assert.strictEqual(entry.message.length, 4_096);
		assert.strictEqual(entry.stackTrace.length, 16_384);
		assert.ok(entry.message.endsWith('… [truncated]'));
		assert.ok(entry.stackTrace.endsWith('… [truncated]'));
		bridge.dispose();
	});

	test('getEntries({ level }) filters by type', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Error', message: 'err1', stackTrace: '', timestamp: '' } });
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'log1', stackTrace: '', timestamp: '' } });
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Error', message: 'err2', stackTrace: '', timestamp: '' } });

		const errors = bridge.getEntries({ level: 'error' });
		assert.strictEqual(errors.length, 2);
		assert.strictEqual(errors[0].message, 'err1');
		assert.strictEqual(errors[1].message, 'err2');

		const logs = bridge.getEntries({ level: 'log' });
		assert.strictEqual(logs.length, 1);
		assert.strictEqual(logs[0].message, 'log1');

		bridge.dispose();
	});

	test('getEntries({ search }) filters by message/stackTrace substring', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'Player spawned', stackTrace: '', timestamp: '' } });
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'Enemy destroyed', stackTrace: '', timestamp: '' } });
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Error', message: 'NullRef', stackTrace: 'at Player.Update()', timestamp: '' } });

		assert.strictEqual(bridge.getEntries({ search: 'player' }).length, 2, 'case-insensitive match in message + stackTrace');
		assert.strictEqual(bridge.getEntries({ search: 'enemy' }).length, 1);
		assert.strictEqual(bridge.getEntries({ search: 'zzz' }).length, 0);

		bridge.dispose();
	});

	test('getEntries({ limit }) returns last N entries', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		for (let i = 0; i < 10; i++) {
			emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: `msg${i}`, stackTrace: '', timestamp: '' } });
		}

		const limited = bridge.getEntries({ limit: 3 });
		assert.strictEqual(limited.length, 3);
		assert.strictEqual(limited[0].message, 'msg7');
		assert.strictEqual(limited[2].message, 'msg9');

		bridge.dispose();
	});

	test('getEntries combines level + search + limit', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		for (let i = 0; i < 5; i++) {
			emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Error', message: `error ${i}`, stackTrace: '', timestamp: '' } });
		}
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'error log', stackTrace: '', timestamp: '' } });

		const result = bridge.getEntries({ level: 'error', search: 'error', limit: 2 });
		assert.strictEqual(result.length, 2);
		assert.strictEqual(result[0].message, 'error 3');
		assert.strictEqual(result[1].message, 'error 4');

		bridge.dispose();
	});

	test('clearEntries removes all entries and fires onClear', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'test', stackTrace: '', timestamp: '' } });
		assert.strictEqual(bridge.getEntries().length, 1);

		let cleared = false;
		bridge.onClear(() => { cleared = true; });
		bridge.clearEntries();

		assert.strictEqual(bridge.getEntries().length, 0);
		assert.ok(cleared, 'onClear should fire');

		bridge.dispose();
	});

	test('consoleToCursor message fires onBulk', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		const bulks = [];
		bridge.onBulk((b) => bulks.push(b));

		emitter.fire({
			command: 'consoleToCursor',
			payload: { content: 'Error log content', entryCount: 5 }
		});

		assert.strictEqual(bulks.length, 1);
		assert.strictEqual(bulks[0].content, 'Error log content');
		assert.strictEqual(bulks[0].entryCount, 5);

		bridge.dispose();
	});

	test('consoleToCursor ignores malformed content payloads', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		const bulks = [];
		bridge.onBulk((b) => bulks.push(b));

		emitter.fire({
			command: 'consoleToCursor',
			payload: { content: { text: 'not a string' }, entryCount: '5' }
		});

		assert.strictEqual(bulks.length, 0);
		bridge.dispose();
	});

	test('ignores unrelated commands', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({ command: 'somethingElse', payload: {} });

		assert.strictEqual(bridge.getEntries().length, 0);
		bridge.dispose();
	});

	test('getEntries returns a copy, not the internal array (mutation safety)', () => {
		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'original', stackTrace: '', timestamp: '' } });

		const entries1 = bridge.getEntries();
		entries1.push({ type: 'log', message: 'injected', stackTrace: '', timestamp: '' });

		const entries2 = bridge.getEntries();
		assert.strictEqual(entries2.length, 1, 'Pushing to returned array must not affect internal state');
		assert.strictEqual(entries2[0].message, 'original');

		bridge.dispose();
	});

	test('ring buffer order is oldest-removed-first', () => {
		const origGetConfig = vscode.workspace.getConfiguration;
		vscode.workspace.getConfiguration = () => ({
			get: (key, def) => key === 'maxEntries' ? 2 : def
		});

		const emitter = new vscode.EventEmitter();
		const bridge = new ConsoleBridge({ onMessage: emitter.event });

		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'first', stackTrace: '', timestamp: '' } });
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'second', stackTrace: '', timestamp: '' } });
		emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'third', stackTrace: '', timestamp: '' } });

		const entries = bridge.getEntries();
		assert.strictEqual(entries.length, 2);
		assert.strictEqual(entries[0].message, 'second', 'Oldest entry (first) should be evicted');
		assert.strictEqual(entries[1].message, 'third');

		vscode.workspace.getConfiguration = origGetConfig;
		bridge.dispose();
	});
}

function testUnityProfilerSafetySource() {
	console.log('\n── Unity editor profiler safety contracts ──');
	const editorRoot = path.join(__dirname, '..', '..', 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor');
	const profilerSource = fs.readFileSync(path.join(editorRoot, 'ProfilerSnapshot.cs'), 'utf8');
	const transcriptSource = fs.readFileSync(path.join(editorRoot, 'ConsoleTranscriptRecorder.cs'), 'utf8');
	const hotReloadSource = fs.readFileSync(path.join(editorRoot, 'HotReloadHandler.cs'), 'utf8');
	const validationSource = fs.readFileSync(path.join(editorRoot, 'MCP', 'EditorValidationTool.cs'), 'utf8');
	const editorControlSource = fs.readFileSync(path.join(editorRoot, 'MCP', 'EditorControlTools.cs'), 'utf8');
	const copySource = fs.readFileSync(path.join(editorRoot, 'ConsoleLogCopyTool.cs'), 'utf8');
	const screenshotSource = fs.readFileSync(path.join(editorRoot, 'ApplicationScreenshotCapture.cs'), 'utf8');
	const editorWindowCaptureSource = fs.readFileSync(path.join(editorRoot, 'MCP', 'EditorWindowViewportCapture.cs'), 'utf8');
	const duplicateEditorRoot = path.join(__dirname, '..', '..', 'CursorUnityTool', 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor');

	test('background profiler is Play-Mode-only and not reconfigured from Tick', () => {
		const tickStart = profilerSource.indexOf('private static void Tick()');
		const tickEnd = profilerSource.indexOf('private static void OnPlayModeStateChanged', tickStart);
		const tickSource = profilerSource.slice(tickStart, tickEnd);
		assert.ok(tickSource.includes('EditorApplication.isPlaying == false'));
		assert.ok(!tickSource.includes('ConfigureProfilerDriver'));
		assert.ok(!profilerSource.includes('CaptureCurrentSession(true)'));
	});

	test('console transcripts and temporary profiler storage have hard limits', () => {
		assert.ok(transcriptSource.includes('private const int MaxEntryCount = 1000;'));
		assert.ok(transcriptSource.includes('Queue<ConsoleTranscriptEntry>'));
		assert.ok(transcriptSource.includes('LimitLength(message, MaxMessageLength'));
		assert.ok(profilerSource.includes('private const long MaxTempSessionBytes = 64L * 1024L * 1024L;'));
	});

	test('console copy captures a stable application screenshot and preserves fallback copy', () => {
		assert.ok(fs.existsSync(path.join(editorRoot, 'ApplicationScreenshotCapture.cs.meta')));
		assert.ok(screenshotSource.includes('Application.temporaryCachePath'));
		assert.ok(screenshotSource.includes('private const string ScreenshotFileName = "unity-cursor-toolkit-application.png"'));
		assert.ok(screenshotSource.includes('Path.Combine(Application.temporaryCachePath, ScreenshotFileName)'));
		assert.ok(screenshotSource.includes('EditorWindowViewportCapture.TryCaptureMainEditorWindow'));
		assert.ok(screenshotSource.includes('File.WriteAllBytes(path, frame.bytes)'));
		assert.ok(screenshotSource.includes('Main editor root view capture returned no PNG bytes.'));
		assert.ok(!screenshotSource.includes('Camera.main'));
		const unstableTimestampExpression = ['DateTime', 'UtcNow', 'Ticks'].join('.');
		assert.ok(!screenshotSource.includes(unstableTimestampExpression));
		assert.ok(editorWindowCaptureSource.includes('UnityEditor.ContainerWindow'));
		assert.ok(editorWindowCaptureSource.includes('mainWindow'));
		assert.ok(editorWindowCaptureSource.includes('m_RootView'));
		assert.ok(editorWindowCaptureSource.includes('GUIView.GrabPixels unavailable'));
		assert.ok(editorWindowCaptureSource.includes('new CaptureResources(captureSize.x, captureSize.y, captureSize.x, captureSize.y, flipVertical)'));
		assert.ok(editorWindowCaptureSource.includes('new Rect(0f, 0f, rootPosition.width, rootPosition.height)'));
		assert.ok(editorWindowCaptureSource.includes('"GrabPixels", typeof(RenderTexture), typeof(Rect)'));
		assert.ok(editorWindowCaptureSource.includes('resources.texture.EncodeToPNG()'));
		assert.ok(editorWindowCaptureSource.includes('RenderTexture.active = previousActive'));
		assert.strictEqual(
			screenshotSource,
			fs.readFileSync(path.join(duplicateEditorRoot, 'ApplicationScreenshotCapture.cs'), 'utf8'),
			'application screenshot implementations must stay identical in both package copies'
		);
		assert.strictEqual(
			editorWindowCaptureSource,
			fs.readFileSync(path.join(duplicateEditorRoot, 'MCP', 'EditorWindowViewportCapture.cs'), 'utf8'),
			'editor-window capture implementations must stay identical in both package copies'
		);
		assert.ok(copySource.includes('ApplicationScreenshotCapture.TryCapture'));
		assert.ok(copySource.includes('Application screenshot: '));
		assert.ok(copySource.includes('GUIUtility.systemCopyBuffer = clipboardContent'));
		assert.ok(copySource.includes('Debug.LogWarning'));
	});

	test('editor-window capture releases stale same-view resources before resizing', () => {
		const getResourcesStart = editorWindowCaptureSource.indexOf('private static CaptureResources GetResources');
		const disposeForViewStart = editorWindowCaptureSource.indexOf('private static void DisposeCachedResourcesForView', getResourcesStart);
		const getResourcesSource = editorWindowCaptureSource.slice(getResourcesStart, disposeForViewStart);
		const disposeForViewEnd = editorWindowCaptureSource.indexOf('private static bool ShouldFlipReadbackVertically', disposeForViewStart);
		const disposeForViewSource = editorWindowCaptureSource.slice(disposeForViewStart, disposeForViewEnd);

		assert.ok(getResourcesStart >= 0 && disposeForViewStart > getResourcesStart, 'the same-view eviction helper must follow GetResources');
		assert.ok(getResourcesSource.indexOf('resourcesByKey.TryGetValue(key, out resources)') < getResourcesSource.indexOf('DisposeCachedResourcesForView(view);'), 'an exact-size cache hit should remain reusable');
		assert.ok(getResourcesSource.indexOf('DisposeCachedResourcesForView(view);') < getResourcesSource.indexOf('new CaptureResources('), 'stale GPU resources must be released before replacement allocation');
		assert.ok(disposeForViewSource.includes('entry.Key.StartsWith(prefix, StringComparison.Ordinal)'), 'eviction must be limited to the resized view');
		assert.ok(disposeForViewSource.includes('resourcesByKey.Remove(staleKey);'), 'stale cache entries must be removed');
		assert.ok(disposeForViewSource.includes('resources.Dispose();'), 'stale render textures must be destroyed immediately');
	});

	test('bridge listens on loopback and batch runs skip automatic start', () => {
		assert.ok(!hotReloadSource.includes('IPAddress.Any'), 'bridge listeners must not bind every interface');
		assert.strictEqual(hotReloadSource.split('new TcpListener(IPAddress.Loopback,').length - 1, 3);
		assert.ok(hotReloadSource.includes('SessionState.SetBool(sessionRunningKey, !Application.isBatchMode);'));
	});

	test('refresh handling avoids duplicate compilation and bounds queued message bytes', () => {
		assert.ok(hotReloadSource.includes('private const int MAX_QUEUED_MESSAGE_CHARACTERS = 4 * 1024 * 1024;'));
		assert.ok(hotReloadSource.includes('EnqueueMessage(line, client);'));
		const syncStart = validationSource.indexOf('internal static string SyncAndRequestCompile');
		const syncEnd = validationSource.indexOf('private static void TrackRefreshCompilation', syncStart);
		const syncSource = validationSource.slice(syncStart, syncEnd);
		assert.ok(syncSource.includes('AssetDatabase.Refresh'));
		assert.ok(!syncSource.includes('RequestScriptCompilation('));
	});

	test('editor lifecycle saves scenes and assets before scheduling a normal exit', () => {
		const lifecycleStart = editorControlSource.indexOf('internal sealed class EditorLifecycleTool');
		const lifecycleEnd = editorControlSource.indexOf('[MCPTool("execute_menu_item")]', lifecycleStart);
		const lifecycleSource = editorControlSource.slice(lifecycleStart, lifecycleEnd);
		assert.ok(lifecycleSource.includes('EditorApplication.isPlayingOrWillChangePlaymode'));
		assert.ok(lifecycleSource.includes('EditorApplication.isCompiling'));
		assert.ok(lifecycleSource.includes('EditorApplication.isUpdating'));
		assert.ok(lifecycleSource.includes('hasUntitledDirtyScene'));
		assert.ok(lifecycleSource.includes('PrefabStageUtility.GetCurrentPrefabStage()'));
		assert.ok(editorControlSource.includes('#if UNITY_2021_2_OR_NEWER'));
		assert.ok(editorControlSource.includes('UnityEditor.Experimental.SceneManagement.PrefabStageUtility'));
		assert.ok(lifecycleSource.includes('prefabStage.prefabAssetPath'));
		assert.ok(lifecycleSource.includes('GetDirtyAssetPaths()'));
		assert.ok(lifecycleSource.includes('IsWritableProjectAssetPath(path)'));
		assert.ok(lifecycleSource.includes('dirtyScenes.Count > 0 && EditorSceneManager.SaveOpenScenes()'));
		assert.ok(lifecycleSource.indexOf('EditorApplication.delayCall += QuitEditor') < lifecycleSource.indexOf('EditorApplication.Exit(0)'));
		const quitStart = lifecycleSource.indexOf('private static void QuitEditor()');
		const quitEnd = lifecycleSource.indexOf('private static bool TrySaveProject', quitStart);
		assert.ok(lifecycleSource.slice(quitStart, quitEnd).includes('TrySaveProject(out _, out _, out error)'));
		const saveAttemptStart = lifecycleSource.indexOf('private static bool TrySaveProject');
		const saveAttemptEnd = lifecycleSource.indexOf('private static List<string> GetDirtySceneIdentifiers', saveAttemptStart);
		const saveAttemptSource = lifecycleSource.slice(saveAttemptStart, saveAttemptEnd);
		assert.ok(saveAttemptSource.indexOf('EditorSceneManager.SaveOpenScenes()') < saveAttemptSource.indexOf('AssetDatabase.SaveAssets()'));
		assert.ok(saveAttemptSource.indexOf('AssetDatabase.SaveAssets()') < saveAttemptSource.indexOf('remainingDirtyAssets'));
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// console/index.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testConsoleModuleRetention() {
	console.log('\n── console/index.ts ──');
	const { ConsoleModule } = require(path.join(outDir, 'console', 'index'));
	const { ConnectionState } = require(path.join(outDir, 'core', 'types'));
	const messageEmitter = new MockEventEmitter();
	const requests = [];
	const module = new ConsoleModule();

	await module.activate({
		connectionManager: {
			info: { state: ConnectionState.Connected, port: 55500 },
			onMessage: messageEmitter.event
		},
		commandSender: {
			async request(command, payload) {
				requests.push({ command, payload });
				return { result: { content: 'snapshot' } };
			}
		},
		registerCommand() {},
		registerToolProvider() {},
		registerStatusBarContributor() {}
	});

	test('output channel clears each fixed 1000-entry batch', () => {
		for (let i = 0; i < 1_001; i++) {
			messageEmitter.fire({
				command: 'consoleEntry',
				payload: { command: 'consoleEntry', type: 'Log', message: `msg${i}`, stackTrace: '', timestamp: `t${i}` }
			});
		}

		assert.strictEqual(_lastOutputChannel.clearCount, 1);
		assert.deepStrictEqual(_lastOutputChannel.lines, ['[LOG] [t1000] msg1000']);
	});

	await testAsync('clipboard profiler snapshot omits raw frame arrays by default', async () => {
		const snapshot = await module.captureUnityProfilerSnapshot();
		assert.strictEqual(snapshot, 'snapshot');
		assert.strictEqual(requests.length, 1);
		assert.strictEqual(requests[0].payload.toolName, 'profiler_snapshot');
		assert.strictEqual(requests[0].payload.args.includeRaw, false);
	});

	await module.deactivate();
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// console/consoleMcpTools.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testConsoleMcpTools() {
	console.log('\n── console/consoleMcpTools.ts ──');
	const { ConsoleMcpTools } = require(path.join(outDir, 'console', 'consoleMcpTools'));
	const { ConsoleBridge } = require(path.join(outDir, 'console', 'consoleBridge'));

	const emitter = new vscode.EventEmitter();
	const bridge = new ConsoleBridge({ onMessage: emitter.event });
	const tools = new ConsoleMcpTools(bridge);

	test('getTools returns read_console and clear_console with schemas', () => {
		const defs = tools.getTools();
		assert.strictEqual(defs.length, 2);
		assert.strictEqual(defs[0].name, 'read_console');
		assert.strictEqual(defs[1].name, 'clear_console');
		assert.ok(defs[0].inputSchema.properties.level, 'read_console has level filter');
		assert.ok(defs[0].inputSchema.properties.limit, 'read_console has limit');
		assert.ok(defs[0].inputSchema.properties.search, 'read_console has search');
	});

	emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Error', message: 'err1', stackTrace: 'at X', timestamp: 't1' } });
	emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'log1', stackTrace: '', timestamp: 't2' } });

	await testAsync('read_console returns formatted text with entry count', async () => {
		const result = await tools.handleToolCall('read_console', {});
		assert.strictEqual(result.isError, undefined);
		assert.ok(result.content[0].text.includes('2 entries'), `Got: ${result.content[0].text}`);
		assert.ok(result.content[0].text.includes('[ERROR]'));
		assert.ok(result.content[0].text.includes('err1'));
		assert.ok(result.content[0].text.includes('[LOG]'));
		assert.ok(result.content[0].text.includes('log1'));
	});

	await testAsync('read_console with level=error filters correctly', async () => {
		const result = await tools.handleToolCall('read_console', { level: 'error' });
		assert.ok(result.content[0].text.includes('1 entries'));
		assert.ok(result.content[0].text.includes('err1'));
		assert.ok(!result.content[0].text.includes('log1'));
	});

	await testAsync('read_console with search filters correctly', async () => {
		const result = await tools.handleToolCall('read_console', { search: 'log' });
		assert.ok(result.content[0].text.includes('1 entries'));
		assert.ok(result.content[0].text.includes('log1'));
	});

	await testAsync('clear_console clears and confirms', async () => {
		const result = await tools.handleToolCall('clear_console', {});
		assert.strictEqual(result.content[0].text, 'Console cleared.');
		assert.strictEqual(bridge.getEntries().length, 0);
	});

	await testAsync('read_console when empty returns "No console entries"', async () => {
		const result = await tools.handleToolCall('read_console', {});
		assert.ok(result.content[0].text.includes('No console entries'));
	});

	await testAsync('unknown tool name returns isError=true', async () => {
		const result = await tools.handleToolCall('nonexistent', {});
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('Unknown tool'));
	});

	bridge.dispose();
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// mcp/toolRouter.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testToolRouter() {
	console.log('\n── mcp/toolRouter.ts ──');
	const { ToolRouter } = require(path.join(outDir, 'mcp', 'toolRouter'));

	const router = new ToolRouter();

	const providerA = {
		toolGroupName: 'groupA',
		getTools: () => [
			{ name: 'tool_a', description: 'Tool A', inputSchema: {} },
			{ name: 'tool_b', description: 'Tool B', inputSchema: {} }
		],
		handleToolCall: async (name, args) => ({
			content: [{ type: 'text', text: `A:${name}:${JSON.stringify(args)}` }]
		})
	};

	const providerB = {
		toolGroupName: 'groupB',
		getTools: () => [
			{ name: 'tool_c', description: 'Tool C', inputSchema: {} }
		],
		handleToolCall: async (name, args) => ({
			content: [{ type: 'text', text: `B:${name}` }]
		})
	};

	router.register(providerA);
	router.register(providerB);

	test('getToolDefinitions aggregates tools from all providers', () => {
		const defs = router.getToolDefinitions();
		assert.strictEqual(defs.length, 3);
		const names = defs.map(d => d.name);
		assert.ok(names.includes('toolkit.tool_a'));
		assert.ok(names.includes('toolkit.tool_b'));
		assert.ok(names.includes('toolkit.tool_c'));
	});

	await testAsync('routeToolCall dispatches to correct provider (A)', async () => {
		const result = await router.routeToolCall('tool_a', { x: 1 });
		assert.strictEqual(result.content[0].text, 'A:tool_a:{"x":1}');
	});

	await testAsync('routeToolCall dispatches to correct provider (B)', async () => {
		const result = await router.routeToolCall('tool_c', {});
		assert.strictEqual(result.content[0].text, 'B:tool_c');
	});

	await testAsync('routeToolCall verifies provider isolation (A does not call B)', async () => {
		let bCalled = false;
		const isolationRouter = new ToolRouter();
		isolationRouter.register({
			toolGroupName: 'isoA',
			getTools: () => [{ name: 'iso_a', description: 'A', inputSchema: {} }],
			handleToolCall: async () => ({ content: [{ type: 'text', text: 'from_a' }] })
		});
		isolationRouter.register({
			toolGroupName: 'isoB',
			getTools: () => [{ name: 'iso_b', description: 'B', inputSchema: {} }],
			handleToolCall: async () => { bCalled = true; return { content: [{ type: 'text', text: 'from_b' }] }; }
		});

		const result = await isolationRouter.routeToolCall('iso_a', {});
		assert.strictEqual(result.content[0].text, 'from_a');
		assert.strictEqual(bCalled, false, 'Provider B should NOT be called when routing to A');
	});

	await testAsync('routeToolCall returns isError for unknown tool with available list', async () => {
		const result = await router.routeToolCall('nonexistent', {});
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('Unknown tool: nonexistent'));
		assert.ok(result.content[0].text.includes('tool_a'));
		assert.ok(result.content[0].text.includes('tool_c'));
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// mcp/unityMcpTools.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testUnityMcpTools() {
	console.log('\n── mcp/unityMcpTools.ts ──');
	const { UnityMcpTools } = require(path.join(outDir, 'mcp', 'unityMcpTools'));
	const { isDestructiveToolCall, isMutatingToolCall } = require(path.join(outDir, 'mcp', 'toolMetadata'));

	test('getTools returns all tool definitions with correct names', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const defs = tools.getTools();
		assert.strictEqual(defs.length, 16);
		const names = defs.map(d => d.name).sort();
		assert.deepStrictEqual(names, [
			'batch_execute', 'build_trigger', 'coreclr_migration', 'editor_lifecycle', 'editor_validation',
			'execute_menu_item', 'game_command',
			'manage_asset', 'manage_component', 'manage_gameobject',
			'manage_material', 'manage_scene', 'play_mode',
			'profiler_snapshot', 'project_info', 'screenshot'
		]);
	});

	test('each tool definition has name, description, and inputSchema', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		for (const def of tools.getTools()) {
			assert.ok(def.name, `Tool missing name`);
			assert.ok(def.description, `${def.name} missing description`);
			assert.ok(def.inputSchema, `${def.name} missing inputSchema`);
			assert.ok(def.annotations, `${def.name} missing annotations`);
		}
	});

	test('tool annotations distinguish read-only and mutating tools', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const defs = Object.fromEntries(tools.getTools().map((def) => [def.name, def]));

		assert.strictEqual(defs.project_info.annotations.readOnlyHint, true);
		assert.strictEqual(defs.manage_asset.annotations.readOnlyHint, false);
		assert.strictEqual(defs.manage_asset.annotations.destructiveHint, true);
		assert.strictEqual(defs.profiler_snapshot.annotations.readOnlyHint, false);
		assert.strictEqual(defs.profiler_snapshot.annotations.destructiveHint, true);
		assert.strictEqual(defs.editor_lifecycle.annotations.readOnlyHint, false);
		assert.strictEqual(defs.editor_lifecycle.annotations.destructiveHint, true);
	});

	test('editor_lifecycle schema exposes fail-closed save and quit actions', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const editorLifecycle = tools.getTools().find((def) => def.name === 'editor_lifecycle');
		assert.ok(editorLifecycle, 'editor_lifecycle tool exists');
		assert.deepStrictEqual(editorLifecycle.inputSchema.properties.action.enum, ['status', 'save', 'saveAndQuit', 'getCodeOptimization', 'setCodeOptimization']);
		assert.deepStrictEqual(editorLifecycle.inputSchema.properties.mode.enum, ['Debug', 'Release']);
		assert.ok(editorLifecycle.inputSchema.properties.dryRun);
	});

	test('editor_lifecycle metadata keeps status readable and saveAndQuit destructive', () => {
		assert.strictEqual(isMutatingToolCall('editor_lifecycle', { action: 'status' }), false);
		assert.strictEqual(isMutatingToolCall('toolkit.editor_lifecycle', { action: 'getCodeOptimization' }), false);
		assert.strictEqual(isMutatingToolCall('toolkit.editor_lifecycle', { action: 'setCodeOptimization', mode: 'Debug' }), true);
		assert.strictEqual(isMutatingToolCall('editor_lifecycle', { action: 'save' }), true);
		assert.strictEqual(isDestructiveToolCall('editor_lifecycle', { action: 'save' }), false);
		assert.strictEqual(isDestructiveToolCall('editor_lifecycle', { action: 'saveAndQuit' }), true);
	});

	test('profiler_snapshot schema exposes session actions and detail options', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const profiler = tools.getTools().find((def) => def.name === 'profiler_snapshot');
		assert.ok(profiler, 'profiler_snapshot tool exists');
		assert.ok(profiler.inputSchema.properties.action.enum.includes('current'));
		assert.ok(profiler.inputSchema.properties.action.enum.includes('readConsoleTranscript'));
		assert.ok(profiler.inputSchema.properties.action.enum.includes('saveSession'));
		assert.ok(profiler.inputSchema.properties.includeRaw);
		assert.ok(profiler.inputSchema.properties.sessionId);
		assert.ok(profiler.inputSchema.properties.dryRun);
	});

	test('game_command schema exposes runtime command actions', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const gameCommand = tools.getTools().find((def) => def.name === 'game_command');
		assert.ok(gameCommand, 'game_command tool exists');
		assert.ok(gameCommand.inputSchema.properties.action.enum.includes('list'));
		assert.ok(gameCommand.inputSchema.properties.action.enum.includes('run'));
		assert.ok(gameCommand.inputSchema.properties.action.enum.includes('status'));
		assert.ok(gameCommand.inputSchema.properties.action.enum.includes('cancel'));
		assert.ok(gameCommand.inputSchema.properties.commandName);
		assert.ok(gameCommand.inputSchema.properties.runId);
		assert.ok(gameCommand.inputSchema.properties.args);
		assert.ok(gameCommand.inputSchema.properties.host.enum.includes('editorBatchmode'));
		assert.ok(gameCommand.inputSchema.properties.unityPath);
		assert.ok(gameCommand.inputSchema.properties.timeoutMs);
		assert.ok(gameCommand.inputSchema.properties.dryRun);
	});

	test('editor_validation schema exposes read and compile actions', () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const editorValidation = tools.getTools().find((def) => def.name === 'editor_validation');
		assert.ok(editorValidation, 'editor_validation tool exists');
		assert.ok(editorValidation.inputSchema.properties.action.enum.includes('list'));
		assert.ok(editorValidation.inputSchema.properties.action.enum.includes('status'));
		assert.ok(editorValidation.inputSchema.properties.action.enum.includes('sync_project_files'));
		assert.ok(editorValidation.inputSchema.properties.action.enum.includes('request_compile'));
		assert.ok(editorValidation.inputSchema.properties.action.enum.includes('sync_and_compile'));
		assert.ok(editorValidation.inputSchema.properties.dryRun);
	});

	await testAsync('handleToolCall returns isError when Unity does not respond (null)', async () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const result = await tools.handleToolCall('project_info', {});
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('did not respond'));
	});

	await testAsync('handleToolCall returns Unity result text on success', async () => {
		const tools = new UnityMcpTools({
			send() {},
			request: async () => ({ result: '{"version":"2022.3.1f1"}', error: false })
		});
		const result = await tools.handleToolCall('project_info', {});
		assert.ok(!result.isError, `isError should be falsy, got ${result.isError}`);
		assert.ok(result.content[0].text.includes('2022.3.1f1'));
	});

	await testAsync('handleToolCall stringifies Unity object results', async () => {
		const tools = new UnityMcpTools({
			send() {},
			request: async () => ({ result: { unityVersion: '6000.3.9f1', success: true } })
		});
		const result = await tools.handleToolCall('project_info', {});
		assert.ok(!result.isError, `isError should be falsy, got ${result.isError}`);
		assert.ok(result.content[0].text.includes('"unityVersion":"6000.3.9f1"'));
	});

	await testAsync('handleToolCall returns isError when Unity reports error', async () => {
		const tools = new UnityMcpTools({
			send() {},
			request: async () => ({ result: 'Scene not found', error: true })
		});
		const result = await tools.handleToolCall('manage_scene', { action: 'load', scenePath: 'bad' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('Scene not found'));
	});

	await testAsync('handleToolCall returns isError when Unity result has success=false', async () => {
		const tools = new UnityMcpTools({
			send() {},
			request: async () => ({ result: { success: false, error: 'Scene not found' } })
		});
		const result = await tools.handleToolCall('manage_scene', { action: 'load', path: 'bad' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('Scene not found'));
	});

	await testAsync('handleToolCall sends correct toolName and args to commandSender', async () => {
		const calls = [];
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				calls.push({ cmd, payload });
				return { result: 'ok', error: false };
			}
		});

		await tools.handleToolCall('play_mode', { action: 'enter' });

		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].cmd, 'mcpToolCall');
		assert.strictEqual(calls[0].payload.toolName, 'play_mode');
		assert.deepStrictEqual(calls[0].payload.args, { action: 'enter' });
	});

	await testAsync('profiler_snapshot current defaults are forwarded without requiring mutation approval', async () => {
		const calls = [];
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				calls.push({ cmd, payload });
				return { result: { success: true, session: { id: 'editor_1' } }, error: false };
			}
		});

		const result = await tools.handleToolCall('profiler_snapshot', {});

		assert.ok(!result.isError, `isError should be falsy, got ${result.isError}`);
		assert.strictEqual(calls[0].payload.toolName, 'profiler_snapshot');
		assert.deepStrictEqual(calls[0].payload.args, {});
		assert.ok(result.content[0].text.includes('editor_1'));
	});

	await testAsync('profiler_snapshot normalizes sessionId alias', async () => {
		const calls = [];
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				calls.push({ cmd, payload });
				return { result: { success: true }, error: false };
			}
		});

		await tools.handleToolCall('profiler_snapshot', { action: 'readSession', sessionId: 'play_123' });

		assert.deepStrictEqual(calls[0].payload.args, { action: 'readSession', sessionId: 'play_123', id: 'play_123' });
	});

	await testAsync('handleToolCall dryRun returns normalized command without sending to Unity', async () => {
		let requestCount = 0;
		const tools = new UnityMcpTools({
			send() {},
			request: async () => {
				requestCount++;
				return { result: 'should-not-run', error: false };
			}
		});

		const result = await tools.handleToolCall('manage_gameobject', {
			action: 'setTransform',
			name: 'Probe',
			entityId: '18446744073709551615',
			parentEntityId: '18446744073709551614',
			scale: { x: 2, y: 3, z: 4 },
			dryRun: true
		});
		const payload = JSON.parse(result.content[0].text);

		assert.strictEqual(requestCount, 0);
		assert.strictEqual(payload.dryRun, true);
		assert.strictEqual(payload.toolName, 'manage_gameobject');
		assert.deepStrictEqual(payload.args, { action: 'setTransform', name: 'Probe', entityId: '18446744073709551615', parentEntityId: '18446744073709551614', localScale: [2, 3, 4] });
	});

	await testAsync('editor_validation dryRun blocks compile actions but forwards status', async () => {
		const calls = [];
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				calls.push({ cmd, payload });
				return { result: { success: true, status: 'idle' }, error: false };
			}
		});

		const compileResult = await tools.handleToolCall('editor_validation', { action: 'sync_and_compile', dryRun: true });
		const compilePayload = JSON.parse(compileResult.content[0].text);
		assert.strictEqual(compilePayload.dryRun, true);
		assert.strictEqual(compilePayload.toolName, 'editor_validation');
		assert.deepStrictEqual(compilePayload.args, { action: 'sync_and_compile' });
		assert.strictEqual(calls.length, 0);

		await tools.handleToolCall('editor_validation', { action: 'status', dryRun: true });
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(calls[0].payload.toolName, 'editor_validation');
		assert.deepStrictEqual(calls[0].payload.args, { action: 'status' });
	});

	await testAsync('handleToolCall normalizes MCP schema args for Unity handlers', async () => {
		const calls = [];
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				calls.push({ cmd, payload });
				return { result: { success: true }, error: false };
			}
		});

		await tools.handleToolCall('manage_scene', { action: 'load', scenePath: 'Assets/Test.unity' });
		await tools.handleToolCall('manage_asset', { action: 'move', path: 'Assets/A.mat', newPath: 'Assets/B.mat' });
		await tools.handleToolCall('manage_asset', { action: 'rename', path: 'Assets/B.mat', newPath: 'Assets/Renamed.mat' });
		await tools.handleToolCall('manage_material', {
			action: 'setColor',
			path: 'Assets/M.mat',
			propertyName: '_Color',
			color: { r: 0.1, g: 0.2, b: 0.3, a: 1 }
		});
		await tools.handleToolCall('manage_gameobject', {
			action: 'setTransform',
			instanceId: 123,
			position: { x: 1, y: 2, z: 3 },
			rotation: { x: 0, y: 0, z: 0, w: 1 },
			scale: { x: 2, y: 2, z: 2 }
		});
		await tools.handleToolCall('manage_component', {
			action: 'setProperty',
			gameObjectName: 'Probe',
			propertyName: 'm_Name',
			propertyValue: 'ProbeRenamed'
		});
		await tools.handleToolCall('build_trigger', { buildPath: 'Builds/Test', development: true });
		await tools.handleToolCall('profiler_snapshot', { action: 'saveSession', sessionId: 'editor_123' });
		await tools.handleToolCall('game_command', { action: 'run', commandName: 'auth.select_us_east', runId: 'ignored' });

		assert.deepStrictEqual(calls[0].payload.args, { action: 'load', scenePath: 'Assets/Test.unity', path: 'Assets/Test.unity' });
		assert.deepStrictEqual(calls[1].payload.args, {
			action: 'move',
			path: 'Assets/A.mat',
			newPath: 'Assets/B.mat',
			source: 'Assets/A.mat',
			dest: 'Assets/B.mat'
		});
		assert.deepStrictEqual(calls[2].payload.args, {
			action: 'rename',
			path: 'Assets/B.mat',
			newPath: 'Assets/Renamed.mat',
			newName: 'Renamed'
		});
		assert.deepStrictEqual(calls[3].payload.args, {
			action: 'setColor',
			path: 'Assets/M.mat',
			propertyName: '_Color',
			property: '_Color',
			color: [0.1, 0.2, 0.3, 1]
		});
		assert.deepStrictEqual(calls[4].payload.args, {
			action: 'setTransform',
			instanceId: 123,
			position: [1, 2, 3],
			rotation: [0, 0, 0, 1],
			localScale: [2, 2, 2]
		});
		assert.deepStrictEqual(calls[5].payload.args, {
			action: 'setProperty',
			gameObjectName: 'Probe',
			name: 'Probe',
			propertyName: 'm_Name',
			propertyValue: 'ProbeRenamed',
			propertyPath: 'm_Name',
			valueString: 'ProbeRenamed'
		});
		assert.deepStrictEqual(calls[6].payload.args, { buildPath: 'Builds/Test', development: true, path: 'Builds/Test' });
		assert.deepStrictEqual(calls[7].payload.args, { action: 'saveSession', sessionId: 'editor_123', id: 'editor_123' });
		assert.deepStrictEqual(calls[8].payload.args, {
			action: 'run',
			commandName: 'auth.select_us_east',
			name: 'auth.select_us_east',
			runId: 'ignored',
			id: 'ignored'
		});
	});

	await testAsync('batch_execute runs operations in sequence', async () => {
		const callOrder = [];
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				callOrder.push(payload.toolName);
				return { result: `ok:${payload.toolName}`, error: false };
			}
		});

		const result = await tools.handleToolCall('batch_execute', {
			operations: [
				{ tool: 'play_mode', args: { action: 'enter' } },
				{ tool: 'screenshot', args: {} },
				{ tool: 'play_mode', args: { action: 'exit' } }
			]
		});

		assert.deepStrictEqual(callOrder, ['play_mode', 'screenshot', 'play_mode']);
		assert.strictEqual(result.isError, undefined);
		assert.ok(result.content[0].text.includes('[1/3] play_mode'));
		assert.ok(result.content[0].text.includes('[2/3] screenshot'));
		assert.ok(result.content[0].text.includes('[3/3] play_mode'));
	});

	await testAsync('batch_execute stops on first failure', async () => {
		let callCount = 0;
		const tools = new UnityMcpTools({
			send() {},
			request: async (cmd, payload) => {
				callCount++;
				if (payload.toolName === 'screenshot') return null;
				return { result: 'ok', error: false };
			}
		});

		const result = await tools.handleToolCall('batch_execute', {
			operations: [
				{ tool: 'play_mode', args: { action: 'enter' } },
				{ tool: 'screenshot', args: {} },
				{ tool: 'play_mode', args: { action: 'exit' } }
			]
		});

		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('Batch stopped at operation 2'));
		assert.strictEqual(callCount, 2, 'Third operation should not have been called');
	});

	await testAsync('batch_execute with empty operations returns error', async () => {
		const tools = new UnityMcpTools({ send() {}, request: async () => null });
		const result = await tools.handleToolCall('batch_execute', { operations: [] });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('No operations'));
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// mcp/server.ts (standalone MCP stdio)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testStandaloneMcpServer() {
	console.log('\n── mcp/server.ts (standalone stdio) ──');

	await testAsync('standalone bridge skips listeners without a toolkit pong and keeps data after the handshake', async () => {
		const { StandaloneUnityConnection } = require(path.join(outDir, 'mcp', 'standaloneConnection'));
		const replyOnPing = reply => net.createServer((socket) => socket.once('data', () => socket.write(reply)));
		const malformed = replyOnPing('Unity debugger listener\n');
		const wrongCommand = replyOnPing('{"command":"hello"}\n');
		const partialThenSilent = replyOnPing('{"command":"po');
		const bridge = net.createServer((socket) => socket.once('data', () => {
			socket.write('{"command":"po');
			setTimeout(() => socket.write('ng"}\n{"command":"consoleEntry","message":"after pong"}\n'), 20);
		}));
		const servers = [malformed, wrongCommand, partialThenSilent, bridge];
		const ports = [];
		for (const server of servers) {
			ports.push(await listenOnLocalhost(server));
		}
		const connection = new StandaloneUnityConnection(ports);

		try {
			const received = new Promise(resolve => connection.onMessage(resolve));
			connection.send('noop');
			const message = await received;
			assert.strictEqual(connection.port, ports[3]);
			assert.strictEqual(message.command, 'consoleEntry');
			assert.strictEqual(message.payload.message, 'after pong');
		} finally {
			connection.dispose();
			for (const server of servers) {
				await closeServer(server);
			}
		}
	});

	await testAsync('standalone bridge discards early console messages and requires pong and matching project', async () => {
		const { StandaloneUnityConnection } = require(path.join(outDir, 'mcp', 'standaloneConnection'));
		const projectPath = path.resolve('fixture', '游戏');
		const reached = [];
		const createBridge = (pong, reportedProject) => net.createServer(socket => {
			socket.setEncoding('utf8');
			let buffer = '';
			socket.on('data', chunk => {
				buffer += chunk;
				const lines = buffer.split('\n');
				buffer = lines.pop();
				for (const line of lines) {
					const message = JSON.parse(line);
					if (message.command === 'ping') {
						socket.write(JSON.stringify({ command: 'consoleEntry', message: 'connection opened' }) + '\n');
						socket.write(JSON.stringify({ command: pong }) + '\n');
					} else if (message.toolName === 'project_info') {
						socket.write(JSON.stringify({ command: 'mcpToolResult', _requestId: message._requestId, result: JSON.stringify({ projectPath: reportedProject }) }) + '\n');
					} else {
						reached.push(reportedProject);
						socket.write(JSON.stringify({ command: 'fixtureResult', _requestId: message._requestId }) + '\n');
					}
				}
			});
		});
		const servers = [createBridge('hello', projectPath), createBridge('pong', projectPath + '-other'), createBridge('pong', projectPath)];
		const ports = [];
		for (const server of servers) ports.push(await listenOnLocalhost(server));
		const connection = new StandaloneUnityConnection(ports, projectPath);
		try {
			const published = [];
			connection.onMessage(message => published.push(message));
			assert.strictEqual((await connection.request('fixtureOperation'))?.command, 'fixtureResult');
			assert.strictEqual(connection.port, ports[2]);
			assert.deepStrictEqual(reached, [projectPath]);
			assert.deepStrictEqual(published, []);
		} finally {
			connection.dispose();
			for (const server of servers) await closeServer(server);
		}
	});

	await testAsync('stdio server initializes and lists tools, resources, and prompts', async () => {
		const closedPort = await getUnusedPort();
		const server = startMcpServer({
			UNITY_CURSOR_TOOLKIT_MCP_PORTS: String(closedPort),
			UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY: '1'
		});

		try {
			const init = await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
			server.notify('notifications/initialized', {});
			assert.strictEqual(init.result.serverInfo.name, 'unity-cursor-toolkit');
			assert.ok(init.result.instructions.includes('Read-only mode is enabled'));

			const tools = await server.request('tools/list', {});
			const toolNames = tools.result.tools.map((tool) => tool.name);
			assert.ok(toolNames.includes('toolkit.project_info'));
			assert.ok(toolNames.includes('toolkit.read_console'));
			assert.ok(toolNames.includes('toolkit.profiler_snapshot'));
			assert.ok(toolNames.includes('toolkit.game_command'));
			assert.ok(toolNames.includes('toolkit.unity_context'));
			assert.ok(toolNames.includes('toolkit.viewport_stream'));
			const projectInfo = tools.result.tools.find((tool) => tool.name === 'toolkit.project_info');
			assert.strictEqual(projectInfo.annotations.readOnlyHint, true);

			const resources = await server.request('resources/list', {});
			const resourceUris = resources.result.resources.map((resource) => resource.uri);
			assert.ok(resourceUris.includes('unity://tools/catalog'));
			assert.ok(resourceUris.includes('unity://console/errors'));
			assert.ok(resourceUris.includes('unity://context/summary'));

			const prompts = await server.request('prompts/list', {});
			const promptNames = prompts.result.prompts.map((prompt) => prompt.name);
			assert.ok(promptNames.includes('diagnose_unity_errors'));
			assert.ok(promptNames.includes('safe_scene_edit_plan'));
		} finally {
			server.stop();
		}
	});

	await testAsync('read-only mode blocks mutating tools but allows dryRun', async () => {
		const closedPort = await getUnusedPort();
		const server = startMcpServer({
			UNITY_CURSOR_TOOLKIT_MCP_PORTS: String(closedPort),
			UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY: '1'
		});

		try {
			await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });

			const blocked = await server.request('tools/call', {
				name: 'play_mode',
				arguments: { action: 'enter' }
			});
			assert.strictEqual(blocked.result.isError, true);
			assert.ok(blocked.result.content[0].text.includes('blocked'));

			const optimizationWrite = await server.request('tools/call', {
				name: 'toolkit.editor_lifecycle', arguments: { action: 'setCodeOptimization', mode: 'Debug' }
			});
			assert.strictEqual(optimizationWrite.result.isError, true);
			assert.ok(optimizationWrite.result.content[0].text.includes('blocked'));

			const dryRun = await server.request('tools/call', {
				name: 'manage_gameobject',
				arguments: {
					action: 'setTransform',
					name: 'Probe',
					position: { x: 1, y: 2, z: 3 },
					dryRun: true
				}
			});
			const payload = JSON.parse(dryRun.result.content[0].text);
			assert.strictEqual(payload.dryRun, true);
			assert.deepStrictEqual(payload.args.position, [1, 2, 3]);

			const profilerCurrent = await server.request('tools/call', {
				name: 'profiler_snapshot',
				arguments: { action: 'current' }
			});
			assert.strictEqual(profilerCurrent.result.isError, true);
			assert.ok(profilerCurrent.result.content[0].text.includes('Unity did not respond'));

			const profilerTranscript = await server.request('tools/call', {
				name: 'profiler_snapshot',
				arguments: { action: 'readConsoleTranscript', sessionId: 'editor_123' }
			});
			assert.strictEqual(profilerTranscript.result.isError, true);
			assert.ok(profilerTranscript.result.content[0].text.includes('Unity did not respond'));

			const profilerBlocked = await server.request('tools/call', {
				name: 'profiler_snapshot',
				arguments: { action: 'clearSessions' }
			});
			assert.strictEqual(profilerBlocked.result.isError, true);
			assert.ok(profilerBlocked.result.content[0].text.includes('blocked'));

			const gameCommandList = await server.request('tools/call', {
				name: 'game_command',
				arguments: {}
			});
			assert.strictEqual(gameCommandList.result.isError, true);
			assert.ok(gameCommandList.result.content[0].text.includes('Unity did not respond'));

			const gameCommandBlocked = await server.request('tools/call', {
				name: 'game_command',
				arguments: { action: 'run', commandName: 'auth.select_us_east' }
			});
			assert.strictEqual(gameCommandBlocked.result.isError, true);
			assert.ok(gameCommandBlocked.result.content[0].text.includes('blocked'));
		} finally {
			server.stop();
		}
	});

	await testAsync('missing Unity connection returns clean tool error', async () => {
		const closedPort = await getUnusedPort();
		const server = startMcpServer({ UNITY_CURSOR_TOOLKIT_MCP_PORTS: String(closedPort) });

		try {
			await server.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
			const response = await server.request('tools/call', { name: 'project_info', arguments: {} });
			assert.strictEqual(response.result.isError, true);
			assert.ok(response.result.content[0].text.includes('Unity did not respond'));
		} finally {
			server.stop();
		}
	});

	await testAsync('client config snippets include supported MCP client shapes', async () => {
		const { createMcpClientConfigSnippets } = require(path.join(outDir, 'mcp', 'clientConfig'));
		const snippets = createMcpClientConfigSnippets({
			serverPath: '/ext/out/mcp/server.js',
			projectPath: '/project',
			readOnly: true
		});

		assert.strictEqual(JSON.parse(snippets.cursorClaude).mcpServers['unity-cursor-toolkit'].command, 'node');
		assert.strictEqual(JSON.parse(snippets.vscode).servers['unity-cursor-toolkit'].type, 'stdio');
		assert.strictEqual(JSON.parse(snippets.zed).context_servers['unity-cursor-toolkit'].env.UNITY_CURSOR_TOOLKIT_PROJECT_PATH, '/project');
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// debug/launchJsonGenerator.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testLaunchJsonGenerator() {
	console.log('\n── debug/launchJsonGenerator.ts ──');
	const { generateLaunchJson } = require(path.join(outDir, 'debug', 'launchJsonGenerator'));

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-test-'));

	await testAsync('concurrent first-use calls create one launch.json with both runtimes when undetermined', async () => {
		const projectPath = path.join(tmpDir, 'p1');
		fs.mkdirSync(projectPath, { recursive: true });

		await Promise.all(Array.from({ length: 8 }, () => generateLaunchJson(projectPath)));

		const launchPath = path.join(projectPath, '.vscode', 'launch.json');
		assert.ok(fs.existsSync(launchPath), 'launch.json should be created');

		const content = JSON.parse(fs.readFileSync(launchPath, 'utf-8'));
		assert.strictEqual(content.version, '0.2.0');
		assert.strictEqual(content.configurations.length, 4);
		assert.strictEqual(content.configurations[0].name, 'Attach to Unity Editor');
		assert.strictEqual(content.configurations[0].type, 'unityCursorToolkit.debug');
		assert.strictEqual(content.configurations[0].request, 'attach');
		assert.strictEqual(content.configurations[0].debugPort, 56000);
		assert.strictEqual(content.configurations[1].name, 'Attach to Unity Player');
		assert.strictEqual(content.configurations[2].type, 'unity-coreclr');
		assert.strictEqual(content.configurations[3].target, 'player');
	});

	await testAsync('merges into existing launch.json without duplicating', async () => {
		const projectPath = path.join(tmpDir, 'p2');
		const vscodePath = path.join(projectPath, '.vscode');
		fs.mkdirSync(vscodePath, { recursive: true });

		fs.writeFileSync(path.join(vscodePath, 'launch.json'), JSON.stringify({
			version: '0.2.0',
			configurations: [
				{ name: 'Attach to Unity Editor', type: 'unityCursorToolkit.debug', request: 'attach', debugPort: 56000 },
				{ name: 'My Custom Config', type: 'node', request: 'launch' }
			]
		}));

		await generateLaunchJson(projectPath);

		const content = JSON.parse(fs.readFileSync(path.join(vscodePath, 'launch.json'), 'utf-8'));
		assert.strictEqual(content.configurations.length, 5);
		const names = content.configurations.map(c => c.name);
		assert.ok(names.includes('My Custom Config'), 'Preserves custom config');
		assert.ok(names.includes('Attach to Unity Player'), 'Adds missing Player config');
		assert.ok(names.includes('Attach to Unity Editor (CoreCLR)'), 'Adds missing CoreCLR config');
		assert.ok(names.includes('Attach to Unity Player (CoreCLR)'), 'Adds missing CoreCLR Player config');
	});

	await testAsync('no-op when all Unity configs already exist', async () => {
		const projectPath = path.join(tmpDir, 'p3');
		const vscodePath = path.join(projectPath, '.vscode');
		fs.mkdirSync(vscodePath, { recursive: true });

		const original = JSON.stringify({
			version: '0.2.0',
			configurations: [
				{ name: 'Attach to Unity Editor', type: 'unityCursorToolkit.debug', request: 'attach' },
				{ name: 'Attach to Unity Player', type: 'unityCursorToolkit.debug', request: 'attach' },
				{ name: 'Attach to Unity Editor (CoreCLR)', type: 'unity-coreclr', request: 'attach' },
				{ name: 'Attach to Unity Player (CoreCLR)', type: 'unity-coreclr', request: 'attach', target: 'player' }
			]
		});
		fs.writeFileSync(path.join(vscodePath, 'launch.json'), original);

		await generateLaunchJson(projectPath);

		const after = fs.readFileSync(path.join(vscodePath, 'launch.json'), 'utf-8');
		assert.strictEqual(after, original, 'File should not be modified');
	});

	await testAsync('launch.json merge preserves JSONC comments, custom settings, BOM and CRLF', async () => {
		const projectPath = path.join(tmpDir, 'p4');
		const vscodePath = path.join(projectPath, '.vscode');
		const launch = path.join(vscodePath, 'launch.json');
		const original = [
			'\uFEFF{',
			'  // Keep workspace settings.',
			'  "configurations": [',
			'    { "name": "Attach to Unity Editor", "debugPort": 56031, }, // Keep custom port.',
			'  ],',
			'  "compounds": [{ "name": "Workspace", "configurations": ["Attach to Unity Editor"] }],',
			'}',
			''
		].join('\r\n');
		const createDirectory = fs.promises.mkdir;
		fs.promises.mkdir = async (...args) => {
			const result = await createDirectory(...args);
			if (args[0] === vscodePath) fs.writeFileSync(launch, original, { flag: 'wx' });
			return result;
		};
		try {
			await generateLaunchJson(projectPath);
		} finally {
			fs.promises.mkdir = createDirectory;
		}
		const updated = fs.readFileSync(launch, 'utf8');
		const errors = [];
		const merged = require('jsonc-parser').parse(updated.slice(1), errors, { allowTrailingComma: true });
		assert.deepStrictEqual(errors, []);
		assert.ok(updated.startsWith('\uFEFF{\r\n'));
		assert.ok(!updated.replace(/\r\n/g, '').includes('\n'));
		assert.ok(updated.includes('// Keep workspace settings.'));
		assert.ok(updated.includes('// Keep custom port.'));
		assert.deepStrictEqual(merged.compounds, [{ name: 'Workspace', configurations: ['Attach to Unity Editor'] }]);
		assert.strictEqual(merged.version, '0.2.0');
		assert.deepStrictEqual(merged.configurations.map(config => [config.name, config.debugPort]),
			[['Attach to Unity Editor', 56031], ['Attach to Unity Player', 56000], ['Attach to Unity Editor (CoreCLR)', undefined],
				['Attach to Unity Player (CoreCLR)', undefined]]);
		await generateLaunchJson(projectPath);
		assert.strictEqual(fs.readFileSync(launch, 'utf8'), updated);
	});

	await testAsync('invalid or ambiguous launch.json stays byte-for-byte unchanged', async () => {
		const projectPath = path.join(tmpDir, 'p5');
		const vscodePath = path.join(projectPath, '.vscode');
		fs.mkdirSync(vscodePath, { recursive: true });
		const launch = path.join(vscodePath, 'launch.json');
		for (const original of ['{{{not valid json', '{"configurations":false}', '{"configurations":[],"configurations":[]}']) {
			fs.writeFileSync(launch, original);
			await assert.rejects(generateLaunchJson(projectPath), /Cannot update .vscode\/launch.json/);
			assert.strictEqual(fs.readFileSync(launch, 'utf8'), original);
		}
	});

	fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/moduleLoader.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testModuleLoader() {
	console.log('\n── core/moduleLoader.ts ──');
	const { ModuleLoader } = require(path.join(outDir, 'core', 'moduleLoader'));

	const makeCtx = () => ({
		commandSender: {}, extensionContext: {}, connectionManager: {},
		registerMessageHandler() {}, registerToolProvider() {},
		registerStatusBarContributor() {}, registerCommand() {}
	});

	await testAsync('activates modules in registration order', async () => {
		const loader = new ModuleLoader();
		const log = [];

		loader.register({ id: 'a', activate: async () => { log.push('a:on'); }, deactivate: async () => { log.push('a:off'); } });
		loader.register({ id: 'b', activate: async () => { log.push('b:on'); }, deactivate: async () => { log.push('b:off'); } });

		await loader.activateAll(makeCtx());
		assert.deepStrictEqual(log, ['a:on', 'b:on']);

		await loader.deactivateAll();
		assert.deepStrictEqual(log, ['a:on', 'b:on', 'b:off', 'a:off']);
	});

	await testAsync('deactivates in reverse order', async () => {
		const loader = new ModuleLoader();
		const deactivateOrder = [];

		loader.register({ id: 'x', activate: async () => {}, deactivate: async () => { deactivateOrder.push('x'); } });
		loader.register({ id: 'y', activate: async () => {}, deactivate: async () => { deactivateOrder.push('y'); } });
		loader.register({ id: 'z', activate: async () => {}, deactivate: async () => { deactivateOrder.push('z'); } });

		await loader.activateAll(makeCtx());
		await loader.deactivateAll();

		assert.deepStrictEqual(deactivateOrder, ['z', 'y', 'x']);
	});

	await testAsync('activation error does not block subsequent modules', async () => {
		const loader = new ModuleLoader();
		const log = [];

		loader.register({ id: 'bad', activate: async () => { throw new Error('boom'); }, deactivate: async () => { log.push('bad:off'); } });
		loader.register({ id: 'good', activate: async () => { log.push('good:on'); }, deactivate: async () => { log.push('good:off'); } });

		await loader.activateAll(makeCtx());
		assert.ok(log.includes('good:on'), 'Good module still activated');

		await loader.deactivateAll();
		assert.ok(log.includes('good:off'), 'Good module deactivated');
		assert.ok(!log.includes('bad:off'), 'Bad module never in active list');
	});

	test('static capture is owned by the Unity Editor', () => {
		const editor = path.join(__dirname, '../../Packages/com.rankupgames.unity-cursor-toolkit/Editor');
		const bridge = fs.readFileSync(path.join(editor, 'HotReloadHandler.cs'), 'utf8');
		const collector = fs.readFileSync(path.join(editor, 'Core/StaticSnapshotter.cs'), 'utf8');
		assert.ok(!bridge.includes('configureStatics'), 'TCP cannot change capture consent');
		assert.ok(!collector.includes('BroadcastToClients'), 'Snapshots and diffs stay in the Editor');
		const settings = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).contributes.configuration[0].properties;
		assert.ok(Object.keys(settings).every(key => !key.startsWith('unityCursorToolkit.statics.')));
	});

	await testAsync('disabled module is skipped (config returns false)', async () => {
		const origGetConfig = vscode.workspace.getConfiguration;
		vscode.workspace.getConfiguration = () => ({
			get: (key, def) => key === 'skipped.enabled' ? false : def
		});

		const loader = new ModuleLoader();
		const log = [];

		loader.register({ id: 'skipped', activate: async () => { log.push('skipped'); }, deactivate: async () => {} });
		loader.register({ id: 'active', activate: async () => { log.push('active'); }, deactivate: async () => {} });

		await loader.activateAll(makeCtx());
		assert.ok(!log.includes('skipped'), 'Disabled module should not activate');
		assert.ok(log.includes('active'));

		vscode.workspace.getConfiguration = origGetConfig;
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// debug/debugAdapter.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testDebugAdapter() {
	console.log('\n── debug/debugAdapter.ts ──');
	const { UnityDebugSession, UnityDebugAdapterDescriptorFactory } = require(path.join(outDir, 'debug', 'debugAdapter'));

	test('initialize: returns capabilities + fires initialized event', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 1, command: 'initialize', arguments: {} });

		assert.strictEqual(messages.length, 2);
		assert.strictEqual(messages[0].command, 'initialize');
		assert.strictEqual(messages[0].success, true);
		assert.ok(messages[0].body.supportsConfigurationDoneRequest);
		assert.ok(messages[0].body.supportsConditionalBreakpoints);
		assert.ok(messages[0].body.supportsEvaluateForHover);
		assert.strictEqual(messages[1].event, 'initialized');

		session.dispose();
	});

	test('attach: reports success', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 2, command: 'attach', arguments: { port: 56000 } });

		assert.strictEqual(messages[0].command, 'attach');
		assert.strictEqual(messages[0].success, true);
		session.dispose();
	});

	test('setBreakpoints: returns verified breakpoints at correct lines', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({
			type: 'request', seq: 3, command: 'setBreakpoints',
			arguments: {
				source: { path: '/project/Assets/Scripts/Player.cs' },
				breakpoints: [{ line: 10 }, { line: 25 }, { line: 42 }]
			}
		});

		const bps = messages[0].body.breakpoints;
		assert.strictEqual(bps.length, 3);
		assert.strictEqual(bps[0].verified, true);
		assert.strictEqual(bps[0].line, 10);
		assert.strictEqual(bps[1].line, 25);
		assert.strictEqual(bps[2].line, 42);

		session.dispose();
	});

	test('threads: returns at least Main Thread', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 4, command: 'threads' });

		assert.ok(messages[0].body.threads.length >= 1);
		assert.strictEqual(messages[0].body.threads[0].name, 'Main Thread');

		session.dispose();
	});

	test('stackTrace: returns stub frames', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 5, command: 'stackTrace', arguments: { threadId: 1 } });

		assert.ok(messages[0].body.stackFrames.length >= 1);
		session.dispose();
	});

	test('scopes: returns Local scope', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 6, command: 'scopes', arguments: { frameId: 1 } });

		assert.strictEqual(messages[0].body.scopes[0].name, 'Local');
		session.dispose();
	});

	test('continue/next/stepIn/stepOut all respond success', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		for (const cmd of ['continue', 'next', 'stepIn', 'stepOut']) {
			messages.length = 0;
			session.handleMessage({ type: 'request', seq: 10, command: cmd, arguments: {} });
			assert.strictEqual(messages[0].success, true, `${cmd} should succeed`);
		}

		session.dispose();
	});

	test('disconnect: sends response + terminated event', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 20, command: 'disconnect', arguments: {} });

		const response = messages.find(m => m.command === 'disconnect');
		const terminated = messages.find(m => m.event === 'terminated');
		assert.ok(response && response.success);
		assert.ok(terminated);

		session.dispose();
	});

	test('unknown command returns failure response', () => {
		const session = new UnityDebugSession();
		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));

		session.handleMessage({ type: 'request', seq: 30, command: 'bogusCommand', arguments: {} });

		assert.strictEqual(messages[0].success, false);
		assert.ok(messages[0].message.includes('Unknown command'));

		session.dispose();
	});

	test('setConfiguration updates port from config', () => {
		const session = new UnityDebugSession();
		session.setConfiguration({ type: 'unityCursorToolkit.debug', request: 'attach', debugPort: 12345, name: 'test' });

		const messages = [];
		session.onDidSendMessage((msg) => messages.push(msg));
		session.handleMessage({ type: 'request', seq: 40, command: 'attach', arguments: {} });

		assert.strictEqual(messages[0].success, true);
		session.dispose();
	});

	test('DescriptorFactory creates inline adapter with correct port', () => {
		const factory = new UnityDebugAdapterDescriptorFactory(() => ({ isCoreCLR: false, hasDomainReload: true, source: 'legacy' }));
		const descriptor = factory.createDebugAdapterDescriptor(
			{ configuration: { type: 'unityCursorToolkit.debug', request: 'attach', debugPort: 99999, name: 'test' } },
			undefined
		);

		assert.ok(descriptor instanceof vscode.DebugAdapterInlineImplementation);
		assert.ok(descriptor.adapter instanceof UnityDebugSession);
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// hot-reload/fileWatcher.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testFileWatcher() {
	console.log('\n── hot-reload/fileWatcher.ts ──');
	const { FileWatcher } = require(path.join(outDir, 'hot-reload', 'fileWatcher'));

	await testAsync('enable() creates watchers, disable() cleans up', async () => {
		const sent = [];
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			onStateChanged: new MockEventEmitter().event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};

		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();

		assert.ok(_lastCreatedWatcher, 'Should have created a file system watcher');
		assert.strictEqual(_allCreatedWatchers.length, 1, 'Only the scoped C# watcher should be active');
		assert.strictEqual(_lastCreatedWatcher.globPattern, '**/{Assets,Packages}/**/*.cs');

		watcher.disable();
		watcher.enable();
		watcher.disable();
	});

	await testAsync('debounces rapid changes into single refresh', () => withFakeTimers(async (clock) => {
		const sent = [];
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			onStateChanged: new MockEventEmitter().event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};

		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();

		const csWatcher = _allCreatedWatchers[0];

		csWatcher._fireChange({ fsPath: '/project/Assets/Scripts/Player.cs' });
		csWatcher._fireChange({ fsPath: '/project/Assets/Scripts/Enemy.cs' });
		csWatcher._fireChange({ fsPath: '/project/Assets/Scripts/Player.cs' });

		assert.strictEqual(sent.length, 0, 'Should not send yet (debouncing)');

		clock.runNextTimeout();

		assert.strictEqual(sent.length, 1, `Should send exactly 1 refresh, got ${sent.length}`);
		assert.strictEqual(sent[0].cmd, 'refresh');
		assert.ok(sent[0].payload.files.includes('/project/Assets/Scripts/Player.cs'));
		assert.ok(sent[0].payload.files.includes('/project/Assets/Scripts/Enemy.cs'));
		assert.strictEqual(sent[0].payload.files.length, 2, 'Deduplicates Player.cs');

		watcher.dispose();
	}));

	await testAsync('pending files reset after each refresh', () => withFakeTimers(async (clock) => {
		const sent = [];
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};

		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();
		const csWatcher = _allCreatedWatchers[0];

		csWatcher._fireChange({ fsPath: '/project/Assets/A.cs' });
		clock.runNextTimeout();
		assert.strictEqual(sent.length, 1);
		assert.deepStrictEqual(sent[0].payload.files, ['/project/Assets/A.cs']);

		csWatcher._fireChange({ fsPath: '/project/Packages/com.example/B.cs' });
		clock.runNextTimeout();
		assert.strictEqual(sent.length, 2);
		assert.deepStrictEqual(sent[1].payload.files, ['/project/Packages/com.example/B.cs']);

		watcher.dispose();
	}));

	await testAsync('disable cancels pending debounce', () => withFakeTimers(async (clock) => {
		const sent = [];
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};

		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();
		const csWatcher = _allCreatedWatchers[0];

		csWatcher._fireChange({ fsPath: '/project/Assets/A.cs' });
		watcher.disable();

		assert.strictEqual(clock.activeTimeouts().length, 0, 'Disable should clear the pending debounce timer');
		assert.strictEqual(sent.length, 0, 'Disable should cancel pending refresh');
	}));

	await testAsync('ignores generated folders and project-file regeneration', async () => {
		const sent = [];
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};

		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();
		const csWatcher = _allCreatedWatchers[0];

		for (const fsPath of [
			'/project/Library/PackageCache/Generated.cs',
			'/project/Temp/Generated.cs',
			'/project/Obj/Generated.cs',
			'/project/.git/Generated.cs',
			'/project/Project.csproj',
			'/project/Project.sln',
			'/project/Other/OutsideAssets.cs'
		]) {
			csWatcher._fireChange({ fsPath });
		}

		assert.strictEqual(sent.length, 0, 'Generated and project files must not trigger Unity refresh');
		watcher.dispose();
	});

	await testAsync('caps pending changed-file details during a large burst', () => withFakeTimers(async (clock) => {
		const sent = [];
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			send(cmd, payload) { sent.push({ cmd, payload }); }
		};

		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();
		const csWatcher = _allCreatedWatchers[0];
		for (let i = 0; i < 1_010; i++) {
			csWatcher._fireChange({ fsPath: `/project/Assets/Generated/File${i}.cs` });
		}

		clock.runNextTimeout();
		assert.strictEqual(sent.length, 1);
		assert.strictEqual(sent[0].payload.files.length, 1_000);
		watcher.dispose();
	}));

	test('enable is idempotent (does not create duplicate watchers)', () => {
		const mockConn = {
			onMessage: new MockEventEmitter().event,
			send() {}
		};
		_allCreatedWatchers = [];
		const watcher = new FileWatcher(mockConn);
		watcher.enable();
		const countAfterFirst = _allCreatedWatchers.length;
		watcher.enable();
		const countAfterSecond = _allCreatedWatchers.length;
		assert.strictEqual(countAfterFirst, countAfterSecond, 'Second enable() should not create more watchers');
		watcher.dispose();
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// core/statusBarController.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testStatusBarController() {
	console.log('\n── core/statusBarController.ts ──');
	const { StatusBarController } = require(path.join(outDir, 'core', 'statusBarController'));
	const { ConnectionState } = require(path.join(outDir, 'core', 'types'));

	function makeController(getRuntimeCapabilities) {
		const ctx = createMockExtensionContext();
		const ctrl = new StatusBarController(ctx, getRuntimeCapabilities);
		const connectItem = ctx.subscriptions[0];
		const quickAccessItem = ctx.subscriptions[1];
		return { ctrl, connectItem, quickAccessItem, cliItem: ctx.subscriptions[2] };
	}

	test('Disconnected (no project): shows "Unity Attach" with plug icon', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.update(ConnectionState.Disconnected, null);

		assert.ok(connectItem.text.includes('plug') || connectItem.text.includes('Unity Attach'), `Got: ${connectItem.text}`);
		assert.strictEqual(connectItem.command, 'unity-cursor-toolkit.startConnection');
		assert.strictEqual(connectItem.color, undefined, 'No color when disconnected without project');
		ctrl.dispose();
	});

	test('Disconnected (with project): shows project name with warning background', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.setProjectName('MyGame');
		ctrl.update(ConnectionState.Disconnected, null);

		assert.ok(connectItem.text.includes('MyGame'));
		assert.ok(connectItem.backgroundColor instanceof vscode.ThemeColor);
		assert.strictEqual(connectItem.command, 'unity-cursor-toolkit.startConnection');
		ctrl.dispose();
	});

	test('Connected: shows capability-selected reload mode through compilation and clears it on reconnect', () => {
		const { parseRuntimeCapabilities } = require(path.join(outDir, 'core', 'runtimeCapabilities'));
		let payload;
		const { ctrl, connectItem } = makeController(() => parseRuntimeCapabilities(payload));
		try {
			for (const [info, mode] of [
				[undefined, 'Reload unavailable'],
				[{}, 'Mono reload'],
				[{ unityVersion: '7000.0.0a7', runtime: { isCoreCLR: false, hasDomainReload: true } }, 'Mono reload'],
				[{ unityVersion: '6000.3.9f1', runtime: { isCoreCLR: true, hasDomainReload: false } }, 'Unity reload'],
				[{ runtime: {} }, 'Reload unavailable'],
				[{ runtime: { isCoreCLR: false, hasDomainReload: false } }, 'Reload unavailable']
			]) {
				payload = info;
				ctrl.update(ConnectionState.Connected, 55500);
				assert.ok(connectItem.text.includes(mode), 'Status bar omitted the active reload mode');
				assert.ok(connectItem.tooltip.includes(mode));
				assert.ok(connectItem.tooltip.includes('55500'));
				assert.ok(connectItem.color instanceof vscode.ThemeColor);
				assert.strictEqual(connectItem.command, 'unity-cursor-toolkit.stopConnection');
				for (const success of [true, false]) {
					ctrl.showCompilationResult(success, 1, 1);
					assert.ok(connectItem.text.includes(mode), 'Compilation result lost the reload mode');
				}
				for (const state of [ConnectionState.Reconnecting, ConnectionState.Disconnected]) {
					ctrl.update(state, null);
					assert.ok(!connectItem.text.includes(mode));
					assert.ok(!connectItem.tooltip.includes(mode));
				}
			}
		} finally { ctrl.dispose(); }
	});

	test('Connecting: shows sync spinner, hides quick access', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.update(ConnectionState.Connecting, null);

		assert.ok(connectItem.text.includes('sync~spin') || connectItem.text.includes('connecting'));
		assert.ok(connectItem.tooltip.includes('Connecting'));
		ctrl.dispose();
	});

	test('Reconnecting: shows reconnecting tooltip', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.update(ConnectionState.Reconnecting, null);

		assert.ok(connectItem.tooltip.includes('Reconnecting'));
		ctrl.dispose();
	});


	for (const [name, result, text] of [
		['found', { ok: true, data: { version: '1.0.0-beta.12', expectedVersion: '1.0.0-beta.12' }, binaryPath: '/fixture/unity' }, 'CLI 1.0.0-beta.12'],
		['missing', { ok: false, error: { code: 'cli_not_found', message: 'Not found', recovery: 'Set path' } }, 'CLI not found'],
		['mismatch', { ok: false, binaryPath: '/fixture/unity', error: { code: 'version_mismatch', foundVersion: '1.0.0-beta.11', message: 'Expected pinned version', recovery: 'Select pinned binary' } }, 'CLI 1.0.0-beta.11']
	]) {
		test('CLI status ' + name + ' remains distinct from bridge and compilation state', () => {
			const { ctrl, cliItem, connectItem } = makeController();
			ctrl.setUnityCliStatus(result);
			assert.ok(cliItem.text.includes(text));
			assert.strictEqual(cliItem.command, 'unity-cursor-toolkit.doctor');
			ctrl.update(ConnectionState.Connected, 55500);
			ctrl.showCompilationResult(true, 0, 0);
			assert.ok(cliItem.text.includes(text));
			assert.ok(connectItem.text.includes('Unity'));
			if (result.binaryPath) { assert.ok(cliItem.tooltip.includes(result.binaryPath)); }
			ctrl.dispose();
		});
	}

	test('showCompilationResult success: check icon, green', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.showCompilationResult(true, 0, 0);

		assert.ok(connectItem.text.includes('check'));
		assert.ok(connectItem.color instanceof vscode.ThemeColor);
		ctrl.dispose();
	});

	test('showCompilationResult success with warnings', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.showCompilationResult(true, 0, 3);

		assert.ok(connectItem.text.includes('3 warning'));
		ctrl.dispose();
	});

	test('showCompilationResult failure: error icon, error count', () => {
		const { ctrl, connectItem } = makeController();
		ctrl.showCompilationResult(false, 5, 2);

		assert.ok(connectItem.text.includes('error'));
		assert.ok(connectItem.text.includes('5 error'));
		ctrl.dispose();
	});

	test('state transitions update text between calls', () => {
		const { ctrl, connectItem } = makeController();

		ctrl.update(ConnectionState.Connected, 55500);
		const connectedText = connectItem.text;

		ctrl.update(ConnectionState.Disconnected, null);
		const disconnectedText = connectItem.text;

		assert.notStrictEqual(connectedText, disconnectedText, 'Text should change between states');
		ctrl.dispose();
	});
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// project/csprojGenerator.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testCsprojGenerator() {
	console.log('\n── project/csprojGenerator.ts ──');
	const { hasCsprojFiles } = require(path.join(outDir, 'project', 'csprojGenerator'));

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-csproj-'));

	test('hasCsprojFiles returns false for empty directory', () => {
		assert.strictEqual(hasCsprojFiles(tmpDir), false);
	});

	test('hasCsprojFiles returns true when .csproj exists', () => {
		fs.writeFileSync(path.join(tmpDir, 'Assembly-CSharp.csproj'), '<Project/>');
		assert.strictEqual(hasCsprojFiles(tmpDir), true);
	});

	test('hasCsprojFiles returns false for non-existent path', () => {
		assert.strictEqual(hasCsprojFiles('/nonexistent/path/xyz'), false);
	});

	fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// project/folderTemplates.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testFolderTemplates() {
	console.log('\n── project/folderTemplates.ts ──');
	const { pickAndGenerateTemplate } = require(path.join(outDir, 'project', 'folderTemplates'));
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-folder-templates-'));
	const original = {
		folders: vscode.workspace.workspaceFolders,
		quickPick: vscode.window.showQuickPick,
		folderPick: vscode.window.showWorkspaceFolderPick,
		warning: vscode.window.showWarningMessage,
		error: vscode.window.showErrorMessage
	};
	const folder = name => {
		const root = path.join(tmpDir, name);
		fs.mkdirSync(root, { recursive: true });
		return { uri: vscode.Uri.file(root), name };
	};
	const generated = root => fs.existsSync(path.join(root, 'Assets', 'Scripts'));
	const run = async ({ folders, linked, template = 'Standard', pickFolder, onTemplatePick }) => {
		const prompts = [], warnings = [], errors = [];
		vscode.workspace.workspaceFolders = folders;
		vscode.window.showWorkspaceFolderPick = async () => { prompts.push('folder'); return pickFolder; };
		vscode.window.showQuickPick = async items => {
			prompts.push('template');
			onTemplatePick?.();
			return items.find(item => item.label === template);
		};
		vscode.window.showWarningMessage = async message => { warnings.push(message); };
		vscode.window.showErrorMessage = async message => { errors.push(message); };
		await pickAndGenerateTemplate(() => linked.current);
		return { prompts, warnings, errors };
	};

	try {
		await testAsync('folder structure targets the linked nested Unity project', async () => {
			const workspace = folder('linked-workspace');
			const project = path.join(workspace.uri.fsPath, 'Game');
			fs.mkdirSync(path.join(project, 'Assets'), { recursive: true });
			const { prompts } = await run({ folders: [workspace, folder('linked-other')], linked: { current: project } });
			assert.deepStrictEqual(prompts, ['template']);
			assert.ok(generated(project));
			assert.ok(!generated(workspace.uri.fsPath));
		});

		await testAsync('folder structure uses the only workspace folder when unlinked', async () => {
			const only = folder('single');
			const { prompts } = await run({ folders: [only], linked: {} });
			assert.deepStrictEqual(prompts, ['template']);
			assert.ok(generated(only.uri.fsPath));
		});

		await testAsync('folder structure requires a target choice for several unlinked folders', async () => {
			const first = folder('multi-first'), second = folder('multi-second');
			const { prompts } = await run({ folders: [first, second], linked: {}, pickFolder: second });
			assert.deepStrictEqual(prompts, ['folder', 'template']);
			assert.ok(generated(second.uri.fsPath));
			assert.ok(!generated(first.uri.fsPath));
		});

		await testAsync('cancelled folder structure prompts write nothing', async () => {
			const first = folder('cancel-first'), second = folder('cancel-second');
			const folderCancel = await run({ folders: [first, second], linked: {}, pickFolder: undefined });
			assert.deepStrictEqual(folderCancel.prompts, ['folder']);
			await run({ folders: [first], linked: {}, template: 'Missing' });
			assert.ok(!generated(first.uri.fsPath));
			assert.ok(!generated(second.uri.fsPath));
		});

		await testAsync('folder structure refuses a project relink before writing folders', async () => {
			const before = folder('relink-before'), after = folder('relink-after');
			const linked = { current: before.uri.fsPath };
			const relinked = await run({ folders: [before, after], linked, onTemplatePick: () => { linked.current = after.uri.fsPath; } });
			const unlinked = { current: undefined };
			const newlyLinked = await run({ folders: [before, after], linked: unlinked, pickFolder: before, onTemplatePick: () => { unlinked.current = after.uri.fsPath; } });
			const originalStat = fs.promises.stat;
			linked.current = before.uri.fsPath;
			fs.promises.stat = async (file, ...args) => {
				if (file === path.join(before.uri.fsPath, 'Assets')) linked.current = after.uri.fsPath;
				return originalStat(file, ...args);
			};
			let relinkedDuringCheck;
			try {
				relinkedDuringCheck = await run({ folders: [before, after], linked });
			} finally {
				fs.promises.stat = originalStat;
			}
			assert.deepStrictEqual([...relinked.warnings, ...newlyLinked.warnings, ...relinkedDuringCheck.warnings],
				Array(3).fill('Linked Unity project changed. Run Generate Folder Structure again.'));
			assert.ok(!generated(before.uri.fsPath));
			assert.ok(!generated(after.uri.fsPath));
		});

		await testAsync('folder structure reports file conflicts before creating any folder', async () => {
			const only = folder('conflict');
			const root = only.uri.fsPath;
			fs.mkdirSync(path.join(root, 'Assets', 'Audio'), { recursive: true });
			fs.writeFileSync(path.join(root, 'Assets', 'Scripts'), 'file');
			fs.writeFileSync(path.join(root, 'Assets', 'Audio', 'SFX'), 'file');
			fs.writeFileSync(path.join(root, 'Assets', 'Plugins'), 'file');
			const { errors } = await run({ folders: [only], linked: {} });
			assert.deepStrictEqual(errors, ['Cannot generate the Standard template. Files block '
				+ 'Assets/Scripts, Assets/Audio/SFX, Assets/Plugins. Move or rename the files, then run Generate Folder Structure again.']);
			assert.deepStrictEqual(fs.readdirSync(path.join(root, 'Assets')).sort(), ['Audio', 'Plugins', 'Scripts']);
			assert.deepStrictEqual(fs.readdirSync(path.join(root, 'Assets', 'Audio')), ['SFX']);

			fs.rmSync(path.join(root, 'Assets'), { recursive: true });
			fs.mkdirSync(path.join(root, 'Assets', 'Scripts'), { recursive: true });
			const infos = [];
			const originalInfo = vscode.window.showInformationMessage;
			vscode.window.showInformationMessage = async message => { infos.push(message); };
			try {
				assert.deepStrictEqual((await run({ folders: [only], linked: {} })).errors, []);
			} finally {
				vscode.window.showInformationMessage = originalInfo;
			}
			assert.deepStrictEqual(infos, ['Generated Standard template: 13 folders created.']);
			assert.ok(fs.statSync(path.join(root, 'Assets', 'Audio', 'SFX')).isDirectory());
		});
	} finally {
		vscode.workspace.workspaceFolders = original.folders;
		vscode.window.showQuickPick = original.quickPick;
		vscode.window.showWorkspaceFolderPick = original.folderPick;
		vscode.window.showWarningMessage = original.warning;
		vscode.window.showErrorMessage = original.error;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// project/metaManager.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testMetaManager() {
	console.log('\n── project/metaManager.ts ──');
	const { MetaManager } = require(path.join(outDir, 'project', 'metaManager'));

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-meta-'));

	await testAsync('applyMetaExclusions creates .cursorindexingignore', async () => {
		const projectPath = path.join(tmpDir, 'p1');
		fs.mkdirSync(projectPath);

		await MetaManager.applyMetaExclusions(projectPath);

		const ignorePath = path.join(projectPath, '.cursorindexingignore');
		assert.ok(fs.existsSync(ignorePath), '.cursorindexingignore should exist');

		const content = fs.readFileSync(ignorePath, 'utf-8');
		assert.ok(content.includes('*.meta'), 'Should contain *.meta pattern');
	});

	await testAsync('applyMetaExclusions does not overwrite existing file', async () => {
		const projectPath = path.join(tmpDir, 'p2');
		fs.mkdirSync(projectPath);
		fs.writeFileSync(path.join(projectPath, '.cursorindexingignore'), 'custom\n');

		const origExistsSync = fs.existsSync;
		fs.existsSync = () => false; // A concurrent creator wins after any existence check.
		try {
			await MetaManager.applyMetaExclusions(projectPath);
		} finally {
			fs.existsSync = origExistsSync;
		}

		const content = fs.readFileSync(path.join(projectPath, '.cursorindexingignore'), 'utf-8');
		assert.strictEqual(content, 'custom\n', 'Should not overwrite existing');
	});

	await testAsync('applyMetaExclusions propagates ignore file errors other than an existing file', async () => {
		await assert.rejects(MetaManager.applyMetaExclusions(path.join(tmpDir, 'missing-project')), { code: 'ENOENT' });
	});

	await testAsync('resolveMetaFile reads .meta file from workspace', async () => {
		const projectPath = path.join(tmpDir, 'p3');
		const assetsPath = path.join(projectPath, 'Assets', 'Scripts');
		fs.mkdirSync(assetsPath, { recursive: true });
		fs.writeFileSync(path.join(projectPath, 'Assets', 'Scripts', 'Player.cs.meta'), 'fileFormatVersion: 2\nguid: abc123\n');

		const origFolders = vscode.workspace.workspaceFolders;
		vscode.workspace.workspaceFolders = [{ uri: { fsPath: projectPath }, name: 'test' }];

		const manager = new MetaManager();
		const content = await manager.resolveMetaFile('Assets/Scripts/Player.cs');

		assert.ok(content, 'Should find meta file');
		assert.ok(content.includes('guid: abc123'));

		manager.dispose();
		vscode.workspace.workspaceFolders = origFolders;
	});

	await testAsync('resolveMetaFile returns null for missing .meta', async () => {
		const projectPath = path.join(tmpDir, 'p4');
		fs.mkdirSync(projectPath);

		const origFolders = vscode.workspace.workspaceFolders;
		vscode.workspace.workspaceFolders = [{ uri: { fsPath: projectPath }, name: 'test' }];

		const manager = new MetaManager();
		const content = await manager.resolveMetaFile('Assets/Scripts/Missing.cs');

		assert.strictEqual(content, null);
		manager.dispose();
		vscode.workspace.workspaceFolders = origFolders;
	});

	await testAsync('resolveMetaFile blocks paths outside the workspace', async () => {
		const projectPath = path.join(tmpDir, 'p-traversal');
		fs.mkdirSync(projectPath);
		fs.writeFileSync(path.join(tmpDir, 'Outside.cs.meta'), 'guid: outside\n');

		const origFolders = vscode.workspace.workspaceFolders;
		vscode.workspace.workspaceFolders = [{ uri: { fsPath: projectPath }, name: 'test' }];

		const manager = new MetaManager();
		const content = await manager.resolveMetaFile('../Outside.cs');

		assert.strictEqual(content, null);
		manager.dispose();
		vscode.workspace.workspaceFolders = origFolders;
	});

	await testAsync('Resolve Meta File prompt reads typed paths from the linked nested Unity project', async () => {
		const workspacePath = path.join(tmpDir, 'linked-workspace');
		const projectPath = path.join(workspacePath, 'Game');
		fs.mkdirSync(path.join(projectPath, 'Assets'), { recursive: true });
		fs.mkdirSync(path.join(workspacePath, 'Assets'), { recursive: true });
		fs.writeFileSync(path.join(projectPath, 'Assets', 'Player.cs.meta'), 'guid: linked\n');
		fs.writeFileSync(path.join(workspacePath, 'Assets', 'Player.cs.meta'), 'guid: workspace\n');
		fs.writeFileSync(path.join(workspacePath, 'Assets', 'Outside.cs.meta'), 'guid: outside-linked\n');
		const originals = [vscode.workspace.workspaceFolders, vscode.window.showInputBox, vscode.window.showWarningMessage, vscode.workspace.openTextDocument];
		const linked = { current: projectPath };
		const opened = [], warnings = [];
		let typed = '', onPrompt;
		vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(workspacePath), name: 'test' }];
		vscode.window.showInputBox = async () => { onPrompt?.(); return typed; };
		vscode.window.showWarningMessage = async message => { warnings.push(message); };
		vscode.workspace.openTextDocument = async options => { opened.push(options.content); return {}; };
		const manager = new MetaManager(() => linked.current);
		const resolve = async (value, asset) => { typed = value; await manager.resolveMetaInteractive(asset); };
		try {
			await resolve('Assets/Player.cs');
			await resolve(path.join(workspacePath, 'Assets', 'Player.cs'));
			await resolve(undefined, vscode.Uri.file(path.join(workspacePath, 'Assets', 'Player.cs')));
			assert.deepStrictEqual(opened, ['guid: linked\n', 'guid: workspace\n', 'guid: workspace\n']);
			assert.deepStrictEqual(warnings, []);

			await resolve('Assets/Outside.cs');
			await resolve('../Assets/Outside.cs');
			onPrompt = () => { linked.current = workspacePath; };
			await resolve('Assets/Player.cs');
			onPrompt = undefined;
			assert.strictEqual(opened.length, 3);
			assert.deepStrictEqual(warnings, [
				'Meta file not found for: Assets/Outside.cs',
				'Meta file not found for: ../Assets/Outside.cs',
				'Linked Unity project changed. Run Resolve Meta File again.'
			]);

			linked.current = undefined;
			await resolve('Assets/Outside.cs');
			assert.strictEqual(opened.at(-1), 'guid: outside-linked\n');
		} finally {
			manager.dispose();
			[vscode.workspace.workspaceFolders, vscode.window.showInputBox, vscode.window.showWarningMessage, vscode.workspace.openTextDocument] = originals;
		}
	});

	await testAsync('handleAssetDeleted removes companion .meta file', async () => {
		const projectPath = path.join(tmpDir, 'p5');
		fs.mkdirSync(projectPath, { recursive: true });

		const assetPath = path.join(projectPath, 'Player.cs');
		const metaPath = assetPath + '.meta';
		fs.writeFileSync(assetPath, '// code');
		fs.writeFileSync(metaPath, 'guid: xyz\n');

		assert.ok(fs.existsSync(metaPath), 'Meta should exist before delete');

		const origFolders = vscode.workspace.workspaceFolders;
		vscode.workspace.workspaceFolders = [{ uri: { fsPath: projectPath }, name: 'test' }];

		const manager = new MetaManager();
		const fsWatcher = _lastCreatedWatcher;

		await fsWatcher._fireDelete({ fsPath: assetPath });

		assert.ok(!fs.existsSync(metaPath), 'Meta file should be deleted');

		manager.dispose();
		vscode.workspace.workspaceFolders = origFolders;
	});

	await testAsync('handleAssetDeleted is no-op when companion .meta does not exist', async () => {
		const projectPath = path.join(tmpDir, 'p6');
		fs.mkdirSync(projectPath, { recursive: true });

		const assetPath = path.join(projectPath, 'Player.cs');
		fs.writeFileSync(assetPath, '// code');

		const origFolders = vscode.workspace.workspaceFolders;
		vscode.workspace.workspaceFolders = [{ uri: { fsPath: projectPath }, name: 'test' }];

		const manager = new MetaManager();
		const fsWatcher = _lastCreatedWatcher;

		await fsWatcher._fireDelete({ fsPath: assetPath });

		assert.ok(fs.existsSync(assetPath), 'Asset file should still exist (only meta is deleted)');

		manager.dispose();
		vscode.workspace.workspaceFolders = origFolders;
	});

	fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// project/projectHandler.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testProjectHandler() {
	console.log('\n── project/projectHandler.ts ──');
	const {
		initializeUnityProjectHandler,
		hasLinkedUnityProject,
		getLinkedProjectPath,
		isScriptInstalledInLinkedProject,
		isUpmPackageInstalled,
		getInstalledUpmVersion,
		injectUpmPackage,
		handleUnityProjectSetup,
		detectLegacyScripts,
		getCurrentProjectUri,
		clearLinkedProjectOnExit
	} = require(path.join(outDir, 'project', 'projectHandler'));

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-proj-'));

	test('hasLinkedUnityProject returns false without context', () => {
		assert.strictEqual(hasLinkedUnityProject(), false);
	});

	test('getLinkedProjectPath returns undefined without context', () => {
		assert.strictEqual(getLinkedProjectPath(), undefined);
	});

	await testAsync('after init with context, can link and detect Unity project', async () => {
		const unityProject = path.join(tmpDir, 'MyGame');
		fs.mkdirSync(path.join(unityProject, 'Assets'), { recursive: true });

		const ctx = createMockExtensionContext(tmpDir);
		initializeUnityProjectHandler(ctx);

		assert.strictEqual(hasLinkedUnityProject(), false, 'No project linked yet');

		ctx.workspaceState.update('unityCursorToolkit.currentProjectUri', vscode.Uri.file(unityProject).toString());

		assert.strictEqual(hasLinkedUnityProject(), true, 'Should detect linked project');
		assert.strictEqual(getLinkedProjectPath(), unityProject);
	});

	await testAsync('UNITY_CURSOR_TOOLKIT_PROJECT_PATH links proof workspaces without prior state', async () => {
		const unityProject = path.join(tmpDir, 'EnvGame');
		fs.mkdirSync(path.join(unityProject, 'Assets'), { recursive: true });

		const ctx = createMockExtensionContext(tmpDir);
		initializeUnityProjectHandler(ctx);
		const previousProjectPath = process.env.UNITY_CURSOR_TOOLKIT_PROJECT_PATH;
		process.env.UNITY_CURSOR_TOOLKIT_PROJECT_PATH = unityProject;
		try {
			assert.strictEqual(hasLinkedUnityProject(), true, 'Env project path should count as a linked Unity project');
			assert.strictEqual(getLinkedProjectPath(), unityProject);
		} finally {
			if (previousProjectPath === undefined) {
				delete process.env.UNITY_CURSOR_TOOLKIT_PROJECT_PATH;
			} else {
				process.env.UNITY_CURSOR_TOOLKIT_PROJECT_PATH = previousProjectPath;
			}
		}
	});

	await testAsync('hasLinkedUnityProject returns false for path without Assets', async () => {
		const noAssets = path.join(tmpDir, 'NotUnity');
		fs.mkdirSync(noAssets, { recursive: true });

		const ctx = createMockExtensionContext(tmpDir);
		initializeUnityProjectHandler(ctx);
		ctx.workspaceState.update('unityCursorToolkit.currentProjectUri', vscode.Uri.file(noAssets).toString());

		assert.strictEqual(hasLinkedUnityProject(), false);
	});

	await testAsync('isScriptInstalledInLinkedProject checks manifest.json for UPM package', async () => {
		const project = path.join(tmpDir, 'ScriptCheck');
		const packagesDir = path.join(project, 'Packages');
		fs.mkdirSync(path.join(project, 'Assets'), { recursive: true });
		fs.mkdirSync(packagesDir, { recursive: true });

		const ctx = createMockExtensionContext(tmpDir);
		initializeUnityProjectHandler(ctx);
		ctx.workspaceState.update('unityCursorToolkit.currentProjectUri', vscode.Uri.file(project).toString());

		assert.strictEqual(isScriptInstalledInLinkedProject(), false, 'No manifest yet');

		fs.writeFileSync(path.join(packagesDir, 'manifest.json'), JSON.stringify({
			dependencies: { 'com.rankupgames.unity-cursor-toolkit': '1.0.0' }
		}));
		assert.strictEqual(isScriptInstalledInLinkedProject(), true, 'UPM package detected in manifest');
	});

	await testAsync('isUpmPackageInstalled returns false for missing manifest', async () => {
		const noManifest = path.join(tmpDir, 'NoManifest');
		fs.mkdirSync(noManifest, { recursive: true });
		assert.strictEqual(isUpmPackageInstalled(noManifest), false);
	});

	await testAsync('getInstalledUpmVersion extracts version from manifest', async () => {
		const project = path.join(tmpDir, 'VersionCheck');
		const packagesDir = path.join(project, 'Packages');
		fs.mkdirSync(packagesDir, { recursive: true });
		fs.writeFileSync(path.join(packagesDir, 'manifest.json'), JSON.stringify({
			dependencies: { 'com.rankupgames.unity-cursor-toolkit': '1.2.3' }
		}));
		assert.strictEqual(getInstalledUpmVersion(project), '1.2.3');
	});

	await testAsync('getInstalledUpmVersion returns null when package missing', async () => {
		const project = path.join(tmpDir, 'VersionMissing');
		const packagesDir = path.join(project, 'Packages');
		fs.mkdirSync(packagesDir, { recursive: true });
		fs.writeFileSync(path.join(packagesDir, 'manifest.json'), JSON.stringify({
			dependencies: { 'com.other.package': '2.0.0' }
		}));
		assert.strictEqual(getInstalledUpmVersion(project), null);
	});

	await testAsync('project setup preserves local and Git package pins while offering registry updates', async () => {
		const project = path.join(tmpDir, 'PackageSource');
		const manifest = path.join(project, 'Packages', 'manifest.json');
		fs.mkdirSync(path.join(project, 'Assets'), { recursive: true });
		fs.mkdirSync(path.dirname(manifest), { recursive: true });
		const packageName = 'com.rankupgames.unity-cursor-toolkit';
		const writeDependency = version => fs.writeFileSync(manifest, JSON.stringify({ dependencies: { [packageName]: version } }));
		const localPackage = `file:${packageName}`;
		const gitPackage = 'https://github.com/example/toolkit.git?path=/Packages/toolkit#test-pin';
		const previousFolders = vscode.workspace.workspaceFolders;
		const previousMessage = vscode.window.showInformationMessage;
		vscode.workspace.workspaceFolders = [{ name: 'PackageSource', uri: vscode.Uri.file(project) }];
		try {
			for (const [version, prompted, expected, replacement] of [
				[localPackage, false, localPackage],
				[gitPackage, false, gitPackage],
				['1.0.1', false, '1.0.1'],
				['0.9.0', true, '1.0.0'],
				['0.9.0', true, gitPackage, gitPackage]
			]) {
				initializeUnityProjectHandler(createMockExtensionContext(tmpDir));
				writeDependency(version);
				const before = fs.readFileSync(manifest, 'utf8');
				const prompts = [];
				vscode.window.showInformationMessage = async (_message, ...buttons) => {
					if (!buttons.includes('Update')) return;
					prompts.push(buttons);
					if (replacement) writeDependency(replacement);
					return 'Update';
				};
				assert.strictEqual(await handleUnityProjectSetup(), true);
				assert.strictEqual(getLinkedProjectPath(), project);
				assert.deepStrictEqual(prompts, prompted ? [['Update', 'Skip']] : [], version);
				assert.strictEqual(getInstalledUpmVersion(project), expected);
				if (!prompted) assert.strictEqual(fs.readFileSync(manifest, 'utf8'), before);
			}
		} finally {
			vscode.workspace.workspaceFolders = previousFolders;
			vscode.window.showInformationMessage = previousMessage;
		}
	});

	await testAsync('injectUpmPackage adds scoped registry and dependency', async () => {
		const project = path.join(tmpDir, 'InjectTest');
		const packagesDir = path.join(project, 'Packages');
		fs.mkdirSync(packagesDir, { recursive: true });
		fs.writeFileSync(path.join(packagesDir, 'manifest.json'), JSON.stringify({
			dependencies: { 'com.unity.textmeshpro': '3.0.0' }
		}, null, 2));

		const result = injectUpmPackage(project);
		assert.strictEqual(result, true, 'Inject should succeed');

		const manifest = JSON.parse(fs.readFileSync(path.join(packagesDir, 'manifest.json'), 'utf8'));
		assert.strictEqual(manifest.dependencies['com.rankupgames.unity-cursor-toolkit'], '1.0.0');
		assert.ok(Array.isArray(manifest.scopedRegistries), 'Should have scopedRegistries');
		assert.strictEqual(manifest.scopedRegistries[0].url, 'https://package.openupm.com');
		assert.ok(manifest.scopedRegistries[0].scopes.includes('com.rankupgames'));
	});

	await testAsync('injectUpmPackage merges scope into existing OpenUPM registry', async () => {
		const project = path.join(tmpDir, 'InjectMerge');
		const packagesDir = path.join(project, 'Packages');
		fs.mkdirSync(packagesDir, { recursive: true });
		fs.writeFileSync(path.join(packagesDir, 'manifest.json'), JSON.stringify({
			scopedRegistries: [{
				name: 'OpenUPM',
				url: 'https://package.openupm.com',
				scopes: ['com.other.package']
			}],
			dependencies: {}
		}, null, 2));

		injectUpmPackage(project);

		const manifest = JSON.parse(fs.readFileSync(path.join(packagesDir, 'manifest.json'), 'utf8'));
		assert.strictEqual(manifest.scopedRegistries.length, 1, 'Should not duplicate registry');
		assert.ok(manifest.scopedRegistries[0].scopes.includes('com.rankupgames'), 'Scope merged');
		assert.ok(manifest.scopedRegistries[0].scopes.includes('com.other.package'), 'Existing scope preserved');
	});

	await testAsync('injectUpmPackage is idempotent', async () => {
		const project = path.join(tmpDir, 'InjectIdempotent');
		const packagesDir = path.join(project, 'Packages');
		fs.mkdirSync(packagesDir, { recursive: true });
		fs.writeFileSync(path.join(packagesDir, 'manifest.json'), JSON.stringify({
			dependencies: { 'com.rankupgames.unity-cursor-toolkit': '1.0.0' }
		}, null, 2));

		const result = injectUpmPackage(project);
		assert.strictEqual(result, true, 'Already installed returns true');
	});

	await testAsync('injectUpmPackage returns false without manifest', async () => {
		const noManifest = path.join(tmpDir, 'InjectNoManifest');
		fs.mkdirSync(noManifest, { recursive: true });
		assert.strictEqual(injectUpmPackage(noManifest), false);
	});

	await testAsync('detectLegacyScripts finds old scripts in Assets/Editor', async () => {
		const project = path.join(tmpDir, 'LegacyCheck');
		const editorPath = path.join(project, 'Assets', 'Editor');
		fs.mkdirSync(editorPath, { recursive: true });
		fs.writeFileSync(path.join(editorPath, 'HotReloadHandler.cs'), '// old');
		fs.writeFileSync(path.join(editorPath, 'ConsoleToCursor.cs'), '// old');

		const legacy = detectLegacyScripts(project);
		assert.strictEqual(legacy.length, 2);
		assert.ok(legacy.includes('HotReloadHandler.cs'));
		assert.ok(legacy.includes('ConsoleToCursor.cs'));
	});

	await testAsync('detectLegacyScripts returns empty when no legacy scripts', async () => {
		const project = path.join(tmpDir, 'NoLegacy');
		fs.mkdirSync(path.join(project, 'Assets', 'Editor'), { recursive: true });

		const legacy = detectLegacyScripts(project);
		assert.strictEqual(legacy.length, 0);
	});

	await testAsync('clearLinkedProjectOnExit removes stored URI', async () => {
		const project = path.join(tmpDir, 'ClearTest');
		fs.mkdirSync(path.join(project, 'Assets'), { recursive: true });

		const ctx = createMockExtensionContext(tmpDir);
		initializeUnityProjectHandler(ctx);
		ctx.workspaceState.update('unityCursorToolkit.currentProjectUri', vscode.Uri.file(project).toString());

		assert.strictEqual(hasLinkedUnityProject(), true);

		clearLinkedProjectOnExit();

		assert.strictEqual(getCurrentProjectUri(), undefined);
	});

	await testAsync('Explorer previews metadata for the selected workspace asset and the palette still prompts', async () => {
		const { ProjectModule } = require(path.join(outDir, 'project', 'index'));
		const manifest = require('../package.json');
		const commandId = 'unity-cursor-toolkit.resolveMeta';
		assert.ok(manifest.contributes.menus['explorer/context'].some(item => item.command === commandId));

		const assetPath = path.join('Assets', 'Player Settings.asset');
		const folders = ['first', 'second'].map(name => {
			const root = path.join(tmpDir, name);
			const asset = path.join(root, assetPath);
			fs.mkdirSync(path.dirname(asset), { recursive: true });
			fs.writeFileSync(asset, '');
			fs.writeFileSync(asset + '.meta', 'guid: ' + name);
			return { uri: vscode.Uri.file(root) };
		});
		const originalFolders = vscode.workspace.workspaceFolders;
		const originalInput = vscode.window.showInputBox;
		const originalShow = vscode.window.showTextDocument;
		const commands = new Map();
		const previews = [];
		let prompts = 0;
		const projectModule = new ProjectModule();
		vscode.workspace.workspaceFolders = folders;
		vscode.window.showInputBox = async () => { prompts++; return assetPath; };
		vscode.window.showTextDocument = async (document, options) => previews.push([document.getText(), options.preview]);
		try {
			await projectModule.activate({
				extensionContext: createMockExtensionContext(tmpDir),
				registerCommand: (name, run) => commands.set(name, run),
				registerToolProvider() {},
				registerStatusBarContributor() {}
			});
			const resolveMeta = commands.get(commandId);
			await resolveMeta(vscode.Uri.joinPath(folders[1].uri, assetPath));
			assert.deepStrictEqual(previews, [['guid: second', true]]);
			assert.strictEqual(prompts, 0);

			await resolveMeta();
			assert.strictEqual(prompts, 1);
			assert.deepStrictEqual(previews[1], ['guid: first', true]);
		} finally {
			await projectModule.deactivate();
			vscode.workspace.workspaceFolders = originalFolders;
			vscode.window.showInputBox = originalInput;
			vscode.window.showTextDocument = originalShow;
		}
	});

	await testAsync('Open Project creates the folder workspace once and keeps one created during the check', async () => {
		const { openOrCreateWorkspace } = require(path.join(outDir, 'project', 'welcomePanel'));
		const folder = path.join(tmpDir, 'Race Game');
		const workspacePath = path.join(folder, 'Race Game.code-workspace');
		fs.mkdirSync(folder, { recursive: true });
		const originalOpen = vscode.window.showOpenDialog;
		const originalExecute = vscode.commands.executeCommand;
		const originalWrite = fs.promises.writeFile;
		const opened = [];
		vscode.window.showOpenDialog = async () => [vscode.Uri.file(folder)];
		vscode.commands.executeCommand = async (id, uri) => opened.push([id, uri.fsPath]);
		try {
			await openOrCreateWorkspace();
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(workspacePath, 'utf-8')), { folders: [{ path: '.' }], settings: {} });

			fs.rmSync(workspacePath);
			const userWorkspace = '{ "folders": [{ "path": "." }], "settings": { "editor.tabSize": 2 } }';
			fs.promises.writeFile = async (...args) => {
				fs.writeFileSync(workspacePath, userWorkspace);
				return originalWrite.apply(fs.promises, args);
			};
			await openOrCreateWorkspace();
			assert.strictEqual(fs.readFileSync(workspacePath, 'utf-8'), userWorkspace);
			assert.deepStrictEqual(opened, [['vscode.openFolder', workspacePath], ['vscode.openFolder', workspacePath]]);

			fs.promises.writeFile = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
			await assert.rejects(openOrCreateWorkspace(), { code: 'EACCES' });
			vscode.window.showOpenDialog = async () => undefined;
			await openOrCreateWorkspace();
			assert.strictEqual(opened.length, 2);
		} finally {
			fs.promises.writeFile = originalWrite;
			vscode.window.showOpenDialog = originalOpen;
			vscode.commands.executeCommand = originalExecute;
		}
	});

	fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// project/projectMcpTools.ts
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testProjectMcpTools() {
	console.log('\n── project/projectMcpTools.ts ──');
	const { ProjectMcpTools } = require(path.join(outDir, 'project', 'projectMcpTools'));
	const { MetaManager } = require(path.join(outDir, 'project', 'metaManager'));

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-pmcp-'));
	const projectPath = path.join(tmpDir, 'project');
	fs.mkdirSync(path.join(projectPath, 'Assets', 'Scripts'), { recursive: true });
	fs.writeFileSync(path.join(projectPath, 'Assets', 'Scripts', 'Test.cs.meta'), 'guid: test123\n');
	fs.writeFileSync(path.join(tmpDir, 'Outside.cs.meta'), 'guid: outside\n');

	const origFolders = vscode.workspace.workspaceFolders;
	vscode.workspace.workspaceFolders = [{ uri: { fsPath: projectPath }, name: 'test' }];

	const manager = new MetaManager();
	const tools = new ProjectMcpTools(manager);

	test('getTools returns resolve_meta', () => {
		const defs = tools.getTools();
		assert.strictEqual(defs.length, 1);
		assert.strictEqual(defs[0].name, 'resolve_meta');
	});

	await testAsync('resolve_meta returns .meta content', async () => {
		const result = await tools.handleToolCall('resolve_meta', { assetPath: 'Assets/Scripts/Test.cs' });
		assert.ok(!result.isError, `Should succeed: ${result.content[0]?.text}`);
		assert.ok(result.content[0].text.includes('guid: test123'));
	});

	await testAsync('resolve_meta returns error for missing file', async () => {
		const result = await tools.handleToolCall('resolve_meta', { assetPath: 'Assets/Missing.cs' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('No .meta file'));
	});

	await testAsync('resolve_meta returns error for empty assetPath', async () => {
		const result = await tools.handleToolCall('resolve_meta', { assetPath: '' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('required'));
	});

	await testAsync('resolve_meta returns error for non-string assetPath', async () => {
		const result = await tools.handleToolCall('resolve_meta', { assetPath: 123 });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('required'));
	});

	await testAsync('resolve_meta blocks asset paths outside the workspace', async () => {
		const result = await tools.handleToolCall('resolve_meta', { assetPath: '../Outside.cs' });
		assert.strictEqual(result.isError, true);
		assert.ok(result.content[0].text.includes('No .meta file'));
	});

	await testAsync('unknown tool returns error', async () => {
		const result = await tools.handleToolCall('nonexistent', {});
		assert.strictEqual(result.isError, true);
	});

	manager.dispose();
	vscode.workspace.workspaceFolders = origFolders;
	fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// console/consolePanel.ts (pure logic only)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

async function testConsolePanelLogic() {
	console.log('\n── console/consolePanel.ts (logic) ──');
	const { ConsolePanelProvider } = require(path.join(outDir, 'console', 'consolePanel'));
	const { ConsoleBridge } = require(path.join(outDir, 'console', 'consoleBridge'));

	const emitter = new MockEventEmitter();
	const bridge = new ConsoleBridge({ onMessage: emitter.event });
	const panel = new ConsolePanelProvider(bridge);

	emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Error', message: 'NullRef in Player', stackTrace: 'at Player.Update() (Assets/Scripts/Player.cs:42)', timestamp: '2026-01-01T12:00:00Z' } });
	emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Warning', message: 'Shader not found', stackTrace: '', timestamp: '2026-01-01T12:00:01Z' } });
	emitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'Player spawned', stackTrace: '', timestamp: '2026-01-01T12:00:02Z' } });

	await testAsync('copyToClipboard captures formatted text', async () => {
		let clipboardContent = '';
		const origWrite = vscode.env.clipboard.writeText;
		vscode.env.clipboard.writeText = async (text) => { clipboardContent = text; };

		await panel.copyToClipboard();

		assert.ok(clipboardContent.includes('Unity Console Output:'));
		assert.ok(clipboardContent.includes('[ERROR]'));
		assert.ok(clipboardContent.includes('NullRef in Player'));
		assert.ok(clipboardContent.includes('[WARNING]'));
		assert.ok(clipboardContent.includes('Shader not found'));
		assert.ok(clipboardContent.includes('[LOG]'));
		assert.ok(clipboardContent.includes('Player spawned'));

		vscode.env.clipboard.writeText = origWrite;
	});

	await testAsync('snapshot generates structured markdown', async () => {
		let clipboardContent = '';
		const origWrite = vscode.env.clipboard.writeText;
		vscode.env.clipboard.writeText = async (text) => { clipboardContent = text; };

		await panel.snapshot();

		assert.ok(clipboardContent.includes('## Unity Console Snapshot'));
		assert.ok(clipboardContent.includes('### Errors (1)'));
		assert.ok(clipboardContent.includes('NullRef in Player'));
		assert.ok(clipboardContent.includes('### Warnings (1)'));
		assert.ok(clipboardContent.includes('Shader not found'));
		assert.ok(clipboardContent.includes('### Recent Logs'));

		vscode.env.clipboard.writeText = origWrite;
	});

	await testAsync('snapshot filters stackTrace lines to Assets/ paths', async () => {
		let clipboardContent = '';
		const origWrite = vscode.env.clipboard.writeText;
		vscode.env.clipboard.writeText = async (text) => { clipboardContent = text; };

		await panel.snapshot();

		assert.ok(clipboardContent.includes('Assets/Scripts/Player.cs:42'));

		vscode.env.clipboard.writeText = origWrite;
	});

	await testAsync('snapshot lists asserts as errors and keeps Windows Assets\\ stack lines', async () => {
		const localEmitter = new MockEventEmitter();
		const localPanel = new ConsolePanelProvider(new ConsoleBridge({ onMessage: localEmitter.event }));
		localEmitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Assert', message: 'Health must be positive', stackTrace: 'UnityEngine.Debug:Assert (bool)\nPlayer:Hit () (at Assets\\Scripts\\Player.cs:12)\nTool:Run () (at Packages\\com.game.tools\\Tool.cs:4)\nCache:Run () (at ./Library/PackageCache/com.unity.x/Cache.cs:3)\nExternal:Run () (at /other/Packages/com.game.tools/External.cs:5)', timestamp: '2026-01-01T12:00:00Z' } });
		localEmitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Warning', message: 'Slow frame', stackTrace: 'UnityEngine.Debug:LogWarning (object)\nFrame:Tick () (at Assets\\Scripts\\Frame.cs:7)', timestamp: '2026-01-01T12:00:01Z' } });
		let clipboardContent = '';
		const origWrite = vscode.env.clipboard.writeText;
		vscode.env.clipboard.writeText = async (text) => { clipboardContent = text; };
		try {
			await localPanel.snapshot();
		} finally {
			vscode.env.clipboard.writeText = origWrite;
		}
		const [errorSection, warningSection] = clipboardContent.split('### Warnings');
		assert.ok(errorSection.includes('### Errors (1)\n[ERROR] Health must be positive\n  -> Player:Hit () (at Assets\\Scripts\\Player.cs:12)\n  -> Tool:Run () (at Packages\\com.game.tools\\Tool.cs:4)\n'));
		assert.ok(warningSection.startsWith(' (1)\n[WARN] Slow frame\n  -> Frame:Tick () (at Assets\\Scripts\\Frame.cs:7)\n'));
		assert.ok(!clipboardContent.includes('UnityEngine.Debug'));
		assert.ok(!clipboardContent.includes('PackageCache'));
		assert.ok(!clipboardContent.includes('External:Run'));
	});

	await testAsync('clear resets entries (verified via snapshot)', async () => {
		let beforeClear = '';
		const origWrite = vscode.env.clipboard.writeText;
		vscode.env.clipboard.writeText = async (text) => { beforeClear = text; };
		await panel.snapshot();
		assert.ok(beforeClear.includes('### Errors'), 'Before clear: errors section should exist');

		panel.clear();

		let afterClear = '';
		vscode.env.clipboard.writeText = async (text) => { afterClear = text; };
		await panel.snapshot();
		assert.ok(!afterClear.includes('### Errors'), 'After clear: errors section should be gone');
		assert.ok(!afterClear.includes('NullRef in Player'), 'After clear: entries should be gone');

		vscode.env.clipboard.writeText = origWrite;
	});

	await testAsync('snapshot after clear shows no sections', async () => {
		let clipboardContent = '';
		const origWrite = vscode.env.clipboard.writeText;
		vscode.env.clipboard.writeText = async (text) => { clipboardContent = text; };

		await panel.snapshot();

		assert.ok(!clipboardContent.includes('### Errors'));
		assert.ok(!clipboardContent.includes('### Warnings'));

		vscode.env.clipboard.writeText = origWrite;
	});

	await testAsync('export command writes entries captured before the save prompt', async () => {
		const { ConsoleModule } = require(path.join(outDir, 'console', 'index'));
		const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-console-export-'));
		const localEmitter = new MockEventEmitter();
		const commands = new Map();
		const consoleModule = new ConsoleModule();
		const fire = message => localEmitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message, stackTrace: '', timestamp: '2026-01-01T12:00:00Z' } });
		const originalSave = vscode.window.showSaveDialog;
		let prompt;
		vscode.window.showSaveDialog = () => (prompt = createDeferred()).promise;
		try {
			await consoleModule.activate({
				connectionManager: { info: {}, onMessage: localEmitter.event },
				registerCommand: (id, run) => commands.set(id, run),
				registerToolProvider() {},
				registerStatusBarContributor() {}
			});
			const exportLogs = commands.get('unity-cursor-toolkit.console.export');
			const exportAndChange = async (target) => {
				for (let i = 0; i < 1_000; i++) fire('entry ' + i);
				const exported = exportLogs();
				fire('during prompt');
				commands.get('unity-cursor-toolkit.console.clear')();
				prompt.resolve(target);
				await exported;
			};

			const jsonPath = path.join(exportDir, 'console.json');
			await exportAndChange(vscode.Uri.file(jsonPath));
			const json = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
			assert.strictEqual(json.length, 1_000);
			assert.strictEqual(json[0].message, 'entry 0');
			assert.strictEqual(json[999].message, 'entry 999');

			const logPath = path.join(exportDir, 'console.log');
			await exportAndChange(vscode.Uri.file(logPath));
			const log = fs.readFileSync(logPath, 'utf-8');
			assert.ok(log.startsWith('Unity Console Output:\n---\n[LOG] [2026-01-01T12:00:00Z] entry 0\n'));
			assert.ok(log.endsWith('[LOG] [2026-01-01T12:00:00Z] entry 999'));
			assert.ok(!log.includes('during prompt'));

			await exportAndChange(undefined);
			assert.deepStrictEqual(fs.readdirSync(exportDir).sort(), ['console.json', 'console.log']);

			const failing = exportLogs();
			prompt.resolve(vscode.Uri.file(path.join(exportDir, 'missing', 'console.log')));
			await assert.rejects(failing, { code: 'ENOENT' });
		} finally {
			vscode.window.showSaveDialog = originalSave;
			await consoleModule.deactivate();
			fs.rmSync(exportDir, { recursive: true, force: true });
		}
	});

	test('webview script uses CSP nonce instead of unsafe inline script', () => {
		const html = panel.getHtml({ cspSource: 'vscode-webview:' });
		assert.ok(html.includes("script-src vscode-webview: 'nonce-"));
		assert.ok(!html.includes("script-src vscode-webview: 'unsafe-inline'"));
		assert.ok(html.includes("style-src vscode-webview: 'nonce-"));
		assert.ok(!html.includes("style-src vscode-webview: 'unsafe-inline'"));
		assert.match(html, /<style nonce="[a-f0-9]{32}">/);
		assert.match(html, /<script nonce="[a-f0-9]{32}">/);
	});

	test('webview caps retained entries and incrementally filters streamed entries', () => {
		const html = panel.getHtml({ cspSource: 'vscode-webview:' });
		const addEntryStart = html.indexOf('function addEntry(e)');
		const addEntryEnd = html.indexOf("logArea.addEventListener('scroll'", addEntryStart);
		const addEntryBody = html.slice(addEntryStart, addEntryEnd);

		assert.ok(html.includes('let maxEntries = 1000;'));
		assert.ok(html.includes('maxEntries = Math.min(1000, Math.max(1, Math.floor(msg.maxEntries)));'));
		assert.ok(addEntryBody.includes('entries.splice(0, overflow)'));
		assert.ok(addEntryBody.includes("logArea.querySelector('.log-entry')"));
		assert.ok(addEntryBody.includes('oldest.remove()'));
		assert.ok(addEntryBody.includes('applyFilterToEntry(rendered)'));
		assert.ok(!addEntryBody.includes('applyFilter();'), 'Streaming one entry must not rescan the entire DOM');
	});

	function startConsoleWebview() {
		const controls = new Map(), links = [], messages = [], windowHandlers = new Map();
		function createElement(tag) {
			const children = [];
			const node = {
				dataset: {}, style: {}, listeners: new Map(),
				addEventListener(event, run) { this.listeners.set(event, run); },
				appendChild(child) { children.push(child); },
				querySelectorAll() { return children; },
				set innerHTML(value) { this.html = value; children.length = 0; },
				get innerHTML() { return this.html; },
				set textContent(value) {
					this.html = String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
				},
				get outerHTML() { return '<' + tag + '>' + this.html + '</' + tag + '>'; }
			};
			if (tag === 'a') links.push(node);
			return node;
		}
		for (const id of ['log-area', 'count', 'copy', 'filter', 'search', 'clear', 'chat']) {
			controls.set(id, createElement('div'));
		}
		controls.get('filter').value = 'all';
		controls.get('search').value = '';
		const html = panel.getHtml({ cspSource: 'vscode-webview:' });
		const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
		require('vm').runInNewContext(script, {
			document: { getElementById: id => controls.get(id), createElement },
			window: { addEventListener: (name, run) => windowHandlers.set(name, run) },
			acquireVsCodeApi: () => ({ postMessage: message => messages.push({ ...message }) }),
			setTimeout: run => run(), clearTimeout() {}
		});
		const receive = data => windowHandlers.get('message')({ data });
		return { controls, links, messages, receive };
	}

	test('compiler diagnostics and stack traces open their source lines from the Console', () => {
		const { controls, links, messages, receive } = startConsoleWebview();
		receive({ type: 'bulk', entries: [{
			type: 'error', timestamp: '12:00:00', message: 'Assets/Scripts/Player Move.cs(19,7): error CS1002',
			stackTrace: 'Player.Update () (at Assets/Scripts/Player.cs:42)'
		}, {
			type: 'error', timestamp: '12:00:01', message: 'Packages\\com.game.tools\\Runtime\\Tool.cs(5,3): error CS0103',
			stackTrace: 'Tool.Run () (at Packages\\com.game.tools\\Runtime\\Tool.cs:8)\nCache.Run () (at ./Library/PackageCache/com.unity.x/Cache.cs:3)'
		}] });
		assert.deepStrictEqual(links.map(link => [link.href, link.dataset.path, link.dataset.line]), [
			['#', 'Assets/Scripts/Player Move.cs', '19'],
			['#', 'Assets/Scripts/Player.cs', '42'],
			['#', 'Packages\\com.game.tools\\Runtime\\Tool.cs', '5'],
			['#', 'Packages\\com.game.tools\\Runtime\\Tool.cs', '8']
		]);
		for (const link of links) {
			let prevented = false;
			controls.get('log-area').listeners.get('click')({
				target: { closest: selector => selector === 'a[data-path]' ? link : null },
				preventDefault: () => { prevented = true; }
			});
			assert.ok(prevented);
		}
		assert.deepStrictEqual(messages.slice(1), [
			{ type: 'openFile', path: 'Assets/Scripts/Player Move.cs', line: 19 },
			{ type: 'openFile', path: 'Assets/Scripts/Player.cs', line: 42 },
			{ type: 'openFile', path: 'Packages\\com.game.tools\\Runtime\\Tool.cs', line: 5 },
			{ type: 'openFile', path: 'Packages\\com.game.tools\\Runtime\\Tool.cs', line: 8 }
		]);
	});

	test('Copy Visible copies the rendered severity and search results', () => {
		const { controls, messages, receive } = startConsoleWebview();
		receive({ type: 'bulk', entries: [
			{ type: 'error', timestamp: '12:00:00', message: 'Keep this error' },
			{ type: 'warning', timestamp: '12:00:01', message: 'Keep this warning' },
			{ type: 'error', timestamp: '12:00:02', message: 'Hide this error' }
		] });
		const filter = controls.get('filter'), search = controls.get('search'), copy = controls.get('copy');
		filter.value = 'error';
		filter.listeners.get('change')();
		search.value = 'keep';
		search.listeners.get('input')();
		assert.strictEqual(copy.disabled, false);
		copy.listeners.get('click')();
		assert.deepStrictEqual(messages.at(-1), { type: 'copy', text: '[ERROR] [12:00:00] Keep this error' });

		receive({ type: 'clear' });
		assert.strictEqual(copy.disabled, true);
		assert.strictEqual(messages.length, 2);
	});

	test('Console search matches Assets and Packages paths with either slash convention', () => {
		const { controls, messages, receive } = startConsoleWebview();
		receive({ type: 'bulk', entries: [
			{ type: 'error', timestamp: '12:00:00', message: 'Windows stack', stackTrace: 'Player.Update () (at G:\\Game\\Assets\\Scripts\\Player.cs:42)' },
			{ type: 'error', timestamp: '12:00:01', message: 'Forward stack', stackTrace: 'Enemy.Update () (at /game/Assets/Scripts/Enemy.cs:7)' },
			{ type: 'log', timestamp: '12:00:02', message: 'Plain text a\\b' },
			{ type: 'log', timestamp: '12:00:03', message: 'Different text a/b' },
			{ type: 'error', timestamp: '12:00:04', message: 'Windows package', stackTrace: 'Tool.Run () (at Packages\\com.game.tools\\Runtime\\Tool.cs:8)' },
			{ type: 'error', timestamp: '12:00:05', message: 'Forward package', stackTrace: 'Kit.Run () (at Packages/com.game.kit/Runtime/Kit.cs:3)' }
		] });
		const search = controls.get('search'), copy = controls.get('copy');
		const copyVisible = value => {
			search.value = value;
			search.listeners.get('input')();
			copy.listeners.get('click')();
			return messages.at(-1).text.split('\n\n').map(text => text.split('\n')[0].split('] ').at(-1));
		};
		assert.deepStrictEqual(copyVisible('Assets/Scripts/Player.cs'), ['Windows stack']);
		assert.deepStrictEqual(copyVisible('assets\\scripts\\enemy.cs'), ['Forward stack']);
		assert.deepStrictEqual(copyVisible('Assets\\Scripts'), ['Windows stack', 'Forward stack']);
		assert.deepStrictEqual(copyVisible('Packages/com.game.tools/Runtime'), ['Windows package']);
		assert.deepStrictEqual(copyVisible('packages\\com.game.kit\\runtime\\kit.cs'), ['Forward package']);
		assert.deepStrictEqual(copyVisible('Packages\\com.game'), ['Windows package', 'Forward package']);
		assert.deepStrictEqual(copyVisible('plain'), ['Plain text a\\b']);
		assert.deepStrictEqual(copyVisible('a\\b'), ['Plain text a\\b']);
		assert.deepStrictEqual(copyVisible('a/b'), ['Different text a/b']);
	});

	test('Errors filter keeps asserts and exceptions while other filters stay exact', () => {
		const { controls, messages, receive } = startConsoleWebview();
		receive({ type: 'bulk', entries: [
			{ type: 'error', timestamp: '12:00:00', message: 'Error entry' },
			{ type: 'exception', timestamp: '12:00:01', message: 'Exception entry' },
			{ type: 'assert', timestamp: '12:00:02', message: 'Assert entry' },
			{ type: 'warning', timestamp: '12:00:03', message: 'Warning entry' },
			{ type: 'log', timestamp: '12:00:04', message: 'Log entry' }
		] });
		const filter = controls.get('filter'), copy = controls.get('copy');
		const copyVisible = value => {
			filter.value = value;
			filter.listeners.get('change')();
			copy.listeners.get('click')();
			return messages.at(-1).text.split('\n\n').map(line => line.split('] ').at(-1));
		};
		assert.deepStrictEqual(copyVisible('error'), ['Error entry', 'Exception entry', 'Assert entry']);
		assert.deepStrictEqual(copyVisible('warning'), ['Warning entry']);
		assert.deepStrictEqual(copyVisible('log'), ['Log entry']);
	});

	await testAsync('webview view lifetime releases closed views and protects replacements', async () => {
		const localEmitter = new MockEventEmitter();
		const localBridge = new ConsoleBridge({ onMessage: localEmitter.event });
		const localPanel = new ConsolePanelProvider(localBridge);
		const createView = () => {
			const listeners = { message: new Set(), dispose: new Set() };
			const on = kind => fn => { listeners[kind].add(fn); return { dispose: () => listeners[kind].delete(fn) }; };
			const view = {
				posted: [],
				listeners,
				webview: { cspSource: 'vscode-webview:', postMessage: async message => { view.posted.push(message.type); return true; }, onDidReceiveMessage: on('message') },
				onDidDispose: on('dispose'),
				send: message => [...listeners.message].forEach(fn => fn(message)),
				close: () => [...listeners.dispose].forEach(fn => fn())
			};
			return view;
		};
		const log = message => localEmitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message, stackTrace: '', timestamp: '2026-01-01T12:00:00Z' } });
		const settle = () => new Promise(resolve => setImmediate(resolve));
		try {
			const first = createView();
			localPanel.resolveWebviewView(first);
			log('one');
			first.close();
			log('two');
			assert.deepStrictEqual(first.posted, ['entry']);
			assert.deepStrictEqual([first.listeners.message.size, first.listeners.dispose.size], [0, 0]);

			const second = createView();
			localPanel.resolveWebviewView(second);
			second.send({ type: 'ready' });
			await settle();
			const third = createView();
			localPanel.resolveWebviewView(third);
			second.send({ type: 'clear' });
			second.close();
			await settle();
			log('three');
			third.send({ type: 'ready' });
			await settle();
			assert.deepStrictEqual(second.posted, ['bulk']);
			assert.deepStrictEqual([second.listeners.message.size, second.listeners.dispose.size], [0, 0]);
			assert.deepStrictEqual(third.posted, ['entry', 'bulk']);
			assert.strictEqual(localBridge.getEntries().length, 3);

			localPanel.dispose();
			assert.deepStrictEqual([third.listeners.message.size, third.listeners.dispose.size], [0, 0]);
		} finally {
			localPanel.dispose();
			localBridge.dispose();
		}
	});

	await testAsync('webview clear clears bridge entries', async () => {
		const localEmitter = new MockEventEmitter();
		const localBridge = new ConsoleBridge({ onMessage: localEmitter.event });
		const localPanel = new ConsolePanelProvider(localBridge);

		localEmitter.fire({ command: 'consoleEntry', payload: { command: 'consoleEntry', type: 'Log', message: 'Still in bridge', stackTrace: '', timestamp: '2026-01-01T12:00:03Z' } });
		assert.strictEqual(localBridge.getEntries().length, 1);

		await localPanel.handleWebviewMessage({ type: 'clear' });

		assert.strictEqual(localBridge.getEntries().length, 0);
		localPanel.dispose();
		localBridge.dispose();
	});

	await testAsync('openFileAtLine rejects traversal, absolute, and cache paths', async () => {
		const origFolders = vscode.workspace.workspaceFolders;
		const origOpenTextDocument = vscode.workspace.openTextDocument;
		const openedPaths = [];

		try {
			vscode.workspace.workspaceFolders = [{ uri: { fsPath: '/workspace' }, name: 'test' }];
			vscode.workspace.openTextDocument = async (uri) => {
				openedPaths.push(uri.fsPath);
				return { getText: () => '', uri };
			};

			await panel.openFileAtLine('Assets/../package.json', 1);
			await panel.openFileAtLine('../Assets/Scripts/Player.cs', 1);
			await panel.openFileAtLine('Packages/../package.json', 1);
			await panel.openFileAtLine('Library/PackageCache/com.unity.x/Cache.cs', 1);
			await panel.openFileAtLine('/workspace/Packages/com.game.tools/Tool.cs', 1);
			await panel.openFileAtLine('/Packages/com.game.tools/Tool.cs', 1);
			await panel.openFileAtLine('\\Assets\\Scripts\\Player.cs', 1);
			assert.deepStrictEqual(openedPaths, []);

			await panel.openFileAtLine('Assets/Scripts/Player.cs', 42);
			await panel.openFileAtLine('Packages\\com.game.tools\\Tool.cs', 4);
			assert.deepStrictEqual(openedPaths, [
				path.join('/workspace', 'Assets', 'Scripts', 'Player.cs'),
				path.join('/workspace', 'Packages', 'com.game.tools', 'Tool.cs')
			]);
		} finally {
			vscode.workspace.openTextDocument = origOpenTextDocument;
			vscode.workspace.workspaceFolders = origFolders;
		}
	});

	await testAsync('openFileAtLine resolves Assets paths in a linked Unity project below the workspace', async () => {
		const originals = [vscode.workspace.workspaceFolders, vscode.workspace.openTextDocument,
			vscode.window.showTextDocument, vscode.window.showWarningMessage];
		const linkedRoot = path.join('/workspace', 'Game');
		const linkedPanel = new ConsolePanelProvider(bridge, undefined, () => linkedRoot);
		const openedPaths = [], selections = [], warnings = [];
		let linkedFileExists = true;
		try {
			vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file('/workspace'), name: 'test' }];
			vscode.workspace.openTextDocument = async (uri) => {
				openedPaths.push(uri.fsPath);
				if (!linkedFileExists && uri.fsPath.startsWith(linkedRoot + path.sep)) throw new Error('missing');
				return { uri };
			};
			vscode.window.showTextDocument = async (document, options) => {
				selections.push([document.uri.fsPath, options.selection.start.line]);
			};
			vscode.window.showWarningMessage = async (message) => { warnings.push(message); };

			const request = { type: 'openFile', path: 'Assets/Scripts/Player.cs', line: 42 };
			const linkedFile = path.join(linkedRoot, request.path);
			await linkedPanel.handleWebviewMessage(request);
			assert.deepStrictEqual(selections, [[linkedFile, 41]]);
			assert.deepStrictEqual(warnings, []);

			linkedFileExists = false;
			await linkedPanel.handleWebviewMessage(request);
			assert.deepStrictEqual(openedPaths, [linkedFile, linkedFile]);
			assert.deepStrictEqual(selections, [[linkedFile, 41]]);
			assert.deepStrictEqual(warnings, ['Could not open Assets/Scripts/Player.cs. Check the source path.']);

			linkedFileExists = true;
			await linkedPanel.handleWebviewMessage({ type: 'openFile', path: 'Packages/com.game.tools/Tool.cs', line: 4 });
			assert.deepStrictEqual(selections.at(-1), [path.join(linkedRoot, 'Packages', 'com.game.tools', 'Tool.cs'), 3]);
		} finally {
			[vscode.workspace.workspaceFolders, vscode.workspace.openTextDocument,
				vscode.window.showTextDocument, vscode.window.showWarningMessage] = originals;
			linkedPanel.dispose();
		}
	});

	panel.dispose();
	bridge.dispose();
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// viewport/index.ts (webview source guards)
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function testViewportWebviewSource() {
	console.log('\n── viewport/index.ts ──');
	const source = fs.readFileSync(path.join(outDir, 'viewport', 'index.js'), 'utf8');
	const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
	const windowsProofRunner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'run-windows-unity-without-editor-proof.js'), 'utf8');
	const unityWithoutEditorAudit = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'audit-unity-without-editor.js'), 'utf8');
	const installedCursorSmoke = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'smoke-installed-cursor-viewports.js'), 'utf8');
	const workspaceRoot = path.join(__dirname, '..', '..');
	const viewportStreamTool = fs.readFileSync(path.join(workspaceRoot, 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor', 'MCP', 'ViewportStreamTool.cs'), 'utf8');
	const viewportStreamToolMirror = fs.readFileSync(path.join(workspaceRoot, 'CursorUnityTool', 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor', 'MCP', 'ViewportStreamTool.cs'), 'utf8');
	const editorWindowCapture = fs.readFileSync(path.join(workspaceRoot, 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor', 'MCP', 'EditorWindowViewportCapture.cs'), 'utf8');
	const editorWindowCaptureMirror = fs.readFileSync(path.join(workspaceRoot, 'CursorUnityTool', 'Packages', 'com.rankupgames.unity-cursor-toolkit', 'Editor', 'MCP', 'EditorWindowViewportCapture.cs'), 'utf8');

	test('live Unity frames are not covered by toolkit HUD overlays', () => {
		assert.ok(!source.includes('viewport-hud'), 'Viewport webview should not overlay HUD chrome on Unity pixels');
		assert.ok(!source.includes('streamBadge'), 'Streaming status should stay outside the rendered Unity frame');
	});

	test('viewport commands expose real editor Inspector, Package Manager, and custom EditorWindow panels', () => {
		const commands = packageJson.contributes.commands.map((command) => command.command);
		assert.ok(commands.includes('unity-cursor-toolkit.viewport.openInspector'), 'Inspector command should be contributed');
		assert.ok(commands.includes('unity-cursor-toolkit.viewport.openPackageManager'), 'Package Manager command should be contributed');
		assert.ok(commands.includes('unity-cursor-toolkit.viewport.openCustomWindow'), 'custom EditorWindow command should be contributed');
		assert.ok(packageJson.activationEvents.includes('onCommand:unity-cursor-toolkit.viewport.openInspector'), 'Inspector command should activate the extension');
		assert.ok(packageJson.activationEvents.includes('onCommand:unity-cursor-toolkit.viewport.openPackageManager'), 'Package Manager command should activate the extension');
		assert.ok(packageJson.activationEvents.includes('onCommand:unity-cursor-toolkit.viewport.openCustomWindow'), 'custom EditorWindow command should activate the extension');
		assert.ok(source.includes('Open Inspector'), 'Quick Actions should expose Inspector');
		assert.ok(source.includes('Open Package Manager'), 'Quick Actions should expose Package Manager');
		assert.ok(source.includes('Open Custom EditorWindow'), 'Quick Actions should expose custom EditorWindow panels');
	});

	test('viewport commands expose explicit player-host Scene and Game panels', () => {
		const commands = packageJson.contributes.commands.map((command) => command.command);
		assert.ok(commands.includes('unity-cursor-toolkit.viewport.openPlayerSceneView'), 'player Scene View command should be contributed');
		assert.ok(commands.includes('unity-cursor-toolkit.viewport.openPlayerGameView'), 'player Game View command should be contributed');
		assert.ok(packageJson.activationEvents.includes('onCommand:unity-cursor-toolkit.viewport.openPlayerSceneView'), 'player Scene View command should activate the extension');
		assert.ok(packageJson.activationEvents.includes('onCommand:unity-cursor-toolkit.viewport.openPlayerGameView'), 'player Game View command should activate the extension');
		assert.ok(source.includes('Open Player Scene View'), 'Quick Actions should expose player Scene View');
		assert.ok(source.includes('Open Player Game View'), 'Quick Actions should expose player Game View');
		assert.ok(source.includes("host: this.host"), 'Viewport stream requests should use the panel host');
		assert.ok(source.includes("captureMode: this.host === 'player' ? 'camera' : 'editorWindow'"), 'Player panels should request camera capture while editor panels request editor-window capture');
		assert.ok(source.includes('Attaching to running Viewport Service player'), 'Player panels should attach without launching the Unity editor');
	});

	test('installed Cursor viewport proof mode is explicit and records editor frame hashes', () => {
		assert.ok(source.includes('UNITY_CURSOR_TOOLKIT_VIEWPORT_PROOF_OUT'), 'Proof mode should only run when explicitly requested by env');
		assert.ok(source.includes("proofMode: 'installed-cursor-editor-scene-game'"), 'Proof report should identify the installed Cursor Scene/Game proof mode');
		assert.ok(source.includes('this.openSceneView();'), 'Proof mode should open the real editor Scene View panel');
		assert.ok(source.includes('this.openGameView();'), 'Proof mode should open the real editor Game View panel');
		assert.ok(source.includes("value.host === 'editor'"), 'Proof mode should require editor-hosted frames');
		assert.ok(source.includes("value.captureMode === 'editorWindow'"), 'Proof mode should require real EditorWindow capture mode');
		assert.ok(source.includes('createHash'), 'Proof mode should hash the rendered frame bytes');
		assert.ok(source.includes("'sha256'"), 'Proof mode should use SHA-256 for frame hashes');
		assert.ok(source.includes('pendingStartStream'), 'Proof auto-start should stay single-flight while Unity is launching');
		assert.ok(source.includes('autoStartRequested'), 'Proof auto-start should survive webview initialization timing');
		assert.ok(source.includes('runProofInput'), 'Proof mode should require input delivery, not only frame hashes');
		assert.ok(source.includes('isProofInputReady'), 'Proof pass criteria should include editor-window input proof');
		assert.ok(source.includes('inputProof: this.inputProof ?? null'), 'Proof reports should archive input proof details');
		assert.ok(source.includes('requestPointerLock'), 'Game View should request pointer lock for mouse-look style input');
		assert.ok(source.includes('Viewport input failed'), 'Viewport input failures should be visible instead of silently ignored');
		assert.ok(installedCursorSmoke.includes('UNITY_CURSOR_TOOLKIT_PROJECT_PATH'), 'Installed Cursor proof should pin the Unity project path in isolated Cursor');
	});

	test('editor-window viewport input and GameView orientation are first-class proof requirements', () => {
		for (const content of [viewportStreamTool, viewportStreamToolMirror]) {
			assert.ok(content.includes('session.captureMode == "editorWindow" && TryEditorWindowInput'), 'editorWindow input should run before project/input-system fallbacks');
			assert.ok(!content.includes('session.captureMode == "editorWindow" && session.view == "scene"'), 'editorWindow input should not be scene-only');
		}
		for (const content of [editorWindowCapture, editorWindowCaptureMirror]) {
			assert.ok(content.includes('ShouldFlipReadbackVertically(string view)'), 'orientation fix should be view-aware');
			assert.ok(content.includes('|| view == "game"'), 'GameView readback should be flipped where Unity returns a bottom-origin buffer');
		}
		assert.ok(unityWithoutEditorAudit.includes('inputProof.success !== true'), 'Audit should reject proof artifacts that only have frame hashes');
		assert.ok(unityWithoutEditorAudit.includes("inputProof.layer !== 'editorWindow'"), 'Audit should require input to hit the Unity EditorWindow layer');
	});

	test('Unity project markers activate viewport proof without manual command palette use', () => {
		assert.ok(packageJson.activationEvents.includes('workspaceContains:ProjectSettings/ProjectVersion.txt'), 'Unity project roots should activate from ProjectVersion.txt');
		assert.ok(packageJson.activationEvents.includes('workspaceContains:**/ProjectSettings/ProjectVersion.txt'), 'parent workspaces containing Unity projects should activate from nested ProjectVersion.txt');
		assert.ok(packageJson.activationEvents.includes('workspaceContains:Assets/**/*.cs'), 'Unity script folders should activate the extension');
		assert.ok(packageJson.activationEvents.includes('onStartupFinished'), 'installed Cursor proof mode needs activation without command-palette input');
	});

	test('Windows proof gate requires installed Cursor Scene/Game frame hashes', () => {
		assert.ok(windowsProofRunner.includes('Installed Cursor automated editor Scene/Game frame proof'), 'Windows runner should execute the installed Cursor proof step');
		assert.ok(windowsProofRunner.includes('smoke-installed-cursor-viewports.js'), 'Windows runner should use the packaged installed-Cursor smoke runner');
		assert.ok(windowsProofRunner.includes('--viewport-proof-out'), 'Windows runner should request archived viewport proof JSON');
		assert.ok(windowsProofRunner.includes('installed-cursor-editor-scene-game-auto-proof-windows.json'), 'Windows runner should archive Windows Cursor proof JSON');
		assert.ok(unityWithoutEditorAudit.includes("requireStep(summary, 'Installed Cursor automated editor Scene/Game frame proof')"), 'Audit should require the Windows Cursor proof step');
		assert.ok(unityWithoutEditorAudit.includes("resolveWindowsArtifact(proof, 'installedCursorViewportProof'"), 'Audit should load the Windows Cursor proof artifact');
		assert.ok(unityWithoutEditorAudit.includes("cursorSmoke.platform !== 'win32'"), 'Audit should reject non-Windows Cursor smoke artifacts');
		assert.ok(unityWithoutEditorAudit.includes("validateInstalledCursorProofPanel(cursorProof.panels?.sceneView, 'scene')"), 'Audit should validate the Windows Scene View proof panel');
		assert.ok(unityWithoutEditorAudit.includes("validateInstalledCursorProofPanel(cursorProof.panels?.gameView, 'game')"), 'Audit should validate the Windows Game View proof panel');
	});
}

async function testMigrationScanner() {
	const { scan } = require(path.join(outDir, 'migration'));
	const { loadRuleSet, migrationRules, MigrationError } = require(path.join(outDir, 'migration', 'rules'));
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-migration-'));
	try {
		const { formatReport, migrationReportFileName } = require(path.join(outDir, 'migration', 'report'));
		await testAsync('migration report groups source findings with rule guidance and describes an empty scan', async () => {
			const root = path.join(tmpDir, 'report');
			fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
			fs.writeFileSync(path.join(root, 'Assets/Risk.cs'), 'public static int counter;\nAssembly.Load(bytes);\nAppDomain.CurrentDomain.GetAssemblies();');
			const result = await scan(root);
			const report = formatReport(result);
			assert.ok(report.includes(result.scannedAt));
			assert.ok(report.includes(result.ruleSetVersion));
			assert.ok(report.includes('breaks: 1, behavior-change: 1, deprecated: 1'));
			for (const finding of result.findings) {
				const rule = migrationRules.rules.find(rule => rule.id === finding.ruleId);
				for (const text of [`${finding.file}:${finding.line}`, finding.snippet, rule.explanation, rule.replacement, rule.docsUrl]) {
					assert.ok(report.includes(text), text);
				}
			}
			assert.ok(report.indexOf('## breaks') < report.indexOf('## behavior-change'));
			assert.ok(report.indexOf('## behavior-change') < report.indexOf('## deprecated'));
			fs.writeFileSync(path.join(root, 'Assets/Risk.cs'), 'public class Clean {}');
			assert.ok(formatReport(await scan(root)).includes('No findings.'));
		});

		await testAsync('migration command saves and opens the report and reports missing-project and write errors', async () => {
			const project = require(path.join(outDir, 'project', 'projectHandler'));
			const { MigrationModule } = require(path.join(outDir, 'migration', 'module'));
			const promises = require('fs/promises');
			const originals = [project.getLinkedProjectPath, promises.writeFile, vscode.workspace.openTextDocument,
				vscode.window.showTextDocument, vscode.window.showInformationMessage, vscode.window.showErrorMessage];
			const root = path.join(tmpDir, 'command');
			fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
			const source = 'public static int counter;';
			fs.writeFileSync(path.join(root, 'Assets/Risk.cs'), source);
			let activeRoot = root, callback, opened, shown;
			const information = [], errors = [];
			project.getLinkedProjectPath = () => activeRoot;
			vscode.workspace.openTextDocument = async uri => { opened = uri.fsPath; return { uri }; };
			vscode.window.showTextDocument = async document => { shown = document.uri.fsPath; };
			vscode.window.showInformationMessage = async text => information.push(text);
			vscode.window.showErrorMessage = async text => errors.push(text);
			const module = new MigrationModule();
			try {
				await module.activate({ registerCommand: (id, action) => {
					assert.strictEqual(id, 'unity-cursor-toolkit.migration.scan'); callback = action;
				} });
				await callback();
				const reportPath = path.join(root, migrationReportFileName);
				assert.strictEqual(opened, reportPath);
				assert.strictEqual(shown, reportPath);
				assert.ok(fs.readFileSync(reportPath, 'utf8').includes('Assets/Risk.cs:1'));
				assert.ok(information[0].includes('1 files scanned, 1 findings'));
				assert.strictEqual(fs.readFileSync(path.join(root, 'Assets/Risk.cs'), 'utf8'), source);
				activeRoot = undefined;
				await callback();
				assert.ok(errors[0].includes('project path is missing'));
				activeRoot = root;
				promises.writeFile = async () => { throw new Error('EACCES report write'); };
				await callback();
				assert.ok(errors[1].includes('EACCES report write'));
				assert.strictEqual(information.length, 1);
			} finally {
				[project.getLinkedProjectPath, promises.writeFile, vscode.workspace.openTextDocument,
					vscode.window.showTextDocument, vscode.window.showInformationMessage, vscode.window.showErrorMessage] = originals;
				await module.deactivate();
			}
		});

		await testAsync('migration MCP includes explicitly requested metadata or returns a typed inventory error', async () => {
			const { UnityMcpTools } = require(path.join(outDir, 'mcp', 'unityMcpTools'));
			const root = path.join(tmpDir, 'inventory');
			fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
			fs.writeFileSync(path.join(root, 'Assets/Clean.cs'), 'class Clean {}');
			const inventory = { fields: [{ assembly: 'User', type: 'Clean', field: 'counter', fieldType: 'System.Int32', hasCleanupAttribute: false }] };
			let calls = 0, response = { result: { projectPath: root, staticsInventory: inventory } };
			const tools = new UnityMcpTools({ send() {}, request: async (command, payload) => {
				calls++; assert.strictEqual(command, 'mcpToolCall');
				assert.deepStrictEqual(payload, { toolName: 'coreclr_migration', args: { action: 'scan' } });
				if (response instanceof Error) throw response;
				return response;
			} }, () => root);
			const scanResult = await tools.handleToolCall('coreclr_migration', { action: 'scan' });
			assert.deepStrictEqual(JSON.parse(scanResult.content[0].text).findings, []);
			assert.strictEqual(calls, 0, 'source-only scans need no Unity bridge');
			for (const action of ['scan', 'report']) {
				const result = await tools.handleToolCall('coreclr_migration', { action, includeStatics: true });
				assert.ok(!result.isError);
				if (action === 'scan') assert.deepStrictEqual(JSON.parse(result.content[0].text).staticsInventory, inventory);
				else assert.ok(result.content[0].text.includes('Loaded user static fields'));
			}
			for (const value of [new Error('bridge request timed out'), null, { result: {} }, { result: { success: false } },
				{ result: { projectPath: root, staticsInventory: null } },
				{ result: { projectPath: root, staticsInventory: {} } },
				{ result: { projectPath: path.join(root, 'other'), staticsInventory: inventory } }]) {
				response = value;
				const result = await tools.handleToolCall('coreclr_migration', { action: 'scan', includeStatics: true });
				assert.strictEqual(result.isError, true);
				assert.strictEqual(JSON.parse(result.content[0].text).errorCode, 'INVENTORY_UNAVAILABLE');
			}
		});

		await testAsync('standalone migration MCP actions are registered, read-only, and never write a report', async () => {
			const root = path.join(tmpDir, 'mcp');
			fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
			const source = 'public static int counter;';
			fs.writeFileSync(path.join(root, 'Assets/Risk.cs'), source);
			const server = startMcpServer({
				UNITY_CURSOR_TOOLKIT_PROJECT_PATH: root, UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY: '1',
				UNITY_CURSOR_TOOLKIT_MCP_PORTS: String(await getUnusedPort())
			});
			try {
				const listed = await server.request('tools/list', {});
				const definition = listed.result.tools.find(tool => tool.name === 'toolkit.coreclr_migration');
				assert.strictEqual(definition.annotations.readOnlyHint, true);
				for (const action of ['scan', 'report', 'rules', 'invalid', ['scan'], ['report'], ['rules'], null, 1, {}]) {
					const response = await server.request('tools/call', { name: 'coreclr_migration', arguments: { action } });
					assert.ok(!response.error);
					const result = response.result;
					if (typeof action !== 'string' || action === 'invalid') {
						assert.strictEqual(result.isError, true);
						assert.strictEqual(JSON.parse(result.content[0].text).errorCode, 'INVALID_ACTION');
					} else {
						assert.ok(!result.isError);
						if (action === 'scan') assert.strictEqual(JSON.parse(result.content[0].text).findings.length, 1);
						if (action === 'report') assert.ok(result.content[0].text.includes('Assets/Risk.cs:1'));
						if (action === 'rules') assert.deepStrictEqual(JSON.parse(result.content[0].text), migrationRules);
					}
				}
				assert.deepStrictEqual(fs.readdirSync(root), ['Assets']);
				assert.strictEqual(fs.readFileSync(path.join(root, 'Assets/Risk.cs'), 'utf8'), source);
			} finally { server.stop(); }
		});

		test('migration rule data is emitted and covers each inventory API family', () => {
			const source = fs.readFileSync(path.join(__dirname, '../src/migration/coreclr-migration-rules.json'), 'utf8');
			assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(outDir, 'migration/coreclr-migration-rules.json'), 'utf8')), JSON.parse(source));
			assert.deepStrictEqual(migrationRules.rules.map(rule => rule.id), [
				'static-state', 'domain-unload', 'appdomain-assemblies', 'assembly-load',
				'assembly-location', 'managed-debugger', 'assembly-reload-events'
			]);
		});

		test('migration loader rejects missing, malformed, duplicate, and unsupported rules', () => {
			const filePath = path.join(tmpDir, 'rules.json');
			assert.throws(() => loadRuleSet(filePath), error => error instanceof MigrationError && error.code === 'RULES_UNAVAILABLE');
			const invalid = [
				'{',
				{ ...migrationRules, schemaVersion: 2 },
				{ ...migrationRules, rules: [] },
				{ ...migrationRules, rules: [migrationRules.rules[0], migrationRules.rules[0]] }
			];
			for (const field of ['id', 'pattern', 'severity', 'explanation', 'replacement', 'docsUrl']) {
				const rule = { ...migrationRules.rules[0] };
				delete rule[field];
				invalid.push({ ...migrationRules, rules: [rule] });
			}
			for (const patch of [{ severity: 'unknown' }, { pattern: '[' }, { pattern: '.*' }, { docsUrl: 'invalid' }]) {
				invalid.push({ ...migrationRules, rules: [{ ...migrationRules.rules[0], ...patch }] });
			}
			for (const value of invalid) {
				fs.writeFileSync(filePath, typeof value === 'string' ? value : JSON.stringify(value));
				assert.throws(() => loadRuleSet(filePath), error => error instanceof MigrationError && error.code === 'RULES_INVALID');
			}
		});

		await testAsync('migration scan locates all rule families without changing project files', async () => {
			const root = path.join(tmpDir, 'project');
			fs.mkdirSync(path.join(root, 'Assets'), { recursive: true });
			fs.mkdirSync(path.join(root, 'Packages/demo'), { recursive: true });
			const sources = {
				'Assets/Risks.cs': [
					'public static int counter = 0;',
					'AppDomain.CurrentDomain.DomainUnload += Cleanup;',
					'  AppDomain.CurrentDomain.GetAssemblies();',
					'Assembly.Load(bytes);',
					'var location = typeof(Example).Assembly.Location;',
					'ManagedDebugger.IsAttached;',
					'AssemblyReloadEvents.beforeAssemblyReload += Cleanup;'
				].join('\r\n'),
				'Packages/demo/Multiline.cs': 'AppDomain\n .CurrentDomain\n .GetAssemblies();\n'
			};
			for (const [file, source] of Object.entries(sources)) fs.writeFileSync(path.join(root, file), source);
			const result = await scan(root);
			assert.strictEqual(result.scanned, 2);
			assert.strictEqual(result.skipped, 0);
			assert.strictEqual(result.ruleSetVersion, migrationRules.version);
			assert.ok(result.durationMs >= 0);
			assert.deepStrictEqual(result.findings.map(finding => [finding.file, finding.line, finding.ruleId]), [
				...migrationRules.rules.map((rule, index) => ['Assets/Risks.cs', index + 1, rule.id]),
				['Packages/demo/Multiline.cs', 1, 'appdomain-assemblies']
			]);
			assert.strictEqual(result.findings[2].column, 3);
			assert.strictEqual(result.findings[2].snippet, 'AppDomain.CurrentDomain.GetAssemblies();');
			assert.strictEqual(result.findings[2].severity, 'deprecated');
			for (const [file, source] of Object.entries(sources)) assert.strictEqual(fs.readFileSync(path.join(root, file), 'utf8'), source);
		});

		await testAsync('migration scan excludes generated files, build output, links, comments, and literals', async () => {
			const root = path.join(tmpDir, 'excluded');
			const risky = 'AppDomain.CurrentDomain.GetAssemblies();';
			const files = {
				'Assets/Clean.cs': [
					`// ${risky}`, `/* ${risky} */`, `var text = "${risky}";`,
					`var verbatim = @"${risky}";`, `var interpolated = $"${risky}";`,
					'var marker = "<auto-generated>";'
				].join('\n'),
				'Assets/Code.g.cs': risky,
				'Assets/Code.generated.cs': risky,
				'Assets/Code.Designer.cs': risky,
				'Assets/Header.cs': `// <auto-generated>\n${risky}`,
				'Assets/obj/Hidden.cs': risky,
				'Packages/demo/Temp/Hidden.cs': risky,
				'Library/Hidden.cs': risky,
				'Temp/Hidden.cs': risky,
				'obj/Hidden.cs': risky
			};
			for (const [file, source] of Object.entries(files)) {
				fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
				fs.writeFileSync(path.join(root, file), source);
			}
			if (process.platform !== 'win32') fs.symlinkSync(path.join(root, 'Library/Hidden.cs'), path.join(root, 'Assets/Linked.cs'));
			fs.symlinkSync(path.join(root, 'Library'), path.join(root, 'Assets/LinkedDirectory'), process.platform === 'win32' ? 'junction' : 'dir');
			const result = await scan(root);
			assert.deepStrictEqual(result.findings, []);
			assert.strictEqual(result.scanned, 1);
			assert.strictEqual(result.skipped, process.platform === 'win32' ? 4 : 5);
		});

		await testAsync('migration scan fails with a typed error when project files cannot be read', async () => {
			const broken = path.join(tmpDir, 'broken');
			fs.mkdirSync(path.join(broken, 'Assets'), { recursive: true });
			fs.writeFileSync(path.join(broken, 'Assets/Unreadable.cs'), 'public static int counter;');
			const unreadable = path.join(broken, 'Assets/Unreadable.cs');
			const promises = require('fs/promises');
			const readFile = promises.readFile;
			if (process.platform === 'win32') {
				// Windows chmod does not deny reads. Inject the filesystem failure at the owner boundary.
				promises.readFile = async (file, ...args) => {
					if (file === unreadable) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
					return readFile(file, ...args);
				};
			} else fs.chmodSync(unreadable, 0);
			try {
				for (const root of [undefined, null, '', path.join(tmpDir, 'missing'), path.join(tmpDir, 'rules.json'), tmpDir, broken]) {
					await assert.rejects(scan(root), error => error instanceof MigrationError && error.code === 'PROJECT_UNREADABLE');
				}
			} finally {
				promises.readFile = readFile;
				if (process.platform !== 'win32') fs.chmodSync(unreadable, 0o600);
			}
		});

		await testAsync('migration scan guards first-party assembly enumeration in both package copies', async () => {
			const checkout = path.join(__dirname, '../..');
			const sample = path.join(checkout, 'CursorUnityTool');
			const [result, canonical] = await Promise.all([scan(sample), scan(checkout)]);
			const base = 'Packages/com.rankupgames.unity-cursor-toolkit/Editor/';
			const helper = base + 'Core/AssemblyEnumerator.cs';
			for (const scanResult of [result, canonical]) {
				const firstPartyEnumeration = scanResult.findings.filter(finding => finding.ruleId === 'appdomain-assemblies'
					&& !finding.file.startsWith(base + 'ThirdParty/'));
				assert.deepStrictEqual(firstPartyEnumeration.map(finding => finding.file), [helper]);
			}
			assert.deepStrictEqual(fs.readFileSync(path.join(checkout, helper)), fs.readFileSync(path.join(sample, helper)));
			const sites = [
				['Core/AssemblyEnumerator.cs', 16, 'appdomain-assemblies'],
				['HotReload/ILPatcher.cs', 399, 'assembly-load'],
				['MCP/EditorWindowViewportCapture.cs', 42, 'assembly-reload-events'],
				['ThirdParty/Unity-Unterm/UntermExecuteCodeTools.cs', 81, 'assembly-load'],
				['ThirdParty/Unity-Unterm/UntermRuntimeCapabilities.cs', 20, 'appdomain-assemblies']
			];
			for (const [file, line, ruleId] of sites) {
				assert.ok(result.findings.some(finding => finding.file === base + file && finding.line === line && finding.ruleId === ruleId), `${file}:${line} ${ruleId}`);
			}
			assert.ok(result.scanned > 0);
		});
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

// ── Main ─────────────────────────────────────────────────────────────────────


async function testUnityCliAdapter() {
	console.log('\ncore/unityCliAdapter.ts');
	const cp = require('child_process');
	const { UnityCliAdapter, UNITY_CLI_EXPECTED_VERSION } = require(path.join(outDir, 'core', 'unityCliAdapter'));
	const captures = path.resolve(__dirname, '../../experiments/unity-cli-baseline/captures');
	const baseline = JSON.parse(fs.readFileSync(path.join(captures, '2026-10-08-cli-1.0.0-beta.12-windows-x64.json'), 'utf8'));
	const version = (baseline.captures || baseline.records).find(record => {
		try { const data = JSON.parse(record.stdout); return data.command === 'version' && data.success; } catch { return false; }
	});
	const proof = name => JSON.parse(fs.readFileSync(path.join(captures,
		'2026-10-08-cli-1.0.0-beta.12-editor-6000.6.4f1-windows-x64-' + name + '.json'), 'utf8'));
	const signedOut = JSON.parse(fs.readFileSync(path.join(captures, '2026-12-06-cli-1.0.0-beta.12-linux-x64-auth-signed-out.json'), 'utf8'));
	const buildFailure = JSON.parse(fs.readFileSync(path.join(captures, '2026-12-06-cli-1.0.0-beta.12-windows-x64-build-failure-ndjson.json'), 'utf8'));
	async function replay(record, command, args = [], inspect) {
		const original = cp.spawn;
		cp.spawn = (binary, argv, options) => {
			inspect?.(binary, argv, options);
			const child = new EventEmitter();
			child.pid = 42;
			child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
			child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
			process.nextTick(() => {
				child.stdout.emit('data', record.stdout || '');
				child.stderr.emit('data', record.stderr || '');
				child.emit('exit', record.exitCode, null);
				child.emit('close', record.exitCode, null);
			});
			return child;
		};
		try {
			return await new UnityCliAdapter(process.execPath).invoke(command, args, { timeoutMs: 1000, readOnly: false });
		} finally { cp.spawn = original; }
	}
	await testAsync('CLI direct argv preserves spaces, quotes and shell metacharacters; streams stay separate', async () => {
		const literal = 'project with "quotes" & $(literal) | %value%;';
		const record = { ...version, stderr: proof('edit-fail').stderr };
		assert.ok(record.stderr.length > 0, 'Use nonempty recorded stderr to protect stream separation');
		const result = await replay(record, 'version', [literal, '--', '--format', 'literal'], (binary, args, options) => {
			assert.strictEqual(binary, process.execPath);
			assert.deepStrictEqual(args, ['version', '--format', 'json', '--non-interactive', '--no-banner', '--no-log-proxy', literal, '--', '--format', 'literal']);
			assert.strictEqual(options.shell, false);
			assert.strictEqual(options.windowsHide, true);
		});
		assert.strictEqual(result.ok, true);
		assert.strictEqual(result.stdout, version.stdout);
		assert.strictEqual(result.stderr, record.stderr);
	});
	await testAsync('CLI reports the recorded signed-out auth status as an authentication failure', async () => {
		const result = await replay(signedOut, 'auth', ['status']);
		assert.strictEqual(result.ok, false);
		assert.strictEqual(result.error.code, 'authentication_failed');
		assert.strictEqual(result.exitCode, 3);
		assert.match(result.error.recovery, /Sign in to Unity/);
		assert.strictEqual('data' in result, false);
		const contradictory = { ...signedOut, stdout: signedOut.stdout.replace('"loggedIn": false', '"loggedIn": true') };
		assert.strictEqual((await replay(contradictory, 'auth', ['status'])).error.code, 'invalid_output');
		assert.strictEqual((await replay(signedOut, 'auth', ['login'])).error.code, 'invalid_output');
	});
	await testAsync('CLI reads recorded module status for the exact Editor', async () => {
		for (const [editorVersion, expectedStatus] of [['6000.6.4f1', 'Available'], ['6000.3.9f1', 'Installed']]) {
			const args = ['module', 'list', editorVersion];
			const record = baseline.records.find(item => item.args.slice(0, 4).join(' ') === ['editors', ...args].join(' ') && item.args.includes('--format'));
			assert.ok(record, 'Module list capture is missing for ' + editorVersion);
			const result = await replay(record, 'editors', args);
			assert.strictEqual(result.ok, true);
			assert.strictEqual(result.data.find(entry => entry.id === 'android')?.status, expectedStatus);
		}
	});
	await testAsync('CLI build refuses a missing module before launching the exact Editor', async () => {
		const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-build-module-'));
		const settings = path.join(projectPath, 'ProjectSettings');
		const inventory = baseline.records.find(item => item.args.join(' ') === 'editors -i --format json');
		const editors = JSON.parse(inventory.stdout);
		editors.data = editors.data.map(editor => ({ ...editor, location: process.execPath }));
		let allowBuild = false;
		const builds = [];
		const adapter = new UnityCliAdapter(process.execPath);
		adapter.invoke = async (command, args) => {
			builds.push([command, ...args]);
			if (command === 'version') { return replay(version, command, args); }
			if (args[0] === '-i') { return replay({ ...inventory, stdout: JSON.stringify(editors) }, command, args); }
			if (command === 'editors' && args[0] === 'module') {
				const moduleList = baseline.records.find(item => item.args.slice(0, 4).join(' ') === [command, ...args].join(' ') && item.args.includes('--format'));
				return replay(moduleList, command, args);
			}
			if (allowBuild && command === 'build') {
				return replay(buildFailure, command, args, (_, argv) => {
					assert.deepStrictEqual(argv.slice(0, 3), ['build', '--format', 'ndjson']);
				});
			}
			assert.fail('Unexpected process: ' + command);
		};
		const request = { projectPath, target: 'Android', outputPath: path.join(projectPath, 'Player.apk') };
		try {
			fs.mkdirSync(settings);
			fs.writeFileSync(path.join(settings, 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.4f1\n');
			const result = await adapter.build(request, { readOnly: false, timeoutMs: 5000 });
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.error.code, 'missing_module');
			assert.strictEqual(result.error.editorVersion, '6000.6.4f1');
			assert.strictEqual(result.error.moduleId, 'android');
			assert.match(result.error.recovery, /Android Build Support for Unity 6000\.6\.4f1/);
			assert.deepStrictEqual(builds, [['version'], ['editors', '-i'], ['editors', 'module', 'list', '6000.6.4f1']]);
			builds.length = 0;
			const refused = await adapter.build(request, { timeoutMs: 5000 });
			assert.strictEqual(refused.error.code, 'policy_refused');
			assert.deepStrictEqual(builds, []);
			fs.writeFileSync(path.join(settings, 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.9f1\n');
			allowBuild = true;
			const invoked = await adapter.build(request, { readOnly: false, timeoutMs: 5000 });
			assert.strictEqual(invoked.ok, false);
			assert.strictEqual(invoked.error.code, 'build_failed');
			assert.strictEqual(invoked.error.nativeCode, 'BUILD_FAILED');
			assert.strictEqual(invoked.exitCode, 6);
			assert.match(invoked.error.recovery, /Editor build log/);
			assert.strictEqual('data' in invoked, false);
			assert.deepStrictEqual(builds, [['version'], ['editors', '-i'], ['editors', 'module', 'list', '6000.3.9f1'],
				['build', projectPath, '--target', 'Android', '--editor-path', process.execPath, '--output-path', request.outputPath, '--no-tail']]);
			builds.length = 0;
			fs.writeFileSync(path.join(settings, 'ProjectVersion.txt'), 'm_EditorVersion: 6000.6.999f1\n');
			const missingEditor = await adapter.build(request, { readOnly: false, timeoutMs: 5000 });
			assert.strictEqual(missingEditor.error.code, 'missing_editor');
			assert.strictEqual(missingEditor.error.editorVersion, '6000.6.999f1');
			assert.deepStrictEqual(builds, [['version'], ['editors', '-i']]);
			builds.length = 0;
			fs.writeFileSync(path.join(settings, 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.9f1\n');
			const duplicate = editors.data.find(editor => editor.version === '6000.3.9f1');
			editors.data.push({ ...duplicate, architecture: 'arm64' });
			const ambiguousEditor = await adapter.build(request, { readOnly: false, timeoutMs: 5000 });
			assert.strictEqual(ambiguousEditor.error.code, 'ambiguous_editor');
			assert.strictEqual(ambiguousEditor.error.editorVersion, '6000.3.9f1');
			assert.deepStrictEqual(builds, [['version'], ['editors', '-i']]);
		} finally {
			fs.rmSync(projectPath, { recursive: true, force: true });
		}
	});
	await testAsync('CLI build accepts a complete NDJSON result and rejects incomplete or contaminated streams', async () => {
		const [progress, terminal] = buildFailure.stdout.trimEnd().split('\n');
		const success = JSON.stringify({ ...JSON.parse(terminal), success: true, data: { built: true }, errors: [] });
		const completed = await replay({ ...buildFailure, exitCode: 0, stdout: progress + '\n' + success + '\n' }, 'build', ['--no-tail']);
		assert.strictEqual(completed.ok, true);
		assert.deepStrictEqual(completed.data, { built: true });
		for (const stdout of [progress, progress + '\n' + terminal.slice(0, -1), buildFailure.stdout + terminal, buildFailure.stdout + progress, buildFailure.stdout + 'invalid']) {
			const result = await replay({ ...buildFailure, stdout }, 'build', ['--no-tail']);
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.error.code, 'invalid_output');
			assert.strictEqual(result.error.outputExcerpt, stdout.slice(0, 500));
			assert.strictEqual('data' in result, false);
		}
	});
	const missingEditor = JSON.parse(fs.readFileSync(path.join(captures, '2026-10-08-cli-1.0.0-beta.12-windows-x64-missing-editor.json'), 'utf8'));
	const acceptance = JSON.parse(fs.readFileSync(path.join(captures, '2026-11-30-cli-1.0.0-beta.12-windows-x64-acceptance.json'), 'utf8'));
	test('fresh CLI acceptance capture omits the host GI cache path', () => {
		assert.ok(!acceptance.records.some(record => /^\s*Created GICache directory at [A-Z]:[\\/]/im.test(record.stderr ?? '')));
	});
	const accepted = name => acceptance.records.find(record => record.name === name);
	const compileFailure = proof('run-cached-framework-incompatible');
	const locked = JSON.parse(fs.readFileSync(path.join(captures, '2026-11-30-cli-1.0.0-beta.12-windows-x64-locked-project.json'), 'utf8'));
	for (const [name, record, command, code, nativeCode, editorVersion] of [
		['missing exact Editor', missingEditor, 'open', 'missing_editor', 'COMMAND_FAILED', '6000.6.999f1'],
		['missing exact Editor with architecture', accepted('missing exact Editor'), 'run', 'missing_editor', 'COMMAND_FAILED', '6000.6.4f1'],
		['project open in a running Editor', { ...locked.cliTest, stdout: locked.cliTest.stdout.replaceAll('(PID <pid>)', '(PID 12345)') }, 'test', 'project_locked', 'COMMAND_FAILED'],
		['unexpected lock owner format stays generic', locked.cliTest, 'test', 'operation_failed', 'COMMAND_FAILED'],
		['iOS native build refusal', accepted('missing module native target'), 'build', 'operation_failed', 'COMMAND_FAILED'],
		['iOS execute-method module failure framing', accepted('missing module execute method'), 'build', 'invalid_output', undefined],
		['compiler batch abort', compileFailure, 'run', 'compile_failed', 'COMMAND_FAILED'],
		['compiler errors without a batch abort stay generic', { ...compileFailure, stderr: compileFailure.stderr.replaceAll('Aborting batchmode due to failure:', '') }, 'run', 'operation_failed', 'COMMAND_FAILED'],
		['failing test', proof('edit-fail'), 'test', 'tests_failed', 'TESTS_FAILED'],
		['CLI test deadline', proof('test-timeout'), 'test', 'timed_out', 'TEST_TIMED_OUT'],
		['CLI run deadline', proof('run-timeout'), 'run', 'timed_out', 'COMMAND_FAILED'],
		['invalid test argument', proof('test-list'), 'test', 'invalid_arguments', 'INVALID_COMMAND_ARGS'],
		['native Ctrl+C', proof('test-cancel'), 'test', 'cancelled', undefined],
		['mixed build framing', proof('build-dirty-versioned'), 'build', 'invalid_output', undefined],
		['mixed module failure framing', proof('missing-module'), 'build', 'invalid_output', undefined]
	]) {
		await testAsync('CLI recorded failure: ' + name, async () => {
			const result = await replay(record, command);
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.error.code, code);
			assert.strictEqual(result.error.nativeCode, nativeCode);
			assert.strictEqual(result.exitCode, record.exitCode);
			assert.ok(!result.error.outputExcerpt || result.error.outputExcerpt.length <= 500);
			assert.strictEqual('data' in result, false);
			assert.strictEqual(result.error.editorVersion, editorVersion);
		});
	}
	await testAsync('CLI rejects truncated, trailing and contradictory JSON instead of partial success', async () => {
		for (const record of [
			{ ...version, stdout: version.stdout.trim().slice(0, -1) },
			{ ...version, exitCode: 97, stdout: version.stdout.trim().slice(0, -1) },
			{ ...version, stdout: version.stdout + '\n' + version.stdout },
			{ ...version, exitCode: 6 },
			{ ...version, stdout: version.stdout + 'x'.repeat(1024 * 1024) }
		]) {
			const result = await replay(record, 'version');
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.error.code, 'invalid_output');
			assert.strictEqual(result.error.outputExcerpt, record.stdout.slice(0, 500));
			assert.strictEqual(result.exitCode, record.exitCode);
			assert.strictEqual('data' in result, false);
		}
		const unknown = await replay({ ...proof('run-cached-framework-incompatible'), exitCode: 97 }, 'run');
		assert.strictEqual(unknown.error.code, 'unknown_exit');
		assert.strictEqual(unknown.error.nativeCode, 'COMMAND_FAILED');
		assert.strictEqual(unknown.exitCode, 97);
	});
	await testAsync('CLI policy, invalid deadline and explicit missing override refuse before spawn', async () => {
		const original = cp.spawn;
		cp.spawn = () => { throw new Error('Must not spawn'); };
		try {
			const adapter = new UnityCliAdapter(path.join(os.tmpdir(), 'uct-no-such-cli'), { ...process.env, UNITY_CURSOR_TOOLKIT_UNITY_CLI_PATH: process.execPath });
			assert.strictEqual((await adapter.invoke('build', [], { timeoutMs: 1000 })).error.code, 'policy_refused');
			assert.strictEqual((await adapter.invoke('list', ['--project-path', 'owned project'], { timeoutMs: 1000 })).error.code, 'cli_not_found');
			for (const args of [[], ['--project-path', ''], ['--project-path', 'owned', '--all'], ['--project', 'owned']]) {
				assert.strictEqual((await adapter.invoke('list', args, { timeoutMs: 1000 })).error.code, 'policy_refused');
			}
			assert.strictEqual((await adapter.invoke('version', [], { timeoutMs: 0 })).error.code, 'invalid_arguments');
			assert.strictEqual((await adapter.invoke('version', ['--format', 'human'], { timeoutMs: 1000 })).error.code, 'invalid_arguments');
			assert.strictEqual((await adapter.probe({ timeoutMs: 1000 })).error.code, 'cli_not_found');
			assert.strictEqual((await new UnityCliAdapter(undefined, { PATH: '' }).probe({ timeoutMs: 1000 })).error.code, 'cli_not_found');
			const abort = new AbortController(); abort.abort();
			assert.strictEqual((await adapter.probe({ timeoutMs: 1000, signal: abort.signal })).error.code, 'cancelled');
		} finally { cp.spawn = original; }
	});
	await testAsync('CLI environment/PATH resolution and version mismatch retain found version and path', async () => {
		const original = cp.spawn;
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-cli-path-'));
		const binary = path.join(tmp, process.platform === 'win32' ? 'unity.exe' : 'unity');
		fs.writeFileSync(binary, ''); if (process.platform !== 'win32') { fs.chmodSync(binary, 0o755); }
		cp.spawn = () => {
			const child = new EventEmitter();
			child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
			child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
			process.nextTick(() => {
				const data = JSON.parse(version.stdout); data.data.version = 'fixture-version-mismatch';
				child.stdout.emit('data', JSON.stringify(data)); child.emit('close', 0, null);
			});
			return child;
		};
		try {
			for (const env of [{ UNITY_CURSOR_TOOLKIT_UNITY_CLI_PATH: binary }, { PATH: tmp }]) {
				const result = await new UnityCliAdapter(undefined, env).probe({ timeoutMs: 1000 });
				assert.strictEqual(result.ok, false);
				assert.strictEqual(result.error.code, 'version_mismatch');
				assert.strictEqual(result.error.expectedVersion, UNITY_CLI_EXPECTED_VERSION);
				assert.strictEqual(result.error.foundVersion, 'fixture-version-mismatch');
				assert.strictEqual(result.binaryPath, binary);
				assert.strictEqual('data' in result, false);
			}
			if (process.platform === 'win32') {
				const wrapper = path.join(tmp, 'unity.cmd'); fs.writeFileSync(wrapper, '');
				assert.strictEqual((await new UnityCliAdapter(wrapper).probe({ timeoutMs: 1000 })).error.code, 'unsupported_binary');
			}
		} finally { cp.spawn = original; fs.rmSync(tmp, { recursive: true, force: true }); }
	});
	await testAsync('CLI spawn exceptions and error events return typed failure', async () => {
		const original = cp.spawn;
		try {
			cp.spawn = () => { throw new Error('fixture spawn refusal'); };
			assert.strictEqual((await new UnityCliAdapter(process.execPath).probe({ timeoutMs: 1000 })).error.code, 'spawn_failed');
			cp.spawn = () => {
				const child = new EventEmitter();
				process.nextTick(() => child.emit('error', new Error('fixture event refusal')));
				return child;
			};
			assert.strictEqual((await new UnityCliAdapter(process.execPath).probe({ timeoutMs: 1000 })).error.code, 'spawn_failed');
		} finally { cp.spawn = original; }
	});
	if (process.platform === 'win32') {
		await testAsync('CLI teardown failure is not reported as confirmed cancellation', async () => {
			const originalSpawn = cp.spawn, originalExecFile = cp.execFile;
						cp.spawn = () => { const child = new EventEmitter(); child.pid = 42; return child; };
			cp.execFile = (_binary, _args, _options, done) => { process.nextTick(() => done(new Error('fixture cleanup refused'))); };
			try {
				const result = await new UnityCliAdapter(process.execPath).invoke('version', [], { timeoutMs: 10 });
				assert.strictEqual(result.error.code, 'cleanup_failed');
				assert.strictEqual(result.error.terminationReason, 'timed_out');
			} finally { cp.spawn = originalSpawn; cp.execFile = originalExecFile; }
		});
	}
	await testAsync('CLI caller timeout/cancel terminate only owned parent and descendant; sentinel survives', async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-cli-owned-'));
		const sentinel = cp.spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
		const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
		const wait = ms => new Promise(done => setTimeout(done, ms));
		const owned = [];
		try {
			fs.writeFileSync(path.join(tmp, 'version'), "const cp=require('child_process'),fs=require('fs');const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});fs.writeFileSync(process.env.UCT_CLI_PIDS,JSON.stringify({parent:process.pid,descendant:child.pid}));setInterval(()=>{},1000);");
			for (const reason of ['timed_out', 'cancelled']) {
				const pidsFile = path.join(tmp, reason + '.json');
				const controller = new AbortController();
				const started = Date.now();
				const pending = new UnityCliAdapter(process.execPath, { ...process.env, UCT_CLI_PIDS: pidsFile }).invoke('version', [], { cwd: tmp, timeoutMs: 2000, signal: controller.signal });
				while (!fs.existsSync(pidsFile) && Date.now() - started < 1500) { await wait(10); }
				assert.ok(fs.existsSync(pidsFile), 'Owned fixture reported its process tree');
				const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
				owned.push(pids.parent, pids.descendant);
				if (reason === 'cancelled') { controller.abort(); }
				const result = await pending;
				assert.strictEqual(result.ok, false);
				assert.strictEqual(result.error.code, reason, result.error.message);
				assert.strictEqual(result.error.terminationReason, reason);
				const deadline = Date.now() + 1000;
				while (owned.some(alive) && Date.now() < deadline) { await wait(10); }
				assert.ok(!alive(pids.parent) && !alive(pids.descendant), 'Owned process tree exited');
				assert.ok(alive(sentinel.pid), 'Unrelated sentinel remains alive');
				assert.ok(Date.now() - started < 7000, 'Cleanup has a bounded deadline');
			}
		} finally {
			for (const pid of owned) { if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} } }
			sentinel.kill(); fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
	await testAsync('CLI module registers doctor and exposes only selected diagnostics', async () => {
		const { UnityCliModule } = require(path.join(outDir, 'unity-cli', 'index'));
		const { StatusBarController } = require(path.join(outDir, 'core', 'statusBarController'));
		const originalProbe = UnityCliAdapter.prototype.probe, originalInvoke = UnityCliAdapter.prototype.invoke;
		const originalOutput = vscode.window.createOutputChannel, originalStatusBar = vscode.window.createStatusBarItem;
		const originalWarning = vscode.window.showWarningMessage, originalError = vscode.window.showErrorMessage;
		const commands = new Map(), statuses = [], actions = [], lines = [], notifications = [], items = [];
		const marker = 'synthetic-private-marker';
		const goodProbe = () => ({ ok: true, binaryPath: process.execPath, exitCode: 0, signal: null, stdout: '', stderr: '', warnings: [], data: { version: UNITY_CLI_EXPECTED_VERSION, expectedVersion: UNITY_CLI_EXPECTED_VERSION } });
		const goodData = () => ({ platform: 'fixture', arch: 'x64', checks: [{ id: 'runtime', status: 'ok', messageKey: marker }], auth: { email: marker }, recentLog: [marker] });
		const privateFailure = code => ({ ok: false, binaryPath: process.execPath, exitCode: 6, signal: null, stdout: marker, stderr: marker, error: { code, nativeCode: marker, message: marker, recovery: marker, expectedVersion: marker, foundVersion: marker } });
		const assertPrivateAbsent = () => assert.ok(![...lines, ...notifications.map(item => item.message), ...items.flatMap(item => [String(item.text), String(item.tooltip)])].join('\n').includes(marker), 'CLI UI exposed private native diagnostic data');
		let disposed = false;
		UnityCliAdapter.prototype.probe = async () => goodProbe();
		UnityCliAdapter.prototype.invoke = async command => {
			assert.strictEqual(command, 'doctor');
			return { ok: true, warnings: [], data: goodData() };
		};
		vscode.window.createOutputChannel = () => ({ clear() {}, show() {}, appendLine: line => lines.push(line), dispose() { disposed = true; } });
		vscode.window.createStatusBarItem = () => {
			const item = { show() {}, hide() {}, dispose() {} }; items.push(item); return item;
		};
		vscode.window.showWarningMessage = async message => { notifications.push({ severity: 'warning', message }); };
		vscode.window.showErrorMessage = async message => { notifications.push({ severity: 'error', message }); };
		const statusBar = new StatusBarController({ subscriptions: [] });
		const module = new UnityCliModule(result => { statuses.push(result); statusBar.setUnityCliStatus(result); });
		try {
			await module.activate({ registerCommand: (id, run) => commands.set(id, run), registerStatusBarContributor: contributor => actions.push(...contributor.getActions()) });
			await commands.get('unity-cursor-toolkit.doctor')();
			assert.strictEqual(actions[0].command, 'unity-cursor-toolkit.doctor');
			assert.strictEqual(statuses.at(-1).data.version, UNITY_CLI_EXPECTED_VERSION);
			assert.ok(lines.some(line => line.includes(UNITY_CLI_EXPECTED_VERSION)));
			assert.ok(lines.includes('Binary: ' + process.execPath));
			assert.ok(items.at(-1).text.includes(UNITY_CLI_EXPECTED_VERSION));
			assert.ok(items.at(-1).tooltip.includes('Binary: ' + process.execPath));
			assertPrivateAbsent();

			lines.length = 0;
			UnityCliAdapter.prototype.invoke = async () => ({ ok: true, warnings: [], data: { platform: marker, arch: marker, checks: [{ id: marker, status: marker }, { id: marker, status: 'ok' }] } });
			await commands.get('unity-cursor-toolkit.doctor')();
			assertPrivateAbsent();
			assert.ok(lines.includes('Doctor checks: 2; ok: 1; other: 1.'));

			for (const stage of ['probe', 'doctor']) for (const code of ['operation_failed', 'version_mismatch']) {
				lines.length = 0; notifications.length = 0;
				UnityCliAdapter.prototype.probe = async () => stage === 'probe' ? privateFailure(code) : goodProbe();
				UnityCliAdapter.prototype.invoke = async () => privateFailure(code);
				await commands.get('unity-cursor-toolkit.doctor')();
				assertPrivateAbsent();
				const expected = code === 'version_mismatch' ? 'version_mismatch: Expected Unity CLI ' + UNITY_CLI_EXPECTED_VERSION + '; found unverified version.' : code + ': Unity CLI diagnostics failed. Check the pinned CLI installation and configuration.';
				assert.ok(lines.includes(expected));
				assert.ok(notifications.some(item => item.severity === (code === 'version_mismatch' ? 'warning' : 'error') && item.message === expected));
				assert.ok(lines.includes('Binary: ' + process.execPath));
			}
			for (const version of [marker, '1.0.0-beta.12\n' + marker, '1.2.3-' + 'x'.repeat(65), null]) {
				lines.length = 0; notifications.length = 0;
				UnityCliAdapter.prototype.probe = async () => ({ ...privateFailure('version_mismatch'), error: { ...privateFailure('version_mismatch').error, foundVersion: version } });
				await commands.get('unity-cursor-toolkit.doctor')();
				assertPrivateAbsent();
				assert.ok(items.at(-1).text.includes('unverified version'));
				assert.strictEqual(items.at(-1).tooltip, 'version_mismatch: Expected Unity CLI ' + UNITY_CLI_EXPECTED_VERSION + '; found unverified version.\nBinary: ' + process.execPath + '\nClick to run Unity CLI Doctor.');
				UnityCliAdapter.prototype.probe = async () => ({ ...goodProbe(), data: { version, expectedVersion: marker } });
				await commands.get('unity-cursor-toolkit.doctor')();
				assertPrivateAbsent();
				assert.ok(lines.includes('Unity CLI: unverified version (expected ' + UNITY_CLI_EXPECTED_VERSION + ')'));
			}
			UnityCliAdapter.prototype.probe = async () => ({ ...privateFailure('version_mismatch'), error: { ...privateFailure('version_mismatch').error, foundVersion: '1.0.0-beta.11' } });
			UnityCliAdapter.prototype.invoke = async () => ({ ok: true, warnings: [], data: goodData() });
			await commands.get('unity-cursor-toolkit.doctor')();
			assert.ok(items.at(-1).text.includes('1.0.0-beta.11'));
			const mismatch = 'version_mismatch: Expected Unity CLI ' + UNITY_CLI_EXPECTED_VERSION + '; found 1.0.0-beta.11.';
			assert.ok(lines.includes(mismatch));
			assert.ok(notifications.some(item => item.severity === 'warning' && item.message === mismatch));
			assert.ok(items.at(-1).tooltip.includes(mismatch));
			assertPrivateAbsent();
			UnityCliAdapter.prototype.probe = async () => goodProbe();
			for (const data of [null, { platform: 'fixture', arch: 'x64', checks: [] }, { platform: 'fixture', arch: 'x64', checks: [{ id: 'runtime' }] }]) {
				lines.length = 0;
				UnityCliAdapter.prototype.invoke = async () => ({ ok: true, warnings: [], data });
				await commands.get('unity-cursor-toolkit.doctor')();
				assert.ok(lines.some(line => line.includes('invalid_output')));
				assert.ok(!lines.some(line => line.includes('Doctor checks')));
			}
			await module.deactivate(); assert.ok(disposed);
			const logged = [], originalConsoleError = console.error;
			console.error = message => logged.push(message);
			const failingModule = new UnityCliModule(() => { throw new Error(marker); });
			try {
				await failingModule.activate({ registerCommand() {}, registerStatusBarContributor() {} });
				await new Promise(done => setImmediate(done));
				await failingModule.deactivate();
				assert.ok(logged.includes('[UnityCliModule] Diagnostic activation failed.'));
				assert.ok(!logged.join('\n').includes(marker), 'Activation logging exposed private exception data');
			} finally { console.error = originalConsoleError; }
		} finally {
			await module.deactivate(); statusBar.dispose();
			UnityCliAdapter.prototype.probe = originalProbe; UnityCliAdapter.prototype.invoke = originalInvoke;
			vscode.window.createOutputChannel = originalOutput; vscode.window.createStatusBarItem = originalStatusBar;
			vscode.window.showWarningMessage = originalWarning; vscode.window.showErrorMessage = originalError;
		}
	});
}

function testCliEvidencePrivacy() {

	test('native CI smoke failures keep Editor logs out of job output', () => {
		const source = fs.readFileSync(path.join(__dirname, '../scripts/run-internal-unity-smoke.js'), 'utf8');
		const begin = source.indexOf('function runProcess('), end = source.indexOf('function parseToolResult(', begin);
		assert.ok(begin >= 0 && end > begin, 'Native runner owner boundary missing');
		const probe = [
			"const vm=require('vm'),{EventEmitter}=require('events');let childOutput='';",
			"const context={unityLogPath:'fixture.log',tail:()=> 'fixtureSensitive',spawn:(_command,_args,options)=>{const child=new EventEmitter();if(options.stdio!=='ignore')childOutput='fixtureSensitive';process.nextTick(()=>child.emit('exit',1,null));return child;}};",
			"vm.createContext(context);vm.runInContext(" + JSON.stringify(source.slice(begin, end)) + ",context);",
			"context.runProcess('Unity',[]).then(()=>{throw Error('Expected failure');},error=>{process.stdout.write(JSON.stringify({message:error.message,childOutput}));});"
		].join('\n');
		const result = require('child_process').spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', timeout: 10000 });
		assert.strictEqual(result.status, 0, result.stderr);
		const output = JSON.parse(result.stdout);
		assert.ok(output.message.includes('code=1'));
		assert.ok(!JSON.stringify(output).includes('fixtureSensitive'), 'Raw Editor diagnostics leaked into CI output');
	});
	test('CLI and Pipeline captures redact identities and keep public evidence', () => {
		const root = path.resolve(__dirname, '../../experiments/unity-cli-baseline/captures');
		const read = file => {
			try { return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')); }
			catch { throw new Error(file + ': invalid capture JSON'); }
		};
		const baseline = read('2026-10-08-cli-1.0.0-beta.12-windows-x64.json');
		assert.ok(/^[a-f0-9]{64}$/.test(baseline.binarySha256), 'CLI checksum must remain a SHA-256 digest');
		const sensitive = /licensing|Session[ -]?Id|Correlation[ -]?Id|Machine[ -]?Id|access[ -]?token|bearer|license[ -]?(?:serial|key|id)|hardware[ -]?id|user[ -]?id|account[ -]?id|^\s*(?:Id|Product|Type|Expiration):|^\s*[A-Za-z0-9+\/=_-]{32,}\s*$/im;
		const inspect = (value, file) => {
			if (!value || typeof value !== 'object') return;
			for (const [key, item] of Object.entries(value)) {
				if (['stdout', 'stderr', 'editorLog'].includes(key) && typeof item === 'string') {
					const log = item.split(/\r?\n/).filter(line => !/^\s*<[^>]+>\s*$/.test(line)).join('\n');
					assert.ok(!sensitive.test(log), file + ': unredacted identity or licensing log field');
				} else inspect(item, file);
			}
		};

		const marker = 'fixtureSensitive';
		const rawLog = '-hubSessionId\n' + marker + '\nSession Id: ' + marker + '\nId: ' + marker + '\nProduct: ' + marker + '\nType: ' + marker + '\nExpiration: ' + marker + '\npublic diagnostic\n';
		const sourceRoot = path.resolve(root, '..');
		for (const file of ['capture-baseline.js', 'capture-proof.js']) {
			const source = fs.readFileSync(path.join(sourceRoot, file), 'utf8');
			const baselineScript = file === 'capture-baseline.js';
			const start = source.indexOf(baselineScript ? 'function scrubRoots(' : 'function scrub(');
			const end = source.indexOf(baselineScript ? 'const commands =' : "if (name === 'build-dirty-versioned'", start);
			assert.ok(start >= 0 && end > start, file + ': scrubber boundary missing');
			const context = { root: '/fixture', repo: '/fixture', editorRoots: [], process: { env: {} } };
			require('vm').createContext(context);
			require('vm').runInContext(source.slice(start, end), context);
			for (const text of [context.scrub(rawLog), ...(baselineScript ? [JSON.parse(context.output(JSON.stringify({ success: true, data: { log: rawLog } }))).data.log] : [])]) {
				assert.ok(!text.includes(marker), file + ': credential continuation leaked');
				assert.ok(text.includes('public diagnostic'), file + ': public diagnostic removed');
			}
		}

		const pipelineRoot = path.resolve(root, '../../pipeline-install-proof');
		const pipelineSource = fs.readFileSync(path.join(pipelineRoot, 'capture-proof.js'), 'utf8');
		const pipelineStart = pipelineSource.indexOf('function withoutSecrets(');
		const pipelineEnd = pipelineSource.indexOf('function record(', pipelineStart);
		const logExpression = pipelineSource.match(/evidence\.editorLog = ([^\n]+);/);
		assert.ok(pipelineStart >= 0 && pipelineEnd > pipelineStart && logExpression, 'Pipeline log sanitizer boundary missing');
		const pipelineContext = {
			fixture: undefined, editorRoot: undefined, binaryPath: undefined, log: rawLog,
			os: { tmpdir: () => '', homedir: () => '', hostname: () => '' }, process: { env: {} }
		};
		require('vm').createContext(pipelineContext);
		require('vm').runInContext(pipelineSource.slice(pipelineStart, pipelineEnd), pipelineContext);
		const pipelineLog = require('vm').runInContext(logExpression[1], pipelineContext);
		assert.ok(!pipelineLog.includes(marker), 'Pipeline capture leaked an identity or licensing continuation');
		assert.ok(pipelineLog.includes('public diagnostic'), 'Pipeline capture removed public diagnostics');
		const publicData = { Id: 'public-id', Product: 'public-product', Type: 'public-type', binarySha256: baseline.binarySha256 };
		assert.strictEqual(JSON.stringify(pipelineContext.scrub(publicData)), JSON.stringify(publicData), 'Pipeline scrubber changed public metadata');
		for (const file of fs.readdirSync(path.join(pipelineRoot, 'results')).filter(file => file.endsWith('.json'))) {
			let capture;
			try { capture = JSON.parse(fs.readFileSync(path.join(pipelineRoot, 'results', file), 'utf8')); }
			catch { throw new Error(file + ': invalid Pipeline capture JSON'); }
			inspect(capture, file);
		}
		for (const file of fs.readdirSync(root).filter(file => file.endsWith('.json'))) inspect(read(file), file);
	});
}

function testCoreClrEvidencePrivacy() {
	test('Unity proof captures remove identity and licensing continuations', () => {
		const root = path.resolve(__dirname, '../../experiments/coreclr-package-audit');
		const input = '-hubSessionId\nfixtureSensitive\nSession Id: fixtureSensitive\nCorrelation-Id: fixtureSensitive\nMachine Id: fixtureSensitive\nId: fixtureSensitive\nProduct: fixtureSensitive\nType: fixtureSensitive\nExpiration: fixtureSensitive\npublic diagnostic\n';
		for (const [file, symbol, endMarker, startMarker] of [
			['run-lifecycle-probe.js', 'sanitize', '\n\t\t};'],
			['run-render-smoke.js', 'clean', '\n\t};'],
			['../coreclr-debug-probe/run-debug-probe.js', 'sanitize', '\n\t\t};'],
			['../assistant-relay-probe/run-assistant-probe.js', 'sanitize', ' };'],
			['../assistant-relay-probe/run-assistant-probe.js', 'sanitize', '\n\t}', 'function sanitize(text) {'],
			['../test-runner-bridge/run-bridge-proof.js', 'sanitize', '\n\t}', 'function sanitize(text, raw = false) {'],
			['../test-runner-bridge/run-optional-compile-proof.js', 'sanitize', '\n\t}', 'function sanitize(text, rawLog = false) {'],
			['../../unity-cursor-toolkit/scripts/run-editor-window-capture-spike.js', 'sanitizeLog', "\n\t}).join('\\n');\n}", 'function cleanString(value) {'],
			['../../unity-cursor-toolkit/scripts/build-viewport-service.js', 'sanitizeLog', "\n\t}).join('\\n');\n}", 'function clean(value) {'],
			['../../unity-cursor-toolkit/scripts/run-viewport-service.js', 'sanitizeLog', "\n\t}).join('\\n');\n}", 'function clean(value) {'],
			['../../unity-cursor-toolkit/scripts/measure-viewport-service.js', 'sanitizeLog', "\n\t}).join('\\n');\n}", 'function clean(value) {']
		]) {
			const source = fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
			const start = source.indexOf(startMarker || 'const ' + symbol + ' = value => {');
			const end = source.indexOf(endMarker, start) + endMarker.length;
			assert.ok(start >= 0 && end > start + endMarker.length, file + ': sanitizer boundary missing');
			const sanitize = require('vm').runInNewContext(source.slice(start, end) + '\n' + symbol, {
				input, fixture: '/fixture', unityPath: '/editor/Unity', unity: '/editor/Unity', debugRoot: '/debugger', sanitizers: [], replacements: [], path,
				project: '/fixture', projectRoot: '/fixture', proofRoot: '/proof', ownedRoot: '/output', repo: '/repo', repoRoot: '/repo', options: { unity: '/editor/Unity', proofRoot: '/proof' },
				os: { homedir: () => '/home/fixture', hostname: () => 'fixtureHost', networkInterfaces: () => ({}) }
			});
			const output = sanitize(input);
			assert.ok(!output.includes('fixtureSensitive'), file + ': sanitizer leaked an identity or licensing value');
			assert.ok(output.includes('public diagnostic'), file + ': sanitizer removed public diagnostics');
			if (symbol === 'sanitizeLog') {
				const label = 'DOTNET_SYSTEM_GLOBALIZATION_USENLS', secret = 'private'.repeat(6);
				assert.strictEqual(sanitize(label + '=1'), label + '=1');
				if (file.endsWith('-viewport-service.js')) assert.ok(!sanitize('ContinuationId: fixtureSensitive').includes('fixtureSensitive'));
				assert.ok(sanitize(label + '=' + secret).startsWith(label + '='));
				for (const value of [label + '=' + secret, 'inline ' + secret + ' end', 'inline ' + secret + '== end', secret + '+/=']) {
					assert.ok(!sanitize(value).includes(secret), 'viewport capture retained an opaque value');
				}
			}
			if (file.includes('/test-runner-bridge/')) {
				const opaque = 'fixture'.repeat(6) + '+/=';
				assert.ok(!sanitize(opaque, true).includes(opaque), file + ': raw log retained an opaque credential');
				assert.strictEqual(sanitize(opaque, false), opaque, file + ': structured public values changed');
				assert.strictEqual(sanitize('[Physics::Module] Id: 0x12345678', true), '[Physics::Module] Id: 0x12345678');
				assert.strictEqual(sanitize('DOTNET_SYSTEM_GLOBALIZATION_USENLS=1', true), 'DOTNET_SYSTEM_GLOBALIZATION_USENLS=1');
			}
		}
		for (const file of [
			'results/unity7-lifecycle-2026-10-08T04-57-52-040Z/Editor.log',
			'results/unity7-console-reset-baseline-2026-10-08T05-29-37-263Z/Editor.log',
			'results/unity7-package-lifecycle-2026-10-08T05-27-37-571Z/Editor.log',
			'results/unity7-urp-smoke-2026-10-08T05-58-37-071Z/Editor.log',
			'../coreclr-debug-probe/results/unity7-netcoredbg-2026-10-08T06-00-43-631Z/build.log',
			'../coreclr-debug-probe/results/unity7-netcoredbg-2026-10-08T06-00-43-631Z/editor.log',
			'../assistant-relay-probe/results/assistant-relay-2026-10-08T06-22-05-773Z/editor.log',
			'../assistant-relay-probe/results/assistant-relay-2026-10-08T06-25-10-927Z/editor.log',
			'../assistant-relay-probe/results/assistant-relay-2026-10-08T06-36-43-227Z/editor.log',
			'results/unity6-package-lifecycle-2026-10-08T06-48-05-022Z/Editor.log',
			'results/unity6-package-lifecycle-2026-10-08T06-51-17-382Z/Editor.log',
			'results/unity7-package-lifecycle-2026-10-08T06-53-39-341Z/Editor.log',
			'../test-runner-bridge/results/absent-2026-10-08T06-55-44-135Z/editor.log',
			'../test-runner-bridge/results/absent-2026-10-08T07-29-54-107Z/editor.log',
			'../test-runner-bridge/results/bridge-absent-2026-10-08T07-38-39-672Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T07-38-57-653Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T07-44-20-292Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T07-53-48-415Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T07-58-15-643Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T07-59-23-494Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T08-09-27-212Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T08-15-52-148Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T08-19-44-038Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T08-27-02-241Z/editor.log',
			'../test-runner-bridge/results/bridge-present-2026-10-08T08-31-11-797Z/editor.log',
			'../test-runner-bridge/results/present-2026-10-08T06-55-58-646Z/editor.log',
			'../test-runner-bridge/results/present-2026-10-08T07-30-11-939Z/editor.log'
		]) {
			const capture = fs.readFileSync(path.join(root, file), 'utf8');
			const log = capture.split(/\r?\n/).filter(line => !/^\s*<[^>]+>\s*$/.test(line)
				&& !/^-+$/.test(line.trim()) && !/^__uct_lifecycle_current_[a-f0-9]{32}$/.test(line.trim())).join('\n');
			assert.ok(!/^\s*(?:(?:Session|(?:External )?Correlation|Machine)[ -]?Id|Id|Product|Type|Expiration):|^\s*[A-Za-z0-9+\/_-]{32,}={0,2}\s*$/im.test(log), file + ': Unity capture contains an identity or licensing value');
		}
	});
}


async function testAssistantRelayProof() {
	const root = path.resolve(__dirname, '../../experiments/assistant-relay-probe');
	const runner = fs.readFileSync(path.join(root, 'run-assistant-probe.js'), 'utf8');
	const providerSource = fs.readFileSync(path.join(root, 'relay-provider.js'), 'utf8');
	const localRequire = require('module').createRequire(path.join(root, 'run-assistant-probe.js'));
	const providerHash = require('crypto').createHash('sha256').update(providerSource).digest('hex');
	const valid = { passed: true, providerSha256: providerHash, allowed: { isError: false }, faults: [{}] };
	await testAsync('Assistant proof refuses failed or unbound policy evidence before Editor work', async () => {
		const evaluate = evidence => {
			const context = { __dirname: root, process: { argv: ['node', 'probe', '--policy-evidence', 'policy-fixture'] },
				require: name => name === 'fs' ? { ...fs, readFileSync: (file, ...args) => file === 'policy-fixture' ? JSON.stringify(evidence) : fs.readFileSync(file, ...args) } : localRequire(name) };
			const end = runner.lastIndexOf('\nmain().catch(');
			assert.ok(end > 0, 'Assistant runner entry boundary missing');
			require('vm').runInNewContext(runner.slice(0, end), context);
			return context.main();
		};
		for (const evidence of [
			{ ...valid, passed: false }, { ...valid, providerSha256: undefined },
			{ ...valid, providerSha256: '0'.repeat(64) }, { ...valid, allowed: { isError: true } },
			{ ...valid, policyTests: { ...valid, passed: false } }
		]) await assert.rejects(evaluate(evidence), /successful policy checks|current provider|does not match current provider/);
		for (const evidence of [valid, { ...valid, policyTests: valid }])
			await assert.rejects(evaluate(evidence), /--editor and --archive are required/);
	});
	test('Assistant proof requires normal relay exit before successful cleanup', () => {
		const expression = runner.match(/record\.normalEditorExit = ([^\n]+);/);
		assert.ok(expression, 'Assistant cleanup decision missing');
		for (const [childExit, expected] of [
			[{ exited: true, code: 0, signal: null }, true],
			[{ exited: true, code: 9, signal: null }, false],
			[{ exited: true, code: 0, signal: 'SIGTERM' }, false],
			[{ exited: false, code: 0, signal: null }, false]
		]) {
			const result = require('vm').runInNewContext(expression[1], {
				record: { editorExit: { code: 0 }, remainingOwnedProcesses: [], childExit }, relay: {},
				fs: { existsSync: () => true }, path, proof: '/owned-proof'
			});
			assert.strictEqual(result, expected, 'Relay failure must block normal cleanup');
		}
	});
	test('Assistant relay rejects malformed JSON-RPC without escaping pending-request cleanup', () => {
		const relayModule = { exports: {} };
		require('vm').runInNewContext(providerSource, { module: relayModule, require: localRequire, clearTimeout, setTimeout });
		const { RelayClient } = relayModule.exports;
		for (const value of [null, [], 'unexpected', 7]) {
			let rejected;
			const client = Object.assign(Object.create(RelayClient.prototype), {
				buffer: '', messages: [], pending: new Map([[1, { reject: error => { rejected = error; } }]])
			});
			assert.doesNotThrow(() => client.receive(JSON.stringify(value) + '\n'));
			assert.strictEqual(rejected?.code, 'relay_protocol_error');
			assert.strictEqual(client.pending.size, 0);
		}
		let received;
		const client = Object.assign(Object.create(RelayClient.prototype), {
			buffer: '', messages: [], pending: new Map([[1, { resolve: value => { received = value; } }]])
		});
		client.receive(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }) + '\n');
		assert.strictEqual(JSON.stringify(received), '{"tools":[]}');
		assert.strictEqual(client.failure, undefined);
	});
}

async function testPipelineEligibility() {
	const { checkPipelineEligibility, evaluatePipelineEligibility, PIPELINE_REGISTRY_URL } = require(path.join(outDir, 'core', 'pipelineEligibility'));
	const publishedAt = '2026-09-25T18:42:14.022Z';
	const snapshot = {
		url: PIPELINE_REGISTRY_URL, checkedAt: '2026-10-08T05:23:00.000Z', httpDate: 'Thu, 08 Oct 2026 05:23:00 GMT',
		metadata: { name: 'com.unity.pipeline', versions: { '0.8.0-exp.1': { unity: '6000.0' } }, time: { '0.8.0-exp.1': publishedAt } }
	};
	await testAsync('Pipeline gate uses explicit pin, package minimum and both clocks before installation', async () => {
		const eligible = evaluatePipelineEligibility('6000.3.9f1', '0.8.0-exp.1', snapshot);
		assert.strictEqual(eligible.ok, true);
		assert.strictEqual(eligible.publishedAt, publishedAt);
		assert.strictEqual(eligible.minimumEditorVersion, '6000.0');
		assert.strictEqual(eligible.registryUrl, PIPELINE_REGISTRY_URL);
		for (const [declared, pin, change, code] of [
			['6000.3.9f1', 'latest', {}, 'pipeline_pin_invalid'],
			['6000.3.9f1', '^0.8.0-exp.1', {}, 'pipeline_pin_invalid'],
			[null, '0.8.0-exp.1', {}, 'pipeline_project_version_invalid'],
			['6000.3.9', '0.8.0-exp.1', {}, 'pipeline_project_version_invalid'],
			['6000.3.9junk', '0.8.0-exp.1', {}, 'pipeline_project_version_invalid'],
			['6000.3.9f1 extra', '0.8.0-exp.1', {}, 'pipeline_project_version_invalid'],
			['2019.4.40f1', '0.8.0-exp.1', {}, 'pipeline_editor_unsupported'],
			['6000.3.9f1', '0.9.0-exp.1', {}, 'pipeline_version_unavailable'],
			['6000.3.9f1', '0.8.0-exp.1', { httpDate: 'Sat, 26 Sep 2026 18:42:15 GMT' }, 'pipeline_version_too_recent'],
			['6000.3.9f1', '0.8.0-exp.1', { checkedAt: '2026-09-26T18:42:15.000Z' }, 'pipeline_version_too_recent'],
			['6000.3.9f1', '0.8.0-exp.1', { httpDate: null }, 'pipeline_metadata_invalid'],
			['6000.3.9f1', '0.8.0-exp.1', { checkedAt: 'invalid' }, 'pipeline_metadata_invalid'],
			['6000.3.9f1', '0.8.0-exp.1', { metadata: { ...snapshot.metadata, time: {} } }, 'pipeline_metadata_invalid'],
			['6000.3.9f1', '0.8.0-exp.1', { metadata: { ...snapshot.metadata, versions: { '0.8.0-exp.1': { unity: '6000.0', unityRelease: '1f1' } } } }, 'pipeline_metadata_invalid']
		]) {
			const result = evaluatePipelineEligibility(declared, pin, { ...snapshot, ...change });
			assert.strictEqual(result.ok, false);
			assert.strictEqual(result.error.code, code);
			if (code === 'pipeline_editor_unsupported') {
				assert.strictEqual(result.error.declaredEditorVersion, declared);
				assert.strictEqual(result.error.minimumEditorVersion, '6000.0');
			}
		}
	});
	await testAsync('Pipeline request refusal precedes registry access and leaves manifest/lock bytes unchanged', async () => {
		const https = require('https'), originalGet = https.get;
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-pipeline-gate-'));
		let calls = 0;
		https.get = () => { calls++; throw new Error('fixture offline'); };
		try {
			fs.mkdirSync(path.join(tmp, 'Packages'));
			fs.mkdirSync(path.join(tmp, 'ProjectSettings'));
			const manifest = path.join(tmp, 'Packages', 'manifest.json'), lock = path.join(tmp, 'Packages', 'packages-lock.json');
			fs.writeFileSync(manifest, '{"dependencies":{}}\n'); fs.writeFileSync(lock, '{"dependencies":{}}\n');
			const before = [fs.readFileSync(manifest), fs.readFileSync(lock)];
			assert.strictEqual((await checkPipelineEligibility(tmp, '0.8.0-exp.1')).error.code, 'pipeline_project_version_invalid');
			fs.writeFileSync(path.join(tmp, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.3.9f1\n');
			assert.strictEqual((await checkPipelineEligibility(tmp, 'latest')).error.code, 'pipeline_pin_invalid');
			assert.strictEqual(calls, 0);
			assert.strictEqual((await checkPipelineEligibility(tmp, '0.8.0-exp.1')).error.code, 'pipeline_registry_unavailable');
			assert.strictEqual(calls, 1);
			assert.deepStrictEqual(fs.readFileSync(manifest), before[0]); assert.deepStrictEqual(fs.readFileSync(lock), before[1]);
		} finally { https.get = originalGet; fs.rmSync(tmp, { recursive: true, force: true }); }
	});
	await testAsync('CLI read-only Pipeline version query checks the grouped JSON command from argv', async () => {
		const cp = require('child_process'), originalSpawn = cp.spawn;
		const { EventEmitter } = require('events');
		const { UnityCliAdapter } = require(path.join(outDir, 'core', 'unityCliAdapter'));
		let observedArgs;
		cp.spawn = (_binary, args) => {
			observedArgs = args;
			const child = new EventEmitter();
			child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
			child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
			process.nextTick(() => {
				child.stdout.emit('data', JSON.stringify({ success: true, command: 'pipeline list-versions', data: { versions: ['0.8.0-exp.1'] }, errors: [], warnings: [] }));
				child.emit('close', 0, null);
			});
			return child;
		};
		try {
			const adapter = new UnityCliAdapter(process.execPath);
			const result = await adapter.invoke('pipeline', ['list-versions'], { timeoutMs: 1000 });
			assert.strictEqual(result.ok, true);
			assert.strictEqual(observedArgs.at(-1), 'list-versions');
			assert.strictEqual((await adapter.invoke('pipeline', ['install'], { timeoutMs: 1000 })).error.code, 'policy_refused');
			assert.strictEqual((await adapter.invoke('pipeline', ['list-versions', '--force'], { timeoutMs: 1000 })).error.code, 'policy_refused');
		} finally { cp.spawn = originalSpawn; }
	});
}

async function main() {
	console.log('Unity Cursor Toolkit -- Runtime Tests\n');
	console.log(`Using compiled output: ${outDir}`);

	if (!fs.existsSync(outDir)) {
		console.error(`ERROR: ${outDir} does not exist. Run "npm run compile" first.`);
		process.exit(1);
	}

	testCliEvidencePrivacy();
	testCoreClrEvidencePrivacy();
	await testAssistantRelayProof();
	testTypes();
	testRuntimeCapabilities();
	await testRuntimeConsumers();
	await testUnityCliAdapter();
	await testPipelineEligibility();
	testCapabilityMatrix();
	testConnectionUnit();
	await testUnityEditorLauncher();
	testUnityLicenseScript();
	await testConnectionTcp();
	await testCommandSender();
	testConsoleBridge();
	testUnityProfilerSafetySource();
	await testConsoleModuleRetention();
	await testConsoleMcpTools();
	await testToolRouter();
	await testUnityMcpTools();
	await testStandaloneMcpServer();
	await testLaunchJsonGenerator();
	await testModuleLoader();
	testDebugAdapter();
	await testFileWatcher();
	testStatusBarController();
	testCsprojGenerator();
	await testFolderTemplates();
	await testMetaManager();
	await testProjectHandler();
	await testProjectMcpTools();
	await testConsolePanelLogic();
	await testMigrationScanner();
	testViewportWebviewSource();
	console.log(`\n${'='.repeat(60)}`);
	console.log(`  ${passed} passed, ${failed} failed, ${passed + failed} total`);

	if (failures.length > 0) {
		console.log('\nFailures:');
		for (const f of failures) {
			console.log(`  - ${f.name}`);
			console.log(`    ${f.err.message}`);
		}
	}

	console.log(`${'='.repeat(60)}`);
	process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
	console.error('Test runner crashed:', err);
	process.exit(1);
});
