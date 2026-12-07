'use strict';
// Issue #44: CoreCLR Development Player targeting. Synthetic build outputs and an
// injected process list; no Unity player, debugger or process query runs.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
	CoreClrPlayerTargetError, readCoreClrPlayerBuild, discoverCoreClrPlayerTargets,
	selectCoreClrPlayerTarget, resolveCoreClrPlayerTarget, verifyCoreClrPlayerTarget
} = require(path.join(__dirname, '..', 'out', 'debug', 'coreclrPlayerTarget'));

let passed = 0, failed = 0;
async function test(name, run) {
	try { await run(); passed++; console.log('PASS ' + name); }
	catch (error) { failed++; console.error('FAIL ' + name + ': ' + (error && error.stack || error)); }
}

const AMD64 = 0x8664, I386 = 0x14c, ARM64 = 0xaa64;
const DEV_PDB = 'UnityPlayer_Win64_player_development_coreclr_x64.pdb';
const RELEASE_PDB = 'UnityPlayer_Win64_player_coreclr_x64.pdb';
const GUID = 'e09989015b4f4567bd76468c760a9e66';
const host = { platform: 'win32', arch: 'x64' };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-player-target-'));

/** Minimal PE32+ image with one section holding a CodeView (RSDS) debug record. */
function peImage(machine, pdbPath) {
	const image = Buffer.alloc(1024);
	image.write('MZ', 0, 'latin1');
	image.writeUInt32LE(64, 0x3c);
	image.write('PE\0\0', 64, 'latin1');
	image.writeUInt16LE(machine, 68);
	image.writeUInt16LE(1, 70);
	image.writeUInt16LE(240, 84);
	const optional = 88;
	image.writeUInt16LE(0x20b, optional);
	image.writeUInt32LE(16, optional + 108);
	const rsds = pdbPath == null ? null : Buffer.concat([Buffer.from('RSDS', 'latin1'), Buffer.alloc(20, 1), Buffer.from(pdbPath + '\0', 'utf8')]);
	if (rsds != null) {
		image.writeUInt32LE(0x1000, optional + 112 + 48);
		image.writeUInt32LE(28, optional + 112 + 52);
	}
	const section = optional + 240;
	image.write('.rdata', section, 'latin1');
	image.writeUInt32LE(512, section + 8);
	image.writeUInt32LE(0x1000, section + 12);
	image.writeUInt32LE(512, section + 16);
	image.writeUInt32LE(512, section + 20);
	if (rsds != null) {
		image.writeUInt32LE(2, 512 + 12);
		image.writeUInt32LE(rsds.length, 512 + 16);
		image.writeUInt32LE(0x1000 + 28, 512 + 20);
		image.writeUInt32LE(540, 512 + 24);
		rsds.copy(image, 540);
	}
	return image;
}

const BOOT = {
	'player-connection-mode': 'Listen',
	'player-connection-debug': '1',
	'player-connection-project-name': 'uct-player-fixture',
	'build-guid': GUID
};
let buildCount = 0;
function makeBuild({ name = 'Probe', exeMachine = AMD64, dllMachine = AMD64, pdb = 'C:\\build\\' + DEV_PDB, boot = BOOT, coreclr = true, bootText } = {}) {
	const dir = path.join(root, `build-${++buildCount}`);
	fs.mkdirSync(path.join(dir, `${name}_Data`), { recursive: true });
	if (coreclr) fs.mkdirSync(path.join(dir, 'CoreCLR'));
	fs.writeFileSync(path.join(dir, `${name}.exe`), peImage(exeMachine, 'WindowsPlayer_player_Release_coreclr_x64.pdb'));
	fs.writeFileSync(path.join(dir, 'UnityCrashHandler64.exe'), peImage(AMD64, null));
	fs.writeFileSync(path.join(dir, 'UnityPlayer.dll'), peImage(dllMachine, pdb));
	if (boot != null || bootText != null) {
		fs.writeFileSync(path.join(dir, `${name}_Data`, 'boot.config'),
			bootText ?? Object.entries(boot).filter(([, value]) => value != null).map(([key, value]) => `${key}=${value}`).join('\n') + '\n');
	}
	return { dir, exe: fs.realpathSync.native(path.join(dir, `${name}.exe`)) };
}

function rejects(code, extra = () => {}) {
	return error => {
		assert.ok(error instanceof CoreClrPlayerTargetError, String(error));
		assert.strictEqual(error.code, code, error.message);
		extra(error);
		return true;
	};
}
const STARTED = '2026-12-07T09:18:00.0000000Z';
const lister = records => async () => records;

(async () => {
	const good = makeBuild();

	await test('reads a Windows x64 CoreCLR Development build from its folder or executable', () => {
		const expected = { buildPath: path.dirname(good.exe), executablePath: good.exe, dataPath: path.join(path.dirname(good.exe), 'Probe_Data'), buildGuid: GUID, projectName: 'uct-player-fixture' };
		assert.deepStrictEqual(readCoreClrPlayerBuild(good.dir, host), expected);
		assert.deepStrictEqual(readCoreClrPlayerBuild(good.exe, host), expected);
	});

	await test('refuses untested hosts before reading the build', () => {
		for (const other of [{ platform: 'linux', arch: 'x64' }, { platform: 'darwin', arch: 'arm64' }, { platform: 'win32', arch: 'arm64' }, { platform: 'win32', arch: 'ia32' }]) {
			assert.throws(() => readCoreClrPlayerBuild(good.dir, other), rejects('unsupported_platform'));
		}
	});

	await test('reports each missing build setting by name', () => {
		const release = makeBuild({ pdb: RELEASE_PDB });
		const noScriptDebugging = makeBuild({ boot: { ...BOOT, 'player-connection-debug': '0' } });
		const neither = makeBuild({ pdb: RELEASE_PDB, boot: { ...BOOT, 'player-connection-debug': undefined } });
		const missing = settings => rejects('missing_build_setting', error => assert.deepStrictEqual(error.details.missingSettings, settings));
		assert.throws(() => readCoreClrPlayerBuild(release.dir, host), missing(['Development']));
		assert.throws(() => readCoreClrPlayerBuild(noScriptDebugging.dir, host), missing(['AllowDebugging']));
		assert.throws(() => readCoreClrPlayerBuild(neither.dir, host), missing(['Development', 'AllowDebugging']));
	});

	await test('refuses other architectures, runtimes and unknown player variants', () => {
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ exeMachine: I386 }).dir, host), rejects('unsupported_platform'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ dllMachine: ARM64, pdb: 'UnityPlayer_Win_Arm64_player_development_coreclr_arm64.pdb' }).dir, host), rejects('unsupported_platform'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ coreclr: false }).dir, host), rejects('unsupported_runtime'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ pdb: 'UnityPlayer_Win64_player_development_mono_x64.pdb' }).dir, host), rejects('unsupported_runtime'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ pdb: null }).dir, host), rejects('unsupported_runtime'));
	});

	await test('refuses invalid build identity', () => {
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ boot: { ...BOOT, 'build-guid': undefined } }).dir, host), rejects('invalid_build_identity'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ boot: { ...BOOT, 'build-guid': 'not-a-guid' } }).dir, host), rejects('invalid_build_identity'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ boot: { ...BOOT, 'player-connection-project-name': ' ' } }).dir, host), rejects('invalid_build_identity'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ bootText: `build-guid=${GUID}\nbuild-guid=${'0'.repeat(32)}\nplayer-connection-debug=1\nplayer-connection-project-name=x\n` }).dir, host), rejects('invalid_build_identity'));
	});

	await test('refuses missing, corrupt and ambiguous build outputs', () => {
		assert.throws(() => readCoreClrPlayerBuild(path.join(root, 'missing'), host), rejects('invalid_build'));
		assert.throws(() => readCoreClrPlayerBuild(makeBuild({ boot: null }).dir, host), rejects('invalid_build'));
		const corrupt = makeBuild();
		fs.writeFileSync(corrupt.exe, 'not a PE image');
		assert.throws(() => readCoreClrPlayerBuild(corrupt.dir, host), rejects('invalid_build'));
		const twoPlayers = makeBuild();
		fs.mkdirSync(path.join(twoPlayers.dir, 'Other_Data'));
		fs.writeFileSync(path.join(twoPlayers.dir, 'Other.exe'), peImage(AMD64, null));
		assert.throws(() => readCoreClrPlayerBuild(twoPlayers.dir, host), rejects('invalid_build', error => assert.match(error.message, /Other\.exe, Probe\.exe/)));
		assert.strictEqual(readCoreClrPlayerBuild(twoPlayers.exe, host).executablePath, twoPlayers.exe);
		assert.throws(() => readCoreClrPlayerBuild(path.join(good.dir, 'UnityPlayer.dll'), host), rejects('invalid_build'));
	});

	await test('discovers only processes of the exact selected executable', async () => {
		const copy = makeBuild();
		const queried = [];
		const targets = await discoverCoreClrPlayerTargets([good.dir, good.exe], { ...host, listProcesses: async image => {
			queried.push(image);
			return [
				{ processId: 4100, executablePath: good.exe.toUpperCase(), startedAt: STARTED },
				{ processId: 4200, executablePath: copy.exe, startedAt: STARTED }
			];
		} });
		assert.deepStrictEqual(queried, ['Probe.exe']);
		assert.deepStrictEqual(targets.map(target => [target.processId, target.executablePath, target.startedAt, target.buildGuid]), [[4100, good.exe, STARTED, GUID]]);
		assert.strictEqual(selectCoreClrPlayerTarget(targets).processId, 4100);
	});

	await test('never selects implicitly between processes or builds', async () => {
		const second = makeBuild();
		const records = [
			{ processId: 4300, executablePath: good.exe, startedAt: STARTED },
			{ processId: 4400, executablePath: second.exe, startedAt: STARTED }
		];
		const options = { ...host, listProcesses: lister(records) };
		await assert.rejects(resolveCoreClrPlayerTarget([good.dir, second.dir], {}, options), rejects('ambiguous_target', error => {
			assert.deepStrictEqual(error.details.candidates.map(candidate => [candidate.processId, candidate.executablePath]), [[4300, good.exe], [4400, second.exe]]);
			assert.match(error.message, /pid 4300 .*pid 4400/);
		}));
		const sameBuild = { ...host, listProcesses: lister([records[0], { ...records[0], processId: 4500 }]) };
		await assert.rejects(resolveCoreClrPlayerTarget([good.dir], {}, sameBuild), rejects('ambiguous_target'));
		assert.strictEqual((await resolveCoreClrPlayerTarget([good.dir, second.dir], { processId: 4400 }, options)).executablePath, second.exe);
		await assert.rejects(resolveCoreClrPlayerTarget([good.dir], { processId: 4400 }, options), rejects('target_mismatch'));
		await assert.rejects(resolveCoreClrPlayerTarget([good.dir], { processId: '4300' }, options), rejects('target_mismatch'));
	});

	await test('reports a stopped player and an empty selection', async () => {
		await assert.rejects(resolveCoreClrPlayerTarget([good.dir], {}, { ...host, listProcesses: lister([]) }), rejects('player_not_running'));
		await assert.rejects(discoverCoreClrPlayerTargets([], { ...host, listProcesses: lister([]) }), rejects('invalid_build'));
	});

	await test('refuses same-name processes whose identity cannot be read', async () => {
		for (const record of [{ processId: 4600, executablePath: null, startedAt: STARTED }, { processId: 4600, executablePath: good.exe, startedAt: null }]) {
			await assert.rejects(discoverCoreClrPlayerTargets([good.dir], { ...host, listProcesses: lister([{ processId: 4300, executablePath: good.exe, startedAt: STARTED }, record]) }),
				rejects('identity_unverified', error => assert.match(error.message, /4600/)));
		}
	});

	await test('reports failed or malformed process queries', async () => {
		await assert.rejects(discoverCoreClrPlayerTargets([good.dir], { ...host, listProcesses: async () => { throw new Error('access denied'); } }),
			rejects('process_query_failed', error => assert.match(error.message, /access denied/)));
		for (const malformed of [null, {}, [{ processId: 0, executablePath: good.exe, startedAt: STARTED }], [{ processId: '7', executablePath: good.exe, startedAt: STARTED }], [{ processId: 7, executablePath: 3, startedAt: STARTED }]]) {
			await assert.rejects(discoverCoreClrPlayerTargets([good.dir], { ...host, listProcesses: lister(malformed) }), rejects('process_query_failed'));
		}
	});

	await test('verifies the exact PID, executable and start time before attach', async () => {
		const [target] = await discoverCoreClrPlayerTargets([good.dir], { ...host, listProcesses: lister([{ processId: 4700, executablePath: good.exe, startedAt: STARTED }]) });
		await verifyCoreClrPlayerTarget(target, { ...host, listProcesses: lister([{ processId: 4700, executablePath: good.exe, startedAt: STARTED }]) });
		await assert.rejects(verifyCoreClrPlayerTarget(target, { ...host, listProcesses: lister([]) }), rejects('player_not_running'));
		await assert.rejects(verifyCoreClrPlayerTarget(target, { ...host, listProcesses: lister([{ processId: 4700, executablePath: good.exe, startedAt: '2026-12-07T10:00:00.0000000Z' }]) }), rejects('target_mismatch'));
		await assert.rejects(verifyCoreClrPlayerTarget(target, { ...host, listProcesses: lister([{ processId: 4700, executablePath: null, startedAt: STARTED }]) }), rejects('target_mismatch'));
		await assert.rejects(verifyCoreClrPlayerTarget(target, { platform: 'linux', arch: 'x64', listProcesses: lister([]) }), rejects('unsupported_platform'));
	});

	fs.rmSync(root, { recursive: true, force: true });
	console.log(`\n  ${passed} passed, ${failed} failed, ${passed + failed} total`);
	if (failed > 0) process.exitCode = 1;
})();
