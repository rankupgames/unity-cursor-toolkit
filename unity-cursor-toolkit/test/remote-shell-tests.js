/**
 * Focused tests for the Unity VDD remote shell MVP.
 * Run after compile: node test/remote-shell-tests.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { spawnSync } = childProcess;
const { mock } = require('node:test');

const outDir = path.join(__dirname, '..', 'out');
const repoRoot = path.resolve(__dirname, '..', '..');
const fakeWorkspaceRoot = path.join(path.parse(process.cwd()).root, 'repo');
const fakeExtensionRoot = path.join(path.parse(process.cwd()).root, 'ext');
let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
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

function createManifest(overrides = {}) {
	return {
		sshTarget: 'win-vdd',
		remoteWorkspacePath: 'C:\\remote_workspace\\game',
		unityEditorPath: 'C:\\Unity\\Editor\\Unity.exe',
		unityPlayerPath: 'C:\\remote_workspace\\game\\Build\\Game.exe',
		windowTitle: 'Unity VDD Shell',
		vddMonitor: 3,
		display: { width: 1600, height: 900, fps: 24, quality: 80 },
		ports: { stream: 50100, control: 50101 },
		...overrides
	};
}

function writeManifest(tmpDir, manifest = createManifest()) {
	const manifestPath = path.join(tmpDir, 'unity-shell.json');
	fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
	return manifestPath;
}

function decodePowerShellCommand(command) {
	assert.match(command, / -EncodedCommand [A-Za-z0-9+/=]+$/);
	return Buffer.from(command.split(' ').at(-1), 'base64').toString('utf16le');
}

async function main() {
	console.log('Unity Cursor Toolkit -- Remote Shell Tests\n');
	console.log(`Using compiled output: ${outDir}`);

	const { parseRemoteShellManifest, resolveManifestPath, createExampleManifest } = require(path.join(outDir, 'remote-shell', 'manifest'));
	const { createRemoteShellPlan, buildRemoteStartCommand, REMOTE_SHELL_SIDECAR_VERSION } = require(path.join(outDir, 'remote-shell', 'sidecarPlan'));
	const { buildRemoteShellInvocation, resolveRemoteShellManifestPath } = require(path.join(outDir, 'remote-shell', 'extensionCommands'));
	const {
		createHttpInputRouter,
		createIdeShellSurface,
		createRemoteComputeBackend,
		createRemoteSidecarRenderBackend,
		createUnityHostSession,
		withSessionLifecycle
	} = require(path.join(outDir, 'remote-shell', 'session'));

	console.log('\n-- remote-shell/manifest.ts --');
	await test('manifest parser applies defaults and validates required fields', () => {
		const parsed = parseRemoteShellManifest({
			sshTarget: 'win-vdd',
			remoteWorkspacePath: 'C:\\remote_workspace\\game',
			unityPlayerPath: 'C:\\remote_workspace\\game\\Game.exe'
		});
		assert.strictEqual(parsed.display.width, 1280);
		assert.strictEqual(parsed.display.height, 720);
		assert.strictEqual(parsed.display.fps, 30);
		assert.strictEqual(parsed.ports.stream, 48170);
		assert.strictEqual(parsed.ports.control, 48171);
		assert.strictEqual(parsed.vddMonitor, 2);
		assert.strictEqual(parsed.remoteRepoPath, '');
		assert.strictEqual(parsed.unityEditorPath, '');
		assert.ok(parsed.remoteSidecarPath.endsWith('tools\\unity-vdd-shell\\unity-vdd-sidecar.ps1'));
		assert.throws(() => parseRemoteShellManifest({ sshTarget: 'x' }), /remoteWorkspacePath/);
		assert.throws(() => parseRemoteShellManifest(createManifest({ ports: { stream: 5000, control: 5000 } })), /different/);
	});

	await test('resolveManifestPath supports workspace token and relative defaults', () => {
		assert.strictEqual(
			resolveManifestPath(fakeWorkspaceRoot, '${workspaceFolder}/remote_workspace/unity-shell.json'),
			path.join(fakeWorkspaceRoot, 'remote_workspace', 'unity-shell.json')
		);
		assert.strictEqual(
			resolveManifestPath(fakeWorkspaceRoot),
			path.join(fakeWorkspaceRoot, 'remote_workspace', 'unity-shell.json')
		);
		assert.strictEqual(createExampleManifest().sshTarget, 'unity-vdd-host');
		assert.ok(createExampleManifest().remoteRepoPath.endsWith('unity-cursor-toolkit'));
		assert.ok(createExampleManifest().unityEditorPath.endsWith('Unity.exe'));
	});

	console.log('\n-- remote-shell/sidecarPlan.ts --');
	await test('UnityHostSession composes shell surface, render backend, compute backend, and input router', () => {
		const session = createUnityHostSession({
			sessionId: 'session-test',
			local: { kind: 'localIde', label: 'Cursor shell' },
			remote: { kind: 'remoteMachine', label: 'win-vdd', workspacePath: 'C:\\remote_workspace\\game' },
			surface: createIdeShellSurface('Unity VDD Shell', { streamUrl: 'http://127.0.0.1:61000/viewport.mjpg' }),
			render: createRemoteSidecarRenderBackend({ width: 1280, height: 720, fps: 30, quality: 70, streamUrl: 'http://127.0.0.1:61000/viewport.mjpg' }),
			compute: createRemoteComputeBackend({ sshTarget: 'win-vdd', workspacePath: 'C:\\remote_workspace\\game', repoPath: 'C:\\remote_workspace\\repo' }),
			input: createHttpInputRouter('http://127.0.0.1:61001')
		}).snapshot();
		const running = withSessionLifecycle(session, 'running', '2026-06-18T00:00:00.000Z');

		assert.strictEqual(session.protocolVersion, 1);
		assert.strictEqual(session.surface.kind, 'ide');
		assert.strictEqual(session.render.kind, 'remoteSidecar');
		assert.strictEqual(session.compute.kind, 'remoteMachine');
		assert.strictEqual(session.compute.supportsOffload, true);
		assert.strictEqual(session.input.kind, 'remoteHttp');
		assert.strictEqual(running.lifecycle, 'running');
		assert.strictEqual(running.updatedAt, '2026-06-18T00:00:00.000Z');
	});

	await test('sidecar plan constructs SSH tunnels, remote PowerShell start, and shell launch', () => {
		const manifest = parseRemoteShellManifest(createManifest());
		const plan = createRemoteShellPlan(manifest, {
			manifestPath: '/repo/remote_workspace/unity-shell.json',
			extensionRoot: '/repo/unity-cursor-toolkit',
			localPortBase: 61000,
			shellAppPath: '/Applications/UnityVddShell.app'
		});

		assert.deepStrictEqual(plan.sshTunnel.args, [
			'-N', '-o', 'ExitOnForwardFailure=yes',
			'-L', '61000:127.0.0.1:50100',
			'-L', '61001:127.0.0.1:50101',
			'win-vdd'
		]);
		assert.strictEqual(plan.links.streamUrl, 'http://127.0.0.1:61000/viewport.mjpg');
		assert.strictEqual(plan.links.statusUrl, 'http://127.0.0.1:61001/status.json');
		assert.strictEqual(plan.shellLaunch.command, 'open');
		assert.ok(plan.remoteStart.args[1].includes('powershell.exe'));
		const script = decodePowerShellCommand(plan.remoteStart.args[1]);
		assert.ok(script.includes('-UnityPlayerPath'));
		assert.ok(script.includes('-WindowTitle'));
		assert.strictEqual(plan.session.surface.kind, 'ide');
		assert.strictEqual(plan.session.render.kind, 'remoteSidecar');
		assert.strictEqual(plan.session.compute.kind, 'remoteMachine');
		assert.strictEqual(plan.session.compute.sshTarget, 'win-vdd');
		assert.strictEqual(plan.session.compute.supportsOffload, true);
		assert.strictEqual(plan.session.input.kind, 'remoteHttp');
	});

	await test('remote start command includes Unity display and FFmpeg capture inputs', () => {
		const command = decodePowerShellCommand(buildRemoteStartCommand(parseRemoteShellManifest(createManifest())));
		assert.ok(command.includes('-Monitor 3'));
		assert.ok(command.includes('-Width 1600'));
		assert.ok(command.includes('-Height 900'));
		assert.ok(command.includes('-Fps 24'));
		assert.ok(command.includes('-Quality 80'));
		assert.ok(command.includes('-StreamPort 50100'));
		assert.ok(command.includes('-ControlPort 50101'));
	});

	await test('remote launch preserves path and title arguments through Windows cmd', () => {
		if (process.platform !== 'win32') { return; }
		const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'uct windows launch '));
		try {
			const sidecar = path.join(workspace, 'capture arguments.ps1');
			const player = path.join(workspace, 'test game.exe');
			const ffmpeg = path.join(workspace, 'ffmpeg tools', 'ffmpeg.exe');
			const title = "QA Director's game 100%";
			fs.writeFileSync(sidecar,
				'param($WorkspacePath,$UnityPlayerPath,$WindowTitle,$Monitor,$Width,$Height,$Fps,$Quality,$StreamPort,$ControlPort,$FfmpegPath)\n'
				+ '@{ workspace=$WorkspacePath; player=$UnityPlayerPath; title=$WindowTitle; ffmpeg=$FfmpegPath } | ConvertTo-Json -Compress');
			const command = buildRemoteStartCommand(parseRemoteShellManifest(createManifest({
				remoteWorkspacePath: workspace, remoteSidecarPath: sidecar, unityPlayerPath: player, windowTitle: title, ffmpegPath: ffmpeg
			})));
			const result = spawnSync('cmd.exe', ['/d', '/s', '/c', command], {
				encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 5_000
			});
			assert.strictEqual(result.status, 0, result.stderr);
			assert.deepStrictEqual(JSON.parse(result.stdout), { workspace, player, title, ffmpeg });
		} finally { fs.rmSync(workspace, { recursive: true, force: true }); }
	});

	console.log('\n-- remote-shell/sidecarCli.ts --');
	await test('CLI plan prints a deterministic launch plan without opening SSH', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-remote-shell-'));
		const manifestPath = writeManifest(tmpDir);
		try {
			const result = spawnSync(process.execPath, [
				path.join(outDir, 'remote-shell', 'sidecarCli.js'),
				'plan',
				'--manifest', manifestPath,
				'--workspace-root', tmpDir,
				'--extension-root', path.join(repoRoot, 'unity-cursor-toolkit'),
				'--local-port-base', '62000'
			], { encoding: 'utf8' });
			assert.strictEqual(result.status, 0, result.stderr);
			const plan = JSON.parse(result.stdout);
			assert.strictEqual(plan.links.streamUrl, 'http://127.0.0.1:62000/viewport.mjpg');
			assert.strictEqual(plan.links.controlUrl, 'http://127.0.0.1:62001');
			assert.strictEqual(plan.sshTunnel.command, 'ssh');
			assert.strictEqual(plan.session.surface.kind, 'ide');
			assert.strictEqual(plan.session.render.kind, 'remoteSidecar');
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});


	console.log('\n-- read-only remote-shell doctor --');
	const { runCli } = require(path.join(outDir, 'remote-shell', 'sidecarCli.js'));
	async function invokeDoctor(tmpDir, replies = [], extraArgs = [], action = 'doctor') {
		const calls = [];
		let stdout = '', stderr = '';
		const args = [action, '--manifest', path.join(tmpDir, 'unity-shell.json'), '--workspace-root', tmpDir];
		for (const [flag, value] of [['--extension-root', path.join(repoRoot, 'unity-cursor-toolkit')], ['--shell-app', process.execPath], ['--format', 'json']]) {
			if (!extraArgs.includes(flag)) { args.push(flag, value); }
		}
		let index = 0;
		const spawn = mock.method(childProcess, 'spawn', () => { throw new Error('Unexpected launch from doctor'); });
		const execFile = mock.method(childProcess, 'execFile', (command, argv, options, callback) => {
			const reply = replies[index++];
			assert(reply, 'Unexpected transport call');
			process.nextTick(callback, reply.error ? Object.assign(new Error('private transport details'), reply.error) : null,
				reply.stdout === undefined ? JSON.stringify(reply.data) : reply.stdout, reply.stderr || '');
		});
		const deadline = setTimeout(() => {
			console.error('Doctor timed out after 10 seconds');
			process.exit(1);
		}, 10_000);
		try {
			const code = await runCli([...args, ...extraArgs], {
				stdout: { write: text => { stdout += text; } },
				stderr: { write: text => { stderr += text; } }
			});
			// Check the commands outside runCli so its error handling cannot swallow an assertion.
			assert.strictEqual(spawn.mock.callCount(), 0, 'Doctor must not launch a process');
			for (const call of execFile.mock.calls) {
				assert.ifError(call.error);
				const [command, argv, options] = call.arguments;
				assert.strictEqual(command, 'ssh');
				assert.strictEqual(options.windowsHide, true);
				assert.strictEqual(options.timeout, 10_000);
				assert.strictEqual(options.maxBuffer, 65536);
				for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=5',
					'UpdateHostKeys=no', 'CheckHostIP=no', 'PermitLocalCommand=no', 'ClearAllForwardings=yes',
					'ForwardAgent=no', 'ForwardX11=no', 'Tunnel=no', 'ControlMaster=no', 'ControlPath=none',
					'ControlPersist=no', 'ForkAfterAuthentication=no']) {
					assert(argv.includes(option), 'Missing doctor SSH option ' + option);
				}
				const script = decodePowerShellCommand(argv.at(-1));
				calls.push(script.includes('--showEntitlements') ? 'license' : script.includes('-VersionOnly') ? 'sidecarversion' :
					script.includes('Test-Path') ? 'remotepaths' : 'ssh');
				assert.doesNotMatch(script, /Start-Process|New-Item|--syncEntitlements|--showRemoteEntitlements|license status|license activate|license return|auth logout/);
				if (script.includes('--showEntitlements')) {
					assert(script.includes("$start.Arguments = '--showEntitlements --disable-file-watcher'"));
					assert(script.includes('Get-AuthenticodeSignature'));
				}
			}
			return { code, stdout, stderr, calls };
		} finally {
			clearTimeout(deadline);
			execFile.mock.restore();
			spawn.mock.restore();
		}
	}
	const reachableReply = { data: { reachable: true, host: 'private-host', key: 'PRIVATE_KEY' } };
	const playerPathsReply = { data: { workspace: true, player: true, sidecar: true, ffmpeg: true } };
	const pathsReply = { data: { ...playerPathsReply.data, editor: true } };
	const versionReply = { data: { sidecarVersion: REMOTE_SHELL_SIDECAR_VERSION, user: 'private-user' } };
	const unknownLicenseReply = { data: { licenseState: 'unknown' } };
	function assertDoctorReport(response, licenseState = 'unknown', success = false) {
		assert.strictEqual(response.code, success ? 0 : 1);
		assert.strictEqual(response.stderr, '');
		const report = JSON.parse(response.stdout);
		assert.deepStrictEqual(report.checks.map(check => check.id), ['manifest', 'localpaths', 'ssh', 'remotepaths', 'sidecarversion', 'license']);
		assert.strictEqual(report.success, success);
		for (const check of report.checks) {
			assert(['pass', 'fail'].includes(check.state));
			assert.match(check.code, /^[a-z_]+$/);
			assert.strictEqual(typeof check.message, 'string');
			assert.ok(check.remediation.length > 0);
		}
		assert.strictEqual(report.licenseState, licenseState);
		assert.strictEqual(report.checks[5].code, { active: 'ok', inactive: 'license_inactive', unknown: 'license_probe_unavailable' }[licenseState]);
		assert.strictEqual(report.checks[5].state, licenseState === 'active' ? 'pass' : 'fail');
		return report;
	}
	await test('doctor reports only verified license states and requires an active license to pass', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir, createManifest({ unityEditorPath: 'C:\\private-user\\Editor\\Unity.exe' }));
			const remotePaths = { data: { ...pathsReply.data, editor: true } };
			for (const [reply, state] of [
				[{ data: { licenseState: 'active', description: 'PRIVATE_KEY' } }, 'active'],
				[{ data: { licenseState: 'inactive' } }, 'inactive'],
				[{ data: { licenseState: 'unknown' } }, 'unknown'],
				[{ data: { licenseState: 'active PRIVATE_KEY' } }, 'unknown'],
				[{ stdout: 'PRIVATE_KEY' }, 'unknown']
			]) {
				const response = await invokeDoctor(tmpDir, [reachableReply, remotePaths, versionReply, reply]);
				assertDoctorReport(response, state, state === 'active');
				assert.deepStrictEqual(response.calls, ['ssh', 'remotepaths', 'sidecarversion', 'license']);
				assert(!response.stdout.includes('PRIVATE_KEY'));
				assert(!response.stdout.includes('private-user'));
			}
			const missingEditor = await invokeDoctor(tmpDir, [reachableReply, { data: { ...pathsReply.data, editor: false } }]);
			assertDoctorReport(missingEditor);
			assert.deepStrictEqual(missingEditor.calls, ['ssh', 'remotepaths']);
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor can pass for a prebuilt Player without verifying an Editor seat', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir, createManifest({ unityEditorPath: undefined }));
			const response = await invokeDoctor(tmpDir, [reachableReply, playerPathsReply, versionReply]);
			assert.strictEqual(response.code, 0);
			assert.strictEqual(response.stderr, '');
			const report = JSON.parse(response.stdout);
			assert.strictEqual(report.success, true);
			assert.strictEqual(report.licenseState, 'unknown');
			assert.strictEqual(report.checks.find(check => check.id === 'license').state, 'pass');
			assert.deepStrictEqual(response.calls, ['ssh', 'remotepaths', 'sidecarversion']);
			const unreachable = await invokeDoctor(tmpDir, [{ error: { code: 255 }, stderr: 'Connection refused private-host' }]);
			assert.strictEqual(unreachable.code, 1);
			assert.strictEqual(JSON.parse(unreachable.stdout).checks.find(check => check.id === 'ssh').code, 'ssh_refused');
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor reports five passed checks while refusing an unproved license, without leaking private transport fields', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			const extensionRoot = path.join(tmpDir, 'installed-extension');
			fs.mkdirSync(extensionRoot);
			writeManifest(tmpDir, createManifest({ sshTarget: 'private-user@private-host', windowTitle: 'PRIVATE_KEY', remoteSidecarPath: 'C:\\tools\\sidecar.PS1' }));
			const response = await invokeDoctor(tmpDir, [reachableReply, pathsReply, versionReply, unknownLicenseReply], ['--extension-root', extensionRoot]);
			const report = assertDoctorReport(response);
			assert.deepStrictEqual(report.checks.slice(0, 5).map(check => check.state), ['pass', 'pass', 'pass', 'pass', 'pass']);
			assert.strictEqual(report.sidecarVersion, REMOTE_SHELL_SIDECAR_VERSION);
			assert.deepStrictEqual(response.calls, ['ssh', 'remotepaths', 'sidecarversion', 'license']);
			for (const privateValue of ['private-host', 'private-user', 'PRIVATE_KEY', tmpDir]) { assert(!response.stdout.includes(privateValue)); }
			assert(!fs.existsSync(path.join(tmpDir, '.unity-vdd-shell')), 'doctor must not persist launch state');
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor reports only verified active and inactive Editor license states', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			for (const [reply, state, code, exit] of [
				[{ data: { licenseState: 'active', credentials: 'PRIVATE_KEY' } }, 'active', 'ok', 0],
				[{ data: { licenseState: 'inactive', user: 'private-user' } }, 'inactive', 'license_inactive', 1],
				[{ data: { licenseState: 'private-user@private-host' } }, 'unknown', 'license_probe_unavailable', 1],
				[{ error: { code: 1 }, data: { licenseState: 'active' } }, 'unknown', 'license_probe_unavailable', 1],
				[{ error: { killed: true }, data: { licenseState: 'active' }, stderr: 'private-user' }, 'unknown', 'ssh_timed_out', 1],
				[{ error: { code: 255 }, stderr: 'Permission denied PRIVATE_KEY' }, 'unknown', 'ssh_auth_failed', 1]
			]) {
				const response = await invokeDoctor(tmpDir, [reachableReply, pathsReply, versionReply, reply]);
				assert.strictEqual(response.code, exit);
				assert.strictEqual(response.stderr, '');
				const report = JSON.parse(response.stdout);
				assert.strictEqual(report.success, exit === 0);
				assert.strictEqual(report.licenseState, state);
				const check = report.checks.find(check => check.id === 'license');
				assert.strictEqual(check.code, code);
				assert.strictEqual(check.state, exit === 0 ? 'pass' : 'fail');
				assert.doesNotMatch(response.stdout, /private-user|private-host|PRIVATE_KEY/);
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor human output retains stable identifiers and explicit unknown license remediation', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			const response = await invokeDoctor(tmpDir, [reachableReply, pathsReply, versionReply, unknownLicenseReply], ['--format', 'human', '--shell-app', '  ' + process.execPath + '  ']);
			assert.strictEqual(response.code, 1);
			assert.strictEqual(response.stderr, '');
			for (const id of ['manifest', 'localpaths', 'ssh', 'remotepaths', 'sidecarversion']) { assert(response.stdout.includes(id + ': PASS [ok]')); }
			assert(response.stdout.includes('license: FAIL [license_probe_unavailable]'));
			assert(response.stdout.includes('licenseState: unknown'));
			assert(response.stdout.includes('outside doctor'));
			assert(!response.stdout.includes('win-vdd'));
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor rejects missing, malformed, and unsafe manifests before any transport', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			const invalid = [
				undefined, '{malformed PRIVATE_KEY',
				{}, createManifest({ sshTarget: '-oProxyCommand=PRIVATE_KEY' }), createManifest({ sshTarget: '-Ffixture@host' }),
				createManifest({ remoteWorkspacePath: 'relative-path' }),
				createManifest({ unityPlayerPath: 'C:\\private\nuser.exe' }),
				createManifest({ display: 'bad' }), createManifest({ ports: { stream: 70000, control: 70001 } }),
				createManifest({ ports: { stream: '5000junk', control: 5001 } }),
				createManifest({ vddMonitor: 1.5 }), createManifest({ remoteSidecarPath: false }),
				createManifest({ remoteSidecarPath: '' }), createManifest({ remoteWorkspacePath: '\\root-relative' }),
				createManifest({ remoteSidecarPath: 'C:\\Program Files\\Unity\\Editor\\Unity.exe' }),
				createManifest({ ffmpegPath: '*' }), createManifest({ ffmpegPath: 'relative/ffmpeg.exe' }),
				createManifest({ ffmpegPath: 'C:ffmpeg.exe' }), createManifest({ ffmpegPath: '\\ffmpeg.exe' })
			];
			for (const input of invalid) {
				const manifestPath = path.join(tmpDir, 'unity-shell.json');
				if (input === undefined) { fs.rmSync(manifestPath, { force: true }); }
				else { fs.writeFileSync(manifestPath, typeof input === 'string' ? input : JSON.stringify(input)); }
				const response = await invokeDoctor(tmpDir);
				assert.strictEqual(assertDoctorReport(response).checks[0].code, 'invalid_manifest');
				assert.deepStrictEqual(response.calls, []);
				assert(!response.stdout.includes('PRIVATE_KEY'));
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor refuses unresolved local dependencies and invalid output formats without SSH', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			for (const args of [['--shell-app', path.join(tmpDir, 'absent-secret.exe')], ['--extension-root', path.join(tmpDir, 'absent')]]) {
				const response = await invokeDoctor(tmpDir, [], args);
				assert.strictEqual(assertDoctorReport(response).checks[1].code, 'local_paths_unavailable');
				assert.deepStrictEqual(response.calls, []);
			}
			const invalid = await invokeDoctor(tmpDir, [], ['--format', 'unknown']);
			assert.strictEqual(invalid.code, 1);
			assert(invalid.stdout.includes('invalid_format'));
			assert.deepStrictEqual(invalid.calls, []);
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor classifies SSH failures without exposing raw host, user, or credential details', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			for (const [reply, code] of [
				[{ error: { code: 'ENOENT' } }, 'ssh_unavailable'],
				[{ error: { killed: true }, stderr: 'private-host' }, 'ssh_timed_out'],
				[{ error: { code: 255 }, stderr: 'private-user@private-host: Permission denied PRIVATE_KEY' }, 'ssh_auth_failed'],
				[{ error: { code: 255 }, stderr: 'Host key verification failed private-host' }, 'ssh_host_key_failed'],
				[{ error: { code: 255 }, stderr: 'Could not resolve hostname private-host' }, 'ssh_name_unresolved'],
				[{ error: { code: 255 }, stderr: 'Connection refused private-host' }, 'ssh_refused'],
				[{ data: { reachable: 'true' }, stderr: 'PRIVATE_KEY' }, 'ssh_failed']
			]) {
				const response = await invokeDoctor(tmpDir, [reply]);
				const report = assertDoctorReport(response);
				assert.strictEqual(report.checks[2].code, code);
				assert.deepStrictEqual(response.calls, ['ssh']);
				for (const value of ['private-user', 'private-host', 'PRIVATE_KEY']) { assert(!response.stdout.includes(value)); }
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor fails remote missing, malformed, truthy, and failed path probes before version execution', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			for (const reply of [
				{ data: { ...pathsReply.data, player: false } },
				{ data: { ...pathsReply.data, player: 'true' } },
				{ data: { workspace: true } }, { stdout: 'PRIVATE_KEY not json' },
				{ error: { code: 1 }, data: pathsReply.data }
			]) {
				const response = await invokeDoctor(tmpDir, [reachableReply, reply]);
				assert.strictEqual(assertDoctorReport(response).checks[3].code, 'remote_paths_unavailable');
				assert.deepStrictEqual(response.calls, ['ssh', 'remotepaths']);
				assert(!response.stdout.includes('PRIVATE_KEY'));
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor rejects sidecar mismatches and malformed version output instead of publishing remote text', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			for (const [reply, expectedCode, expectedVersion] of [
				[{ data: { sidecarVersion: '1.0.0' } }, 'sidecar_version_mismatch', '1.0.0'],
				[{ data: { sidecarVersion: 'private-user@private-host PRIVATE_KEY' } }, 'sidecar_version_unavailable', null],
				[{ data: { sidecarVersion: 1 } }, 'sidecar_version_unavailable', null],
				[{ stdout: 'PRIVATE_KEY' }, 'sidecar_version_unavailable', null],
				[{ error: { code: 1 }, data: versionReply.data }, 'sidecar_version_unavailable', null]
			]) {
				const response = await invokeDoctor(tmpDir, [reachableReply, pathsReply, reply, unknownLicenseReply]);
				const report = assertDoctorReport(response);
				assert.strictEqual(report.checks[4].code, expectedCode);
				assert.strictEqual(report.sidecarVersion, expectedVersion);
				assert(!response.stdout.includes('PRIVATE_KEY'));
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('doctor reports SSH failures from later probes with the affected check and redacted remediation', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			writeManifest(tmpDir);
			for (const [preceding, index, calls] of [
				[[reachableReply], 3, ['ssh', 'remotepaths']],
				[[reachableReply, pathsReply], 4, ['ssh', 'remotepaths', 'sidecarversion']]
			]) {
				for (const [reply, expected] of [
					[{ error: { code: 255 }, stderr: 'Connection timed out during banner exchange\r\nConnection to private-host port 22 timed out\r\n' }, 'ssh_timed_out'],
					[{ error: { code: 255 }, stderr: 'private-user@private-host: Permission denied PRIVATE_KEY' }, 'ssh_auth_failed'],
					[{ error: { code: 'ENOENT' } }, 'ssh_unavailable'],
					[{ error: { killed: true } }, 'ssh_timed_out']
				]) {
					const response = await invokeDoctor(tmpDir, [...preceding, reply]);
					const check = assertDoctorReport(response).checks[index];
					assert.strictEqual(check.code, expected);
					assert.strictEqual(check.state, 'fail');
					assert.match(check.remediation, /SSH/);
					assert.deepStrictEqual(response.calls, calls);
					assert.doesNotMatch(response.stdout, /private-user|private-host|PRIVATE_KEY/);
				}
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('launch manifest failures point to the doctor manifest check before any process launch', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-doctor-'));
		try {
			const response = await invokeDoctor(tmpDir, [], [], 'launch');
			assert.strictEqual(response.code, 1);
			assert(response.stderr.includes('[doctor:manifest]'));
			assert.deepStrictEqual(response.calls, []);
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('launch rejects failed doctor checks before starting the tunnel or shell', async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-doctor-'));
		try {
			writeManifest(tmpDir, createManifest({ sshTarget: 'private-user@private-host' }));
			for (const [check, replies, args = []] of [
				['localpaths', [], ['--shell-app', path.join(tmpDir, 'private-app')]],
				['ssh', [{ error: { code: 255 }, stderr: 'private-host: Permission denied PRIVATE_KEY' }]],
				['remotepaths', [reachableReply, { data: { ...pathsReply.data, player: false } }]],
				['sidecarversion', [reachableReply, pathsReply, { data: { sidecarVersion: '2.0.0' } }, unknownLicenseReply]],
				['license', [reachableReply, pathsReply, versionReply, { data: { licenseState: 'inactive' } }]],
				['license', [reachableReply, pathsReply, versionReply, unknownLicenseReply]]
			]) {
				const response = await invokeDoctor(tmpDir, replies, args, 'launch');
				assert.strictEqual(response.code, 1);
				assert.strictEqual(response.stdout, '');
				assert(response.stderr.startsWith('[doctor:' + check + '] '));
				assert.doesNotMatch(response.stderr, /private-user|private-host|PRIVATE_KEY|private-app/);
				assert(!fs.existsSync(path.join(tmpDir, '.unity-vdd-shell')));
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('launch waits for matching sidecar readiness and rolls back only its children on failure', () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-doctor-'));
		try {
			const manifestPath = writeManifest(tmpDir, createManifest({ sshTarget: 'private-user@private-host' }));
			const stateDir = path.join(tmpDir, '.unity-vdd-shell');
			const statePath = path.join(stateDir, 'session.json');
			for (const [failedPhase, check] of [[0, 'ssh'], [1, 'remotepaths'], [2, 'localpaths'], [3, 'localpaths'],
				[4, 'ssh'], [5, 'remotepaths'], [7, 'remotepaths'], [8, 'remotepaths'], [9, 'remotepaths'], [10, 'remotepaths'], [6, undefined]]) {
				if (failedPhase === 3) {
					fs.mkdirSync(stateDir);
					fs.writeFileSync(statePath, '{"existing":true}');
				}
				const script = `
					const cp = require('child_process'), { EventEmitter } = require('events'), { PassThrough } = require('stream');
					const http = require('http'), requestTimeout = AbortSignal.timeout.bind(AbortSignal);
					AbortSignal.timeout = () => requestTimeout(300);
					http.request = (_url, options, callback) => {
						const request = new EventEmitter();
						request.end = () => process.nextTick(() => {
							const response = new PassThrough();
							response.statusCode = ${failedPhase} === 10 ? 503 : 200;
							callback(response);
							response.end(JSON.stringify({ success: true, unityRunning: true, ffmpegRunning: ${failedPhase} !== 9,
								unityPid: ${failedPhase} === 8 ? 999 : 200, ffmpegPid: 201 }));
						});
						return request;
					};
					if (${failedPhase} === 3) require('fs').promises.rename = async () => { throw new Error('private-user@private-host PRIVATE_KEY'); };
					const replies = ${JSON.stringify([reachableReply.data, pathsReply.data, versionReply.data, { licenseState: 'active' }])};
					cp.execFile = (command, args, options, callback) => callback(null, JSON.stringify(replies.shift()), '');
					const started = [], children = [], killed = [];
					cp.spawn = () => {
						const phase = started.length, child = new EventEmitter();
						started.push(phase);
						children.push(child);
						child.pid = phase + 10;
						if (phase === 1) child.stdout = new PassThrough();
						child.unref = () => {};
						child.kill = () => { killed.push(phase); return true; };
						process.nextTick(() => {
							if (phase === 2 && (${failedPhase} === 4 || ${failedPhase} === 5)) {
								children[1].exitCode = ${failedPhase} === 4 ? 255 : 1;
								children[1].emit('exit', children[1].exitCode, null);
							}
							if (phase === ${failedPhase}) child.emit('error', new Error('private-user@private-host PRIVATE_KEY'));
							else {
								child.emit('spawn');
								if (phase === 1 && ${failedPhase} !== 7) {
									child.stdout.write('UCT_REMOTE_');
									child.stdout.write('READY 200 201\\r\\n');
								}
							}
						});
						return child;
					};
					const { runCli } = require(${JSON.stringify(path.join(outDir, 'remote-shell', 'sidecarCli.js'))});
					let stdout = '', stderr = '';
					runCli(process.argv.slice(1), { stdout: { write: text => stdout += text }, stderr: { write: text => stderr += text } })
						.then(code => process.stdout.write(JSON.stringify({ code, stdout, stderr, started, killed })));`;
				const result = spawnSync(process.execPath, ['-e', script, 'launch', '--manifest', manifestPath, '--workspace-root', tmpDir,
					'--shell-app', process.execPath], { encoding: 'utf8', timeout: 5000 });
				assert.strictEqual(result.status, 0, result.stderr);
				const observed = JSON.parse(result.stdout);
				if (check == null) {
					assert.strictEqual(observed.code, 0);
					assert.deepStrictEqual(observed.started, [0, 1, 2]);
					assert.deepStrictEqual(observed.killed, []);
					assert.deepStrictEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')).pids, { sshTunnel: 10, remoteStart: 11, shell: 12 });
					continue;
				}
				assert.strictEqual(observed.code, 1);
				assert(observed.stderr.includes('[doctor:' + check + ']'));
				assert.strictEqual(observed.stdout, '');
				assert.doesNotMatch(observed.stderr + result.stderr, /private-user|private-host|PRIVATE_KEY/);
				assert.deepStrictEqual(observed.started, [0, 1, 2].slice(0, failedPhase >= 7 ? 2 : failedPhase + 1));
				assert.deepStrictEqual(observed.killed, failedPhase >= 7 ? [1, 0] : failedPhase >= 4 ? [2, 0] : [0, 1, 2].slice(0, failedPhase).reverse());
				if (failedPhase >= 3) {
					assert.strictEqual(fs.readFileSync(statePath, 'utf8'), '{"existing":true}');
					assert.deepStrictEqual(fs.readdirSync(stateDir), ['session.json']);
				} else {
					assert(!fs.existsSync(statePath));
				}
			}
		} finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
	});
	await test('sidecar VersionOnly exits before path creation, native UI APIs, and process startup', () => {
		if (process.platform !== 'win32') {
			process.stdout.write('    Windows PowerShell execution unavailable on this platform\n');
			return;
		}
		const sidecar = path.join(repoRoot, 'unity-cursor-toolkit', 'remote-shell', 'windows', 'unity-vdd-sidecar.ps1');
		const script = "function Start-Process { throw 'Unexpected process startup' }; function Add-Type { throw 'Unexpected UI startup' }; "
			+ "function New-Item { throw 'Unexpected path creation' }; & '" + sidecar.replace(/'/g, "''") + "' -VersionOnly";
		const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
			{ encoding: 'utf8', timeout: 5_000, windowsHide: true });
		assert.strictEqual(result.status, 0, result.stderr);
		assert.deepStrictEqual(JSON.parse(result.stdout), { sidecarVersion: REMOTE_SHELL_SIDECAR_VERSION });
	});
	await test('Windows sidecar signals readiness after listener startup and cleans up on failure', () => {
		if (process.platform !== 'win32') { return; }
		const quote = value => "'" + value.replace(/'/g, "''") + "'";
		const sidecar = path.join(repoRoot, 'unity-cursor-toolkit', 'remote-shell', 'windows', 'unity-vdd-sidecar.ps1');
		for (const [failure, expected] of [['capture', ['player-close']], ['listener', ['capture-kill', 'player-close']],
			['capture-exited', ['listener-close', 'player-close']], ['ready', ['listener-close', 'capture-kill', 'player-close']]]) {
			const script = [
				'$global:ownedCleanup = @()',
				"$env:UCT_REMOTE_READY_PIPE = '1'",
				'$failure = ' + quote(failure),
				'function Add-Type {}',
				'function Start-Sleep {}',
				'function New-Object {',
				'    if ($failure -eq "listener") { throw "fixture-listener" }',
				'    $listener = [pscustomobject]@{Prefixes=[System.Collections.Generic.List[string]]::new()}',
				'    $listener | Add-Member -MemberType ScriptMethod -Name Start -Value {}',
				'    $listener | Add-Member -MemberType ScriptMethod -Name GetContext -Value { throw "fixture-ready" }',
				'    $listener | Add-Member -MemberType ScriptMethod -Name Close -Value { $global:ownedCleanup += "listener-close" }',
				'    $listener',
				'}',
				'function Start-Process {',
				'    param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru)',
				'    $child = [pscustomobject]@{HasExited=$false; Id=200}',
				'    if ($FilePath -eq "fixture-ffmpeg") {',
				'        if ($failure -eq "capture") { throw "fixture-capture" }',
				'        $child.Id = 201',
				'        $child.HasExited = $failure -eq "capture-exited"',
				'        Add-Member -InputObject $child -MemberType ScriptMethod -Name Kill -Value { $global:ownedCleanup += "capture-kill" }',
				'    } else {',
				'        Add-Member -InputObject $child -MemberType ScriptMethod -Name CloseMainWindow -Value {',
				'            $global:ownedCleanup += "player-close"; $this.HasExited = $true',
				'        }',
				'    }',
				'    $child',
				'}',
				'try { & ' + quote(sidecar) + ' -WorkspacePath ' + quote(repoRoot) + ' -UnityPlayerPath ' + quote(process.execPath) + ' -FfmpegPath fixture-ffmpeg }',
				'catch {',
				'    $expected = if ($failure -eq "capture-exited") { "Unity Player or FFmpeg exited during startup." } else { "fixture-$failure" }',
				'    if (-not $_.Exception.Message.Contains($expected)) { throw }',
				'}',
				'ConvertTo-Json -InputObject @($global:ownedCleanup) -Compress'
			].join('\n');
			const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
				{ encoding: 'utf8', timeout: 5_000, windowsHide: true });
			assert.strictEqual(result.status, 0, result.stderr);
			const lines = result.stdout.trim().split(/\r?\n/);
			assert.deepStrictEqual(JSON.parse(lines.pop()), expected);
			assert.deepStrictEqual(lines, failure === 'ready' ? ['UCT_REMOTE_READY 200 201'] : []);
		}
	});

	await test('Windows sidecar sends the complete window title as one FFmpeg argument', () => {
		if (process.platform !== 'win32') { return; }
		const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'uct ffmpeg arguments '));
		try {
			const sidecar = path.join(repoRoot, 'unity-cursor-toolkit', 'remote-shell', 'windows', 'unity-vdd-sidecar.ps1');
			const argv = path.join(workspace, 'read arguments.cjs'), output = path.join(workspace, 'argv.json');
			const title = 'Play Test "Main"\\';
			fs.writeFileSync(argv, 'console.log(JSON.stringify(process.argv.slice(2)));');
			const script = [
				"$ProgressPreference = 'SilentlyContinue'",
				'function Add-Type {}',
				'function Start-Sleep {}',
				'function Start-Process {',
				'    param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru)',
				'    if ($FilePath -eq "fixture-ffmpeg") {',
				"        $command = @(('\"' + $env:UCT_ARGV_SCRIPT + '\"')) + $ArgumentList",
				'        Microsoft.PowerShell.Management\\Start-Process -FilePath $env:UCT_ARGV_NODE -ArgumentList $command -NoNewWindow -Wait -RedirectStandardOutput $env:UCT_ARGV_OUTPUT',
				'        throw "capture-verified"',
				'    }',
				'    [pscustomobject]@{HasExited=$false} | Add-Member -MemberType ScriptMethod -Name CloseMainWindow -Value { $this.HasExited=$true } -PassThru',
				'}',
				'try { & $env:UCT_ARGV_SIDECAR -WorkspacePath $env:UCT_ARGV_WORKSPACE -UnityPlayerPath $env:UCT_ARGV_NODE -FfmpegPath fixture-ffmpeg -WindowTitle $env:UCT_ARGV_TITLE }',
				'catch { if ($_.Exception.Message -ne "capture-verified") { throw } }',
				'exit 0'
			].join('\n');
			const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
				encoding: 'utf8', timeout: 5_000, windowsHide: true,
				env: { ...process.env, UCT_ARGV_SCRIPT: argv, UCT_ARGV_OUTPUT: output, UCT_ARGV_NODE: process.execPath,
					UCT_ARGV_WORKSPACE: workspace, UCT_ARGV_SIDECAR: sidecar, UCT_ARGV_TITLE: title }
			});
			assert.strictEqual(result.status, 0, result.stderr);
			const args = JSON.parse(fs.readFileSync(output, 'utf8'));
			assert.deepStrictEqual(args.slice(args.indexOf('-i') + 1, args.indexOf('-q:v')), ['title=' + title]);
		} finally { fs.rmSync(workspace, { recursive: true, force: true }); }
	});

	console.log('\n-- remote-shell/extensionCommands.ts --');
	await test('extension invocation resolves workspace manifest and sidecar command', () => {
		const invocation = buildRemoteShellInvocation('launch', fakeExtensionRoot, fakeWorkspaceRoot, {
			manifestPath: '${workspaceFolder}/remote_workspace/unity-shell.json',
			shellAppPath: '${workspaceFolder}/unity-cursor-toolkit/native-shell/UnityVddShell/.build/release/UnityVddShell',
			localPortBase: 63000
		});
		assert.strictEqual(invocation.command, process.execPath);
		assert.ok(invocation.args.includes(path.join(fakeExtensionRoot, 'out', 'remote-shell', 'sidecarCli.js')));
		assert.ok(invocation.args.includes(path.join(fakeWorkspaceRoot, 'remote_workspace', 'unity-shell.json')));
		assert.ok(invocation.args.includes('--shell-app'));
		assert.ok(invocation.args.includes('63000'));
		assert.strictEqual(resolveRemoteShellManifestPath({}, fakeWorkspaceRoot), path.join(fakeWorkspaceRoot, 'remote_workspace', 'unity-shell.json'));
	});

	console.log('\n-- remote-shell assets --');
	await test('remote Windows proof wrapper is wired as a package script and uses the remote manifest', () => {
		const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'unity-cursor-toolkit', 'package.json'), 'utf8'));
		const windowsRunnerSource = fs.readFileSync(path.join(repoRoot, 'unity-cursor-toolkit', 'scripts', 'run-windows-unity-without-editor-proof.js'), 'utf8');
		const wrapperSource = fs.readFileSync(path.join(repoRoot, 'unity-cursor-toolkit', 'scripts', 'run-remote-windows-unity-without-editor-proof.js'), 'utf8');
		const exampleManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'remote_workspace', 'unity-shell.example.json'), 'utf8'));
		assert.strictEqual(packageJson.scripts['proof:windows-unity-without-editor:preflight'], 'node scripts/run-windows-unity-without-editor-proof.js --preflight-only');
		assert.strictEqual(packageJson.scripts['proof:windows-unity-without-editor:remote'], 'node scripts/run-remote-windows-unity-without-editor-proof.js');
		assert.ok(windowsRunnerSource.includes('windows-proof-preflight.json'), 'Windows runner should write a preflight artifact');
		assert.ok(windowsRunnerSource.includes("checkCommand('cursor'"), 'preflight should check Cursor CLI availability');
		assert.ok(windowsRunnerSource.includes("checkCommand('dotnet'"), 'preflight should check dotnet availability');
		assert.ok(windowsRunnerSource.includes("checkCommand('npx'"), 'preflight should check packaged vsce availability');
		assert.ok(windowsRunnerSource.includes("checkPortAvailable('player-port'"), 'preflight should check player proof port availability');
		assert.ok(windowsRunnerSource.includes("recordArtifact('preflight'"), 'Windows proof summary should reference the preflight artifact');
		assert.ok(wrapperSource.includes('proof:windows-unity-without-editor'), 'wrapper should run the Windows proof runner remotely');
		assert.ok(wrapperSource.includes("'--preflight-only'"), 'remote wrapper should forward preflight-only mode');
		assert.ok(wrapperSource.includes('fetch-artifacts'), 'wrapper should fetch generated proof artifacts');
		assert.ok(wrapperSource.includes('remoteRepoPath'), 'wrapper should read the remote repo path from the manifest');
		assert.ok(exampleManifest.remoteRepoPath.endsWith('unity-cursor-toolkit'));
		assert.ok(exampleManifest.unityEditorPath.endsWith('Unity.exe'));
	});

	await test('Windows proof import command rejects dry-runs and plans executed summaries', () => {
		const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'unity-cursor-toolkit', 'package.json'), 'utf8'));
		assert.strictEqual(packageJson.scripts['proof:windows-unity-without-editor:import'], 'node scripts/import-windows-unity-without-editor-proof.js');

		const scriptPath = path.join(repoRoot, 'unity-cursor-toolkit', 'scripts', 'import-windows-unity-without-editor-proof.js');
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-windows-proof-import-'));
		const bundleDir = path.join(tmpDir, '2026-06-10-windows');
		fs.mkdirSync(bundleDir, { recursive: true });
		const summaryPath = path.join(bundleDir, 'windows-proof-summary.json');
		fs.writeFileSync(summaryPath, JSON.stringify({
			schemaVersion: 1,
			mode: 'execute',
			platform: 'win32',
			windowsHost: true,
			status: 'pass'
		}, null, 2));
		fs.writeFileSync(path.join(bundleDir, 'e1-dll-mount-probe-windows.json'), '{}');

		const planned = spawnSync(process.execPath, [
			scriptPath,
			'--dry-run',
			'--from', bundleDir,
			'--dest-name', 'import-test-windows'
		], { encoding: 'utf8' });
		assert.strictEqual(planned.status, 0, planned.stderr);
		const plan = JSON.parse(planned.stdout);
		assert.strictEqual(plan.summaryPlatform, 'win32');
		assert.strictEqual(plan.summaryMode, 'execute');
		assert.ok(plan.copiedFiles.includes('windows-proof-summary.json'));

		fs.writeFileSync(summaryPath, JSON.stringify({
			schemaVersion: 1,
			mode: 'dry-run',
			platform: 'darwin',
			windowsHost: false,
			status: 'planned'
		}, null, 2));
		const rejected = spawnSync(process.execPath, [
			scriptPath,
			'--dry-run',
			'--from', bundleDir
		], { encoding: 'utf8' });
		assert.notStrictEqual(rejected.status, 0);
		assert.ok(rejected.stderr.includes('not an executed proof'));
	});

	await test('Windows sidecar script exposes Unity player launch, gdigrab capture, status, input, and stop routes', () => {
		const script = fs.readFileSync(path.join(repoRoot, 'unity-cursor-toolkit', 'remote-shell', 'windows', 'unity-vdd-sidecar.ps1'), 'utf8');
		assert.ok(script.includes('-monitor'));
		assert.ok(script.includes('gdigrab'));
		assert.ok(script.includes('viewport.mjpg'));
		assert.ok(script.includes('/status.json'));
		assert.ok(script.includes('/input'));
		assert.ok(script.includes('/stop'));
	});

	console.log(`\n${'='.repeat(60)}`);
	console.log(`  ${passed} passed, ${failed} failed, ${passed + failed} total`);
	if (failures.length > 0) {
		console.log('\nFailures:');
		for (const failure of failures) {
			console.log(`  - ${failure.name}`);
			console.log(`    ${failure.err.message}`);
		}
	}
	console.log(`${'='.repeat(60)}`);
	process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
