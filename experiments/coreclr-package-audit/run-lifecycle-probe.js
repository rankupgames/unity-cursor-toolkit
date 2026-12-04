// node run-lifecycle-probe.js --unity <Unity 6 or 7 executable> --version <Editor version> [--production-package [--play-session-proof]]
// Creates a disposable project; never loads or closes a user project.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { isDeepStrictEqual } = require('util');

// Reads the saved profiler capture offline with the shipped sessions CLI after the owned Editor exits.
function verifySessionsCli(projectPath, capture) {
	if (!capture) return { passed: false, checks: { profilerCaptureEvent: false } };
	const cli = path.resolve(__dirname, '../../unity-cursor-toolkit/out/sessions/cli.js');
	const run = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }));
	const id = capture.sessionId, exportPath = path.join(projectPath, 'ProfilerExport');
	const savedFile = path.join(projectPath, 'Library/UnityCursorToolkit/ProfilerSessions/saved', id + '.json');
	const unpathed = session => ({ ...session, sessionPath: '', consoleTranscriptPath: '' });
	const listed = run('list', '--project', projectPath).sessions;
	const { session } = run('read', '--project', projectPath, '--id', id);
	const { consoleTranscript } = run('console', '--project', projectPath, '--id', id);
	const exported = run('export', '--project', projectPath, '--id', id, '--out', exportPath, '--include-console');
	const reopened = run('read', '--project', exportPath, '--id', id).session;
	const reopenedConsole = run('console', '--project', exportPath, '--id', id).consoleTranscript;
	const { comparison } = run('compare', '--project', projectPath, '--id', id, '--other-id', id, '--other-project', exportPath);
	const checks = {
		listSaved: listed.length === 1 && listed[0].id === id && listed[0].kind === 'saved',
		readIdentity: session.id === id && session.capturedUtc === capture.capturedUtc && session.mode === 'play',
		// The probe changed the active scene after this capture; saved and exported copies must keep the captured scene set.
		sceneMetadata: capture.loadedScenes.length === 3 && session.activeScene === capture.activeScene && isDeepStrictEqual(session.loadedScenes, capture.loadedScenes)
			&& reopened.activeScene === capture.activeScene && isDeepStrictEqual(reopened.loadedScenes, capture.loadedScenes),
		readMatchesSavedFile:isDeepStrictEqual(session, JSON.parse(fs.readFileSync(savedFile, 'utf8'))),
		consoleMarker: consoleTranscript.sessionId === id && consoleTranscript.entryCount === session.consoleEntryCount
			&& Object.values(consoleTranscript.groups).some(group => String(group.message).includes('UCT_PLAY_SESSION_PROOF_ERROR')),
		exportIncludesConsole: exported.success === true && exported.id === id && exported.includesConsole === true,
		reopenMatches: isDeepStrictEqual(reopened, unpathed(session)) && isDeepStrictEqual(reopenedConsole, { ...consoleTranscript, transcriptPath: '' }),
		compareIdentity: comparison.before.id === id && comparison.after.id === id && comparison.counters.every(item => item.averageDelta === null || item.averageDelta === 0)
	};
	const statuses = rows => rows.map(item => ({ name: item.name, unit: item.unit, status: item.before.status, sampleCount: item.before.sampleCount, avg: item.before.avg }));
	return { passed: Object.values(checks).every(Boolean), checks, counters: statuses(comparison.counters), frameTimings: statuses(comparison.frameTimings) };
}

async function main() {
	const unityArgument = process.argv.indexOf('--unity');
	const unityPath = unityArgument < 0 ? process.env.UNITY_CURSOR_TOOLKIT_UNITY_PATH : process.argv[unityArgument + 1];
	if (!unityPath || !fs.existsSync(unityPath)) throw new Error('Pass an installed Unity 6 or 7 executable with --unity or UNITY_CURSOR_TOOLKIT_UNITY_PATH.');
	const versionArgument = process.argv.indexOf('--version');
	const version = versionArgument < 0 ? undefined : process.argv[versionArgument + 1];
	if (!version || !/^(?:6000|7000)\.[0-9]+\.[0-9]+[abfp][0-9]+$/.test(version)) throw new Error('Pass an exact installed Unity 6 or Unity 7 Editor version with --version.');
	const production = process.argv.includes('--production-package');
	if (!production && !version.startsWith('7000.')) throw new Error('The standalone lifecycle attribute probe requires Unity 7. Use --production-package for Unity 6.');
	const staticsTransitions = process.argv.includes('--static-transition-proof');
	const statics = staticsTransitions || process.argv.includes('--static-snapshot-proof');
	if (statics && (!production || !['6000.3.9f1', '6000.6.9f1'].includes(version))) throw new Error('--static-snapshot-proof requires Unity 6000.3.9f1 or 6000.6.9f1 and --production-package.');
	const consoleBaseline = process.argv.includes('--console-reset-baseline');
	if (consoleBaseline && !production) throw new Error('--console-reset-baseline requires --production-package.');
	const playSession = process.argv.includes('--play-session-proof');
	if (playSession && (!production || statics || consoleBaseline)) throw new Error('--play-session-proof requires --production-package alone.');
	let omittedModules = [];
	const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-unity7-lifecycle-'));
	const eventsPath = path.join(fixture, 'events.jsonl');
	const logPath = path.join(fixture, 'Editor.log');
	let exited = false;
	try {
		fs.mkdirSync(path.join(fixture, 'Assets/Editor'), { recursive: true });
		fs.mkdirSync(path.join(fixture, 'Packages'));
		fs.mkdirSync(path.join(fixture, 'ProjectSettings'));
		fs.writeFileSync(path.join(fixture, 'Packages/manifest.json'), '{"dependencies":{}}');
		if (statics) {
			const sampleDependencies = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../CursorUnityTool/Packages/manifest.json'), 'utf8')).dependencies;
			const builtInPackages = path.join(path.dirname(unityPath), 'Data/Resources/PackageManager/BuiltInPackages');
			const builtInManifest = name => path.join(builtInPackages, name, 'package.json');
			const sampleModules = Object.entries(sampleDependencies).filter(([name]) => name.startsWith('com.unity.modules.'));
			const selectedModules = sampleModules.filter(([name]) => fs.existsSync(builtInManifest(name)) && JSON.parse(fs.readFileSync(builtInManifest(name), 'utf8')).name === name);
			if (!selectedModules.length) throw new Error('The selected Editor has no built-in package manifests for the sample modules.');
			omittedModules = sampleModules.map(([name]) => name).filter(name => !selectedModules.some(([selected]) => selected === name));
			fs.writeFileSync(path.join(fixture, 'Packages/manifest.json'), JSON.stringify({ dependencies: Object.fromEntries(selectedModules) }));
			const sampleAssets = path.resolve(__dirname, '../../CursorUnityTool/Assets');
			const excluded = ['Editor', 'Editor.meta', 'Tests', 'Tests.meta'].map(name => path.join(sampleAssets, name));
			fs.cpSync(sampleAssets, path.join(fixture, 'Assets'), {
				recursive: true,
				filter: source => !excluded.includes(source)
			});
			fs.writeFileSync(path.join(fixture, 'Assets/StaticTransitionValues.cs'), 'using UnityEngine; public static class StaticTransitionValues { public static int Bug; public static int Reset; [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)] private static void ResetForPlay() { Reset = 0; } }');
			fs.mkdirSync(path.join(fixture, 'Assets/StaticsExact/Editor'), { recursive: true });
			fs.writeFileSync(path.join(fixture, 'Assets/StaticsExact/Editor/UCT.StaticsExactProof.asmdef'), JSON.stringify({ name: 'UCT.StaticsExactProof', includePlatforms: ['Editor'] }));
			fs.writeFileSync(path.join(fixture, 'Assets/StaticsExact/Editor/ExactField.cs'), 'public static class ExactField { public static int Value; }');
			fs.mkdirSync(path.join(fixture, 'Assets/StaticsBudget/Editor'), { recursive: true });
			fs.writeFileSync(path.join(fixture, 'Assets/StaticsBudget/Editor/UCT.StaticsBudgetProof.asmdef'), JSON.stringify({ name: 'UCT.StaticsBudgetProof', includePlatforms: ['Editor'] }));
			fs.writeFileSync(path.join(fixture, 'Assets/StaticsBudget/Editor/FieldBudget.cs'), 'public static class FieldBudget {' + Array.from({ length: 10000 }, (_, i) => 'public static int Field' + i + ';').join('') + '}');
		}
		if (production) {
			const source = path.resolve(__dirname, '../../Packages/com.rankupgames.unity-cursor-toolkit');
			fs.cpSync(source, path.join(fixture, 'Packages/com.rankupgames.unity-cursor-toolkit'), { recursive: true });
			const handlerFile = path.join(fixture, 'Packages/com.rankupgames.unity-cursor-toolkit/Editor/HotReloadHandler.cs');
			let handler = fs.readFileSync(handlerFile, 'utf8');
			for (const key of ['UnityHotReloadHandler_LastPort', 'UnityHotReloadHandler_ShowDebugLogs']) {
				if (handler.split('"' + key + '"').length !== 2) throw new Error('Fixture preference-key substitution no longer matches the handler.');
				handler = handler.replace('"' + key + '"', '"UCT_Lifecycle_' + path.basename(fixture) + '_' + key + '"');
			}
			fs.writeFileSync(handlerFile, handler);
			if (consoleBaseline) {
				// Reproduce the previous entered-mode behavior in this disposable snapshot only.
				const consolePath = path.join(fixture, 'Packages/com.rankupgames.unity-cursor-toolkit/Editor/ConsoleToCursor.cs');
				const text = fs.readFileSync(consolePath, 'utf8').replace(/\r\n/g, '\n');
				const current = '\t\t\tcaptureInitialized = false;\n\t\t\tInitializeCapture();';
				if (!text.includes(current)) throw new Error('The console baseline replacement no longer matches the entered-mode reset.');
				fs.writeFileSync(consolePath, text.replace(current, '\t\t\tResetBuffer();'));
			}
			fs.mkdirSync(path.join(fixture, 'Assets/Reloadable/Editor'), { recursive: true });
			if (!statics && !playSession) fs.writeFileSync(path.join(fixture, 'Assets/Editor/UCT.CoordinatorProof.asmdef'), JSON.stringify({ name: 'UCT.CoordinatorProof', includePlatforms: ['Editor'] }));
			fs.writeFileSync(path.join(fixture, 'Assets/Reloadable/Editor/UCT.ReloadableProof.asmdef'), JSON.stringify({ name: 'UCT.ReloadableProof', references: ['UnityCursorToolkit.Editor'], includePlatforms: ['Editor'] }));
			fs.writeFileSync(path.join(fixture, 'Assets/Reloadable/Editor/ReloadableHandler.cs'), 'using System; using UnityCursorToolkit.Core; [MCPTool("uct_lifecycle_fixture")] public sealed class ReloadableHandler : IToolHandler { public const int Revision = 0; public readonly string InstanceId = Guid.NewGuid().ToString("N"); public string ToolName => "uct_lifecycle_fixture"; public string Description => "Disposable reload fixture"; public string HandleCommand(string json) { return "{\\"success\\":true,\\"revision\\":" + Revision + ",\\"instance\\":\\"" + InstanceId + "\\"}"; } }'.replace(/\\"/g, '\\"'));
		}
		fs.writeFileSync(path.join(fixture, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + version + '\n');
		const probe = statics ? 'StaticSnapshotProbe' : playSession ? 'PlaySessionMonitorProbe' : production ? 'ProductionLifecycleProbe' : 'LifecycleProbe';
		fs.copyFileSync(path.join(__dirname, probe + '.cs'), path.join(fixture, 'Assets/Editor/' + probe + '.cs'));
		if (!production) fs.writeFileSync(path.join(fixture, 'Assets/Editor/RecompiledMarker.cs'), 'public static class RecompiledMarker { public const int Revision = 0; }');
		const child = spawn(unityPath, ['-batchmode', ...(production ? [] : ['-nographics']), '-projectPath', fixture,
			'-executeMethod', probe + '.Run', '-logFile', logPath], {
			env: { ...process.env, UCT_LIFECYCLE_EVIDENCE_PATH: eventsPath, UCT_LIFECYCLE_EDITOR_VERSION: version, UCT_STATICS_TRANSITION_PROOF: staticsTransitions ? '1' : '0', UCT_PLAY_SESSION_PROOF: playSession ? '1' : '0' }, windowsHide: true, stdio: 'ignore'
		});
		fs.writeFileSync(eventsPath + '.owner', String(child.pid));
		console.log(JSON.stringify({ pid: child.pid, projectPath: fixture, unityPath }));
		const outcome = await new Promise((resolve, reject) => {
			let stop, deadline, phase = 'startup';
			const budget = milliseconds => {
				clearTimeout(stop); clearTimeout(deadline);
				stop = setTimeout(() => fs.writeFileSync(eventsPath + '.stop', 'normal exit requested'), milliseconds);
				deadline = setTimeout(() => {
					clearInterval(observeStartup);
					child.unref();
					resolve({ code: null, signal: null, normalExit: false, timeout: true, phase });
				}, milliseconds + 15000);
			};
			const observeStartup = setInterval(() => {
				if (phase === 'startup' && fs.existsSync(eventsPath) && fs.statSync(eventsPath).size > 0) {
					phase = 'execution'; budget(90000);
				}
			}, 250);
			budget(180000);
			child.once('error', error => {
				exited = true; clearTimeout(stop); clearTimeout(deadline); clearInterval(observeStartup); reject(error);
			});
			child.once('exit', (code, signal) => {
				exited = true; clearTimeout(stop); clearTimeout(deadline); clearInterval(observeStartup);
				resolve({ code, signal, normalExit: signal === null && Number.isInteger(code) && code >= 0 && code <= 255, timeout: false, phase });
			});
		});
		const events = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
		const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
		if (staticsTransitions) events.push({ callback: 'capWarningEvidence', pid: child.pid, testMethod: 'retained owned Editor log after exit',
			count: log.split(/\r?\n/).filter(line => line.includes('\"command\":\"staticsWarning\"') && line.includes('\"code\":\"field_cap\"')).length, expected: 5 });
		const sanitize = value => {
			for (const [location, label] of [[fixture, '<disposable-project>'], [unityPath, '<unity-executable>'],
				[path.dirname(unityPath), '<unity-install>'], [os.homedir(), '<user-home>'], [os.hostname(), '<host>'],
				...Object.values(os.networkInterfaces()).flat().filter(item => item && !item.internal).map(item => [item.address, '<host-address>'])]) {
				value = value.split(location).join(label).split(location.split(path.sep).join('/')).join(label);
			}
			return value.replace(/^\s*-hubSessionId\r?\n[^\r\n]*/gmi, '<session argument omitted>')
				.split(/\r?\n/).map(line => /licensing|license|access.token|auth.token|serial.number|machine.?id|session.?id|correlation.?id|bearer|hardware.?id|user.?id|account.?id/i.test(line)
					|| /^\s*(?:Id|Product|Type|Expiration):/i.test(line) || /^[A-Za-z0-9+\/=_-]{32,}$/.test(line.trim())
					? '<licensing or credential line omitted>' : line.trimEnd()).join('\n');
		};
		const cleanEvent = value => typeof value === 'string' ? sanitize(value) : Array.isArray(value)
			? value.map(cleanEvent) : value && typeof value === 'object'
				? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleanEvent(item)])) : value;
		for (let index = 0; index < events.length; index++) events[index] = cleanEvent(events[index]);
		const ownerEvents = events.filter(event => event.pid === child.pid);
		let sessionsCli;
		if (playSession && outcome.normalExit) {
			try { sessionsCli = verifySessionsCli(fixture, ownerEvents.find(event => event.callback === 'profilerCapture')); }
			catch (error) { sessionsCli = { passed: false, error: sanitize(String(error.stderr || error.message)) }; }
		}
		const completed = statics ? ownerEvents.some(event => event.callback === 'complete' && event.passed === true)
			&& ownerEvents.some(event => event.callback === (staticsTransitions ? 'transitionMeasurement' : 'snapshotMeasurement'))
			&& (!staticsTransitions || ownerEvents.some(event => event.callback === 'capWarningEvidence' && event.count === event.expected)) : playSession
			? ['errorSnapshot', 'compare', 'profilerCapture', 'sessionClosed'].every(callback => ownerEvents.some(event => event.callback === callback))
				&& ownerEvents.some(event => event.callback === 'complete' && event.passed === true) && sessionsCli?.passed === true : ownerEvents.some(event => event.callback === 'complete')
			&& (production
				? [0, 1, 2].every(revision => ownerEvents.some(event => event.callback === 'networkVerified' && event.revision === revision))
					&& ownerEvents.some(event => event.callback === 'joinFailureVisible')
					&& ownerEvents.some(event => event.callback === 'shutdownWorkers' && event.stopped)
				: [1, 2].every(revision => ownerEvents.some(event => event.callback === 'revisionObserved' + revision))
					&& ownerEvents.some(event => event.callback === 'playMode:EnteredPlayMode' && event.domainReloadDisabled));
		const report = {
			observedAt: new Date().toISOString(), consoleResetBaseline: consoleBaseline, fixture: playSession ? 'canonical package snapshot; session_monitor and profiler_snapshot driven through MCPBridge with domain reload on Play; sessions CLI after exit' : statics ? (staticsTransitions ? 'canonical package and sample Assets copy with owned fast/cap/Mono transition fixtures' : 'canonical package and sample Assets copy with static owner fixtures; no play transitions') : production ? 'canonical package snapshot, only separate Assets handler recompiled' : 'standalone, no toolkit package', pid: child.pid,
			editorVersion: version, ...(statics ? { omittedSampleModules: omittedModules } : {}), ...(playSession ? { sessionsCli } : {}), outcome, completed, readinessClaim: false, events,
			passed: completed && outcome.normalExit && outcome.code === 0,
			deadlines: { startupSeconds: 180, executionSeconds: 90, normalExitGraceSeconds: 15 },
			scope: playSession ? `Owned Unity ${version} session_monitor journal and profiler_snapshot current/save/read/console proof, with offline sessions CLI list/read/console/export/reopen. Standalone players and other runtimes are not covered.` : statics ? (staticsTransitions ? `Owned Unity ${version} transition proof; no native CI, other Editor or reset-to-default guarantee.` : `Unity ${version}: exact sample Assets copy plus owner fixtures. Cooperative scan timing; no play-mode diff, native CI or other Editor guarantee.`) : 'Single installed Editor observation. Callback order is evidence, not a general lifecycle guarantee. Production frame delivery does not prove viewport pixel validity.'
		};
		const stamp = report.observedAt.replace(/[:.]/g, '-');
		const prefix = version.startsWith('7000.') ? 'unity7' : 'unity6';
		const output = path.join(__dirname, 'results', (playSession ? prefix + '-play-session-' : statics ? (staticsTransitions ? 'statics-transitions-' : 'statics-snapshot-') : consoleBaseline ? prefix + '-console-reset-baseline-' : production ? prefix + '-package-lifecycle-' : prefix + '-lifecycle-') + stamp);
		fs.mkdirSync(output, { recursive: true });
		fs.writeFileSync(path.join(output, 'observation.json'), JSON.stringify(report, null, 2) + '\n');
		fs.writeFileSync(path.join(output, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
		fs.writeFileSync(path.join(output, 'Editor.log'), sanitize(log));
		console.log(JSON.stringify({ output, completed, outcome, eventCount: events.length }));
		if (!outcome.normalExit) {
			console.error('Owned proof Editor did not exit normally; ' + (exited ? 'process exited abnormally.' : 'left running. Project: ' + fixture + ' PID: ' + child.pid));
		}
		if (!completed || outcome.code !== 0) process.exitCode = 1;
	} finally {
		// Preserve Unity-generated fixtures after every outcome.
		console.log(JSON.stringify({ event: 'ownedFixtureRetained', projectPath: fixture, exited }));
	}
}
main().catch(error => { console.error(error); process.exitCode = 1; });
