'use strict';
// Runtime selection for generated launch.json entries (issue #42). Requires `npm run compile`.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { generateLaunchJson } = require('../out/debug/launchJsonGenerator');

const MONO_EDITOR = { name: 'Attach to Unity Editor', type: 'unityCursorToolkit.debug', request: 'attach', debugPort: 56000 };
const MONO_PLAYER = { name: 'Attach to Unity Player', type: 'unityCursorToolkit.debug', request: 'attach', debugPort: 56000 };
const CORECLR_EDITOR = { name: 'Attach to Unity Editor (CoreCLR)', type: 'unity-coreclr', request: 'attach', projectPath: '${workspaceFolder}' };
const CORECLR_PLAYER = { name: 'Attach to Unity Player (CoreCLR)', type: 'unity-coreclr', request: 'attach', target: 'player' };
const MONO = [MONO_EDITOR, MONO_PLAYER];
const CORECLR = [CORECLR_EDITOR, CORECLR_PLAYER];
const BOTH = [...MONO, ...CORECLR];
const LIVE_MONO = { isCoreCLR: false, hasDomainReload: true, source: 'handshake' };
const LIVE_CORECLR = { isCoreCLR: true, hasDomainReload: false, source: 'handshake' };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-launch-json-'));
let projectCount = 0;
function project(versionFile) {
	const projectPath = path.join(root, 'p' + projectCount++);
	const settings = path.join(projectPath, 'ProjectSettings');
	fs.mkdirSync(settings, { recursive: true });
	if (versionFile === 'directory') fs.mkdirSync(path.join(settings, 'ProjectVersion.txt'));
	else if (typeof versionFile === 'string') fs.writeFileSync(path.join(settings, 'ProjectVersion.txt'), versionFile);
	return projectPath;
}
const launchPath = projectPath => path.join(projectPath, '.vscode', 'launch.json');
const configurations = projectPath => JSON.parse(fs.readFileSync(launchPath(projectPath), 'utf8')).configurations;
const declared = version => 'm_EditorVersion: ' + version + '\nm_EditorVersionWithRevision: ' + version + ' (0123456789ab)\n';

let passed = 0, failed = 0;
async function test(name, run) {
	await run().then(() => { passed++; console.log('PASS ' + name); }, error => { failed++; console.error('FAIL ' + name + ': ' + error.message); });
}

async function main() {
	const cases = [
		['Mono Editor version writes Mono Editor and Player entries', declared('6000.3.9f1'), undefined, MONO],
		['2022 LTS version writes Mono entries', declared('2022.3.62f3'), undefined, MONO],
		['Unity 7 version writes the CoreCLR Editor and Player entries', declared('7000.0.0a7'), undefined, CORECLR],
		['missing ProjectVersion.txt writes both runtimes', undefined, undefined, BOTH],
		['malformed ProjectVersion.txt writes both runtimes', '{{not yaml', undefined, BOTH],
		['invalid version value writes both runtimes', declared('../7000.0.0a7'), undefined, BOTH],
		['unreadable ProjectVersion.txt writes both runtimes', 'directory', undefined, BOTH],
		['band without runtime evidence writes both runtimes', declared('6000.8.0a1'), undefined, BOTH],
		['excluded 2019.4 band writes both runtimes', declared('2019.4.41f1'), undefined, BOTH],
		['live CoreCLR capability wins over a Mono version', declared('6000.3.9f1'), LIVE_CORECLR, CORECLR],
		['live Mono capability wins over a Unity 7 version', declared('7000.0.0a7'), LIVE_MONO, MONO],
		['legacy handshake capability selects Mono without a version file', undefined, { isCoreCLR: false, hasDomainReload: true, source: 'legacy' }, MONO],
		['inconsistent live capability falls back to the declared version', declared('7000.0.0a7'), { isCoreCLR: true, hasDomainReload: true, source: 'handshake' }, CORECLR],
		['unknown live runtime falls back to the declared version', declared('7000.0.0a7'), { isCoreCLR: false, hasDomainReload: false, source: 'handshake' }, CORECLR],
		['incomplete live capability falls back to undetermined', undefined, { isCoreCLR: 'yes' }, BOTH]
	];
	for (const [name, versionFile, live, expected] of cases) {
		await test(name, async () => {
			const projectPath = project(versionFile);
			await generateLaunchJson(projectPath, () => true, live);
			assert.deepStrictEqual(configurations(projectPath), expected);
		});
	}

	await test('existing two-argument calls still classify from the declared version', async () => {
		const projectPath = project(declared('7000.0.0a7'));
		await generateLaunchJson(projectPath, () => false);
		assert.strictEqual(fs.existsSync(launchPath(projectPath)), false);
		await generateLaunchJson(projectPath);
		assert.deepStrictEqual(configurations(projectPath), CORECLR);
	});

	await test('merge keeps user entries with generated names and adds only missing runtime entries', async () => {
		const projectPath = project(undefined);
		fs.mkdirSync(path.dirname(launchPath(projectPath)));
		const userCoreClr = { name: 'Attach to Unity Editor (CoreCLR)', type: 'unity-coreclr', request: 'attach', projectPath: 'G:/Custom/Project', stopAtEntry: true };
		const userMono = { name: 'Attach to Unity Editor', type: 'unityCursorToolkit.debug', request: 'attach', debugPort: 56031 };
		const custom = { name: 'My Custom Config', type: 'node', request: 'launch' };
		fs.writeFileSync(launchPath(projectPath), JSON.stringify({ version: '0.2.0', configurations: [userCoreClr, userMono, custom] }, null, 2));
		await generateLaunchJson(projectPath, () => true, LIVE_CORECLR);
		assert.deepStrictEqual(configurations(projectPath), [userCoreClr, userMono, custom, CORECLR_PLAYER]);
		await generateLaunchJson(projectPath);
		const merged = fs.readFileSync(launchPath(projectPath), 'utf8');
		assert.deepStrictEqual(configurations(projectPath), [userCoreClr, userMono, custom, CORECLR_PLAYER, MONO_PLAYER]);
		await generateLaunchJson(projectPath);
		assert.strictEqual(fs.readFileSync(launchPath(projectPath), 'utf8'), merged, 'a repeated call is a no-op');
	});

	fs.rmSync(root, { recursive: true, force: true });
	console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`);
	if (failed) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
