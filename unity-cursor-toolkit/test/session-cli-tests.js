// Exercise the compiled CLI with synthetic artifacts and no Unity or IDE runtime.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'uct-session-cli-'));
const project = path.join(root, 'project with spaces');
const storage = path.join(project, 'Library', 'UnityCursorToolkit', 'ProfilerSessions');
const saved = path.join(storage, 'saved'), temp = path.join(storage, 'temp');
const cli = path.join(__dirname, '..', 'out', 'sessions', 'cli.js');
const id = 'fixture-session', stamp = '2000-01-01T00:00:00.0000000Z';
const sessionFile = path.join(saved, id + '.json');
const transcriptFile = path.join(saved, id + '.console.json');
const session = {
	id, mode: 'play', startedUtc: stamp, capturedUtc: stamp, unityVersion: 'fixture-version', activeScene: 'Assets/Scenes/Main.unity',
	loadedScenes: [{ name: 'Main', path: 'Assets/Scenes/Main.unity', isActive: true }, { name: 'Untitled', path: '', isActive: false }],
	bottleneck: 'unknown', sessionPath: 'historical/path/session.json', consoleTranscriptPath: 'historical/path/transcript.json',
	consoleEntryCount: 1, consoleErrorGroupCount: 1, consoleTrimmed: false, isPlaying: true, isPaused: false, isCompiling: false,
	frameBufferLength: 300, hierarchyEnabled: true, deepProfiling: false, frameTimingStatsEnabled: false,
	metrics: [{ category: 'fixture', name: 'counter', unit: 'count', error: '', valid: true, timingNanoseconds: false,
		count: 1, last: 1, min: 1, max: 1, avg: 1, values: [1] }], frameTimings: [], hotFrames: [], hotPaths: [], warnings: ['fixture warning']
};
const summary = { count: 1, firstIndex: 1, lastIndex: 1, firstTimestampUtc: stamp, lastTimestampUtc: stamp };
const transcript = {
	sessionId: id, startedUtc: stamp, capturedUtc: stamp, transcriptPath: 'historical/path/transcript.json', trimmed: false,
	entryCount: 1, groupCount: 1, errorGroupCount: 1,
	entries: [{ index: 1, key: 'fixture-group', type: 'error', timestampUtc: stamp, elapsedMs: 0 }],
	groups: { 'fixture-group': { key: 'fixture-group', type: 'error', message: 'fixture error', firstFrame: '', stackTrace: '',
		...summary, timeline: [{ index: 1, timestampUtc: stamp, elapsedMs: 0 }] } },
	errorGroups: { 'fixture-group': summary }
};
fs.mkdirSync(saved, { recursive: true });
fs.mkdirSync(temp);
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const clone = value => JSON.parse(JSON.stringify(value));
const reset = () => { write(sessionFile, session); write(transcriptFile, transcript); };
reset();
write(path.join(temp, id + '.json'), { ...session, bottleneck: 'temporary fixture' });
fs.writeFileSync(path.join(saved, 'unrelated.txt'), 'preserve');
let passed = 0;
function test(name, run) { run(); passed++; console.log('PASS ' + name); }
function run(...args) {
	const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', timeout: 5000,
		env: { ...process.env, PATH: '', NODE_OPTIONS: '', UNITY_CURSOR_TOOLKIT_UNITY_PATH: path.join(root, 'missing-Unity') } });
	assert.ifError(result.error);
	return result;
}
const invoke = (action, ...args) => run(action, '--project', project, ...args);
function failure(result, code) {
	assert.strictEqual(result.status, 1, result.stdout + result.stderr);
	assert.strictEqual(result.stdout, '', 'Failure must not emit partial successful output');
	const output = JSON.parse(result.stderr);
	assert.strictEqual(output.success, false);
	assert.strictEqual(output.error.code, code);
	assert(!result.stderr.includes('fixture-private-marker'));
}

test('list inventories saved sessions, excludes companion transcripts, and preserves files', () => {
	const result = invoke('list');
	assert.strictEqual(result.status, 0, result.stderr); assert.strictEqual(result.stderr, '');
	const output = JSON.parse(result.stdout);
	assert.strictEqual(output.success, true); assert.strictEqual(output.sessions.length, 1);
	assert.deepStrictEqual(Object.keys(output.sessions[0]), ['id', 'kind', 'path', 'lastWriteUtc', 'bytes']);
	assert.strictEqual(output.sessions[0].id, id); assert.strictEqual(output.sessions[0].kind, 'saved');
	assert.strictEqual(output.sessions[0].bytes, fs.statSync(sessionFile).size);
	assert.strictEqual(fs.readFileSync(path.join(saved, 'unrelated.txt'), 'utf8'), 'preserve');
});
test('read returns the stored contract without Unity, VS Code, or resolving historical paths', () => {
	const result = invoke('read', '--id', id);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.deepStrictEqual(JSON.parse(result.stdout), { success: true, session });
	assert.strictEqual(run('read', '--project', project, '--id', id).stdout, result.stdout);
});
test('older compact captures without loaded scenes or raw counter arrays remain readable', () => {
	const compact = clone(session);
	delete compact.loadedScenes;
	delete compact.metrics[0].values;
	write(sessionFile, compact);
	const result = invoke('read', '--id', id);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.deepStrictEqual(JSON.parse(result.stdout).session, compact); reset();
});
test('compare reports frame and counter changes with preserved inputs and explicit missing samples', () => {
	const otherProject = path.join(root, 'second project');
	const otherSaved = path.join(otherProject, 'Library', 'UnityCursorToolkit', 'ProfilerSessions', 'saved');
	fs.mkdirSync(otherSaved, { recursive: true });
	const before = clone(session), after = clone(session);
	const otherId = 'newer-fixture', otherFile = path.join(otherSaved, otherId + '.json');
	const timing = cpu => ({
		cpuFrameTimeMs: cpu, gpuFrameTimeMs: 0, cpuMainThreadFrameTimeMs: cpu,
		cpuRenderThreadFrameTimeMs: 0, cpuMainThreadPresentWaitTimeMs: 0
	});
	delete before.loadedScenes;
	delete before.metrics[0].values;
	before.frameTimings = [timing(10), { ...timing(20), gpuFrameTimeMs: 6 }];
	before.metrics.push({ ...before.metrics[0], name: 'only-before' });
	after.id = otherId;
	after.frameTimings = [timing(11)];
	after.metrics[0] = { ...after.metrics[0], count: 3, min: 0, max: 6, avg: 3, values: [0, 3, 6] };
	after.metrics.push(
		{ ...after.metrics[0], name: 'only-after', count: 0, valid: false, values: [] },
		{ ...after.metrics[0], name: 'only-before', unit: 'bytes', count: 0, values: [] }
	);
	write(sessionFile, before);
	write(otherFile, after);
	try {
		const args = ['--id', id, '--other-id', otherId, '--other-project', otherProject];
		const result = invoke('compare', ...args);
		assert.strictEqual(result.status, 0, result.stderr);
		const { success, comparison } = JSON.parse(result.stdout);
		assert.strictEqual(success, true);
		assert.strictEqual(comparison.before.id, id);
		assert.strictEqual(comparison.after.id, otherId);
		const frame = comparison.frameTimings.find(row => row.name === 'cpuFrameTimeMs');
		assert.deepStrictEqual(frame.before, { status: 'recorded', sampleCount: 2, min: 10, max: 20, avg: 15 });
		assert.deepStrictEqual(frame.after, { status: 'recorded', sampleCount: 1, min: 11, max: 11, avg: 11 });
		assert.strictEqual(frame.averageDelta, -4);
		const gpu = comparison.frameTimings.find(row => row.name === 'gpuFrameTimeMs');
		assert.deepStrictEqual(gpu.before, { status: 'recorded', sampleCount: 1, min: 6, max: 6, avg: 6 });
		assert.deepStrictEqual(gpu.after, { status: 'missing', sampleCount: 0, min: null, max: null, avg: null });
		assert.strictEqual(gpu.averageDelta, null);
		assert.strictEqual(comparison.before.frameTimingRowCount, 2);
		assert.strictEqual(comparison.after.frameTimingRowCount, 1);
		assert.strictEqual(comparison.frameTimings.find(row => row.name === 'cpuMainThreadPresentWaitTimeMs').before.avg, 0);
		const common = comparison.counters.find(row => row.name === 'counter');
		assert.strictEqual(common.before.sampleCount, 1);
		assert.strictEqual(common.after.sampleCount, 3);
		assert.strictEqual(common.after.min, 0);
		assert.strictEqual(common.averageDelta, 2);
		assert.strictEqual(comparison.counters.find(row => row.name === 'only-after').before.status, 'missing');
		assert.strictEqual(comparison.counters.find(row => row.name === 'only-after').after.status, 'invalid');
		assert.strictEqual(comparison.counters.find(row => row.name === 'only-before' && row.unit === 'count').after.status, 'missing');
		const empty = comparison.counters.find(row => row.name === 'only-before' && row.unit === 'bytes');
		assert.deepStrictEqual(empty.after, { status: 'empty', sampleCount: 0, min: null, max: null, avg: null });
		assert.strictEqual(empty.averageDelta, null);
		assert.strictEqual(fs.readFileSync(sessionFile, 'utf8'), JSON.stringify(before));
		assert.strictEqual(fs.readFileSync(otherFile, 'utf8'), JSON.stringify(after));
		after.frameTimings = [];
		write(otherFile, after);
		const unavailable = JSON.parse(invoke('compare', ...args).stdout).comparison.frameTimings[0];
		assert.strictEqual(unavailable.after.status, 'empty');
		assert.strictEqual(unavailable.averageDelta, null);
		after.metrics.push(after.metrics[0]);
		write(otherFile, after);
		failure(invoke('compare', ...args), 'invalid_artifact');
	} finally { reset(); }
});
test('compare defaults to the same project and requires two saved capture IDs', () => {
	assert.strictEqual(invoke('compare', '--id', id, '--other-id', id).status, 0);
	failure(invoke('compare', '--id', id), 'invalid_arguments');
	failure(invoke('compare', '--id', id, '--other-id', '../escape'), 'invalid_arguments');
	failure(invoke('compare', '--id', id, '--other-id', id, '--scope', 'temp'), 'invalid_arguments');
	failure(invoke('read', '--id', id, '--other-id', id), 'invalid_arguments');
	failure(invoke('compare', '--id', id, '--other-id', 'missing'), 'not_found');
});
test('compare rejects contradictory counter summaries without changing either saved capture', () => {
	const otherId = 'inconsistent-summary', otherFile = path.join(saved, otherId + '.json');
	const before = fs.readFileSync(sessionFile, 'utf8');
	try {
		for (const patch of [
			{ count: 2 }, { min: 3, max: 1 }, { avg: 9, values: undefined },
			{ count: 3, min: 0, max: 6, avg: 2, values: [0, 3, 6] },
			{ count: 3, min: 0, max: 7, avg: 3, values: [0, 3, 6] }
		]) {
			const after = { ...session, id: otherId, metrics: [{ ...session.metrics[0], ...patch }] };
			write(otherFile, after);
			failure(invoke('compare', '--id', id, '--other-id', otherId), 'invalid_artifact');
			assert.strictEqual(fs.readFileSync(sessionFile, 'utf8'), before);
			assert.strictEqual(fs.readFileSync(otherFile, 'utf8'), JSON.stringify(after));
		}
	} finally { fs.unlinkSync(otherFile); }
});
test('console loads the adjacent matching transcript without following embedded paths', () => {
	const result = invoke('console', '--id', id);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.deepStrictEqual(JSON.parse(result.stdout), { success: true, id, consoleTranscript: transcript });
});
test('explicit temp scope selects the temporary capture with the same ID', () => {
	const result = invoke('read', '--scope', 'temp', '--id', id);
	assert.strictEqual(result.status, 0, result.stderr);
	assert.strictEqual(JSON.parse(result.stdout).session.bottleneck, 'temporary fixture');
});
test('an existing empty scope is an empty inventory, while missing storage fails', () => {
	const empty = path.join(root, 'empty');
	fs.mkdirSync(path.join(empty, 'Library', 'UnityCursorToolkit', 'ProfilerSessions', 'saved'), { recursive: true });
	assert.deepStrictEqual(JSON.parse(run('list', '--project', empty).stdout), { success: true, sessions: [] });
	failure(run('list', '--project', path.join(root, 'missing')), 'not_found');
	failure(run('list', '--project', root), 'not_found');
	failure(invoke('read', '--id', 'missing'), 'not_found');
});
for (const args of [[], ['bogus'], ['list'], ['list', '--project'], ['list', '--project', ''],
	['list', '--project', project, '--project', project], ['list', '--project', project, '--unknown', 'x'],
	['list', '--project', project, '--scope', 'all'], ['list', '--project', project, '--id', id],
	['read', '--project', project], ['console', '--project', project, '--id', '../escape'],
	['read', '--project', project, '--id', 'x/y'], ['read', '--project', project, '--id', 'x\\y'],
	['read', '--project', project, '--id', 'x:stream'], ['read', '--project', project, '--id', 'x'.repeat(129)]]) {
	test('invalid arguments fail before file access: ' + JSON.stringify(args), () => failure(run(...args), 'invalid_arguments'));
}
for (const [name, mutate] of [
	['missing field', value => { delete value.metrics; }], ['empty identity', value => { value.id = ''; }],
	['wrong identity', value => { value.id = 'other-fixture'; }], ['wrong type', value => { value.isPlaying = 'true'; }],
	['null array', value => { value.warnings = null; }], ['unknown field', value => { value.token = 'fixture-private-marker'; }],
	['invalid timestamp', value => { value.capturedUtc = 'fixture-private-marker'; }],
	['backwards time', value => { value.startedUtc = '2000-01-02T00:00:00.000Z'; }],
	['negative count', value => { value.consoleEntryCount = -1; }], ['overflow', value => { value.frameBufferLength = 2147483648; }],
	['nested type', value => { value.metrics[0].avg = null; }],
	['invalid loaded scene', value => { value.loadedScenes[0].isActive = 'true'; }], ['wrong mode', value => { value.mode = 'player'; }]
]) {
	test('read rejects ' + name, () => {
		const invalid = clone(session); mutate(invalid); write(sessionFile, invalid);
		failure(invoke('read', '--id', id), 'invalid_artifact'); reset();
	});
}
for (const source of ['', '{"private":"fixture-private-marker"', '[]', JSON.stringify(session).replace('"mode":"play"', '"mode":"editor","mode":"play"'),
	JSON.stringify(session).replace('"avg":1', '"avg":0,"a\\u0076g":1'),
	Buffer.from(JSON.stringify({ ...session, activeScene: '\xff' }), 'latin1')]) {
	test('read rejects malformed or duplicate JSON', () => {
		fs.writeFileSync(sessionFile, source); failure(invoke('read', '--id', id), 'invalid_artifact'); reset();
	});
}
for (const [name, mutate] of [
	['missing groups', value => { delete value.groups; }], ['foreign ID', value => { value.sessionId = 'foreign'; }],
	['different capture', value => { value.capturedUtc = '2000-01-02T00:00:00.000Z'; }],
	['inconsistent count', value => { value.entryCount = 2; }], ['missing error summary', value => { value.errorGroups = {}; }],
	['duplicate entry', value => { value.entries.push(value.entries[0]); value.entryCount = 2; }],
	['unknown group', value => { value.entries[0].key = 'missing'; }], ['conflicting group key', value => { value.groups['fixture-group'].key = 'other'; }],
	['wrong entry type', value => { value.entries[0].type = 'log'; }], ['wrong group count', value => { value.groups['fixture-group'].count = 2; }],
	['conflicting timeline', value => { value.groups['fixture-group'].timeline[0].index = 2; }],
	['conflicting group summary', value => { value.groups['fixture-group'].lastIndex = 2; }],
	['conflicting error summary', value => { value.errorGroups['fixture-group'].count = 2; }]
]) {
	test('console rejects ' + name, () => {
		const invalid = clone(transcript); mutate(invalid); write(transcriptFile, invalid);
		failure(invoke('console', '--id', id), 'invalid_artifact'); reset();
	});
}
test('a missing transcript never becomes an empty successful console', () => {
	fs.unlinkSync(transcriptFile); failure(invoke('console', '--id', id), 'not_found'); reset();
});
test('oversized artifacts fail before reading their contents', () => {
	fs.truncateSync(sessionFile, 64 * 1024 * 1024 + 1);
	failure(invoke('read', '--id', id), 'too_large'); reset();
});
test('hard-linked artifacts and a redirected storage directory are refused', () => {
	const linked = path.join(saved, 'linked.json'); fs.linkSync(sessionFile, linked);
	failure(invoke('read', '--id', id), 'unsafe_path'); failure(invoke('list'), 'unsafe_path'); fs.unlinkSync(linked);
	const outside = path.join(root, 'outside'); fs.mkdirSync(outside);
	fs.renameSync(saved, saved + '-owned'); fs.symlinkSync(outside, saved, 'junction');
	failure(invoke('list'), 'unsafe_path'); fs.unlinkSync(saved); fs.renameSync(saved + '-owned', saved);
});
test('export writes one portable capture that reads at a new path without the source project', () => {
	const exports = path.join(root, 'exports'), out = path.join(exports, 'portable capture');
	fs.mkdirSync(exports);
	const result = invoke('export', '--id', id, '--out', out, '--include-console');
	assert.strictEqual(result.status, 0, result.stderr); assert.strictEqual(result.stderr, '');
	assert.deepStrictEqual(JSON.parse(result.stdout), { success: true, id, exportPath: fs.realpathSync(out), includesConsole: true });
	assert.deepStrictEqual(fs.readdirSync(exports), ['portable capture']);
	const files = fs.readdirSync(out, { recursive: true }).map(file => file.split(path.sep).join('/')).sort();
	const layout = 'Library/UnityCursorToolkit/ProfilerSessions/saved/';
	assert.deepStrictEqual(files.filter(file => file.endsWith('.json')), [layout + id + '.console.json', layout + id + '.json']);
	assert(files.every(file => layout.startsWith(file + '/') || file.startsWith(layout + id)), JSON.stringify(files));
	const moved = path.join(root, 'moved', 'other machine');
	fs.mkdirSync(path.dirname(moved)); fs.renameSync(out, moved);
	fs.renameSync(project, project + '-closed');
	try {
		const exported = fs.readdirSync(path.join(moved, layout)).map(file => fs.readFileSync(path.join(moved, layout, file), 'utf8')).join('');
		assert(!exported.includes('historical/path') && !exported.includes(JSON.stringify(root).slice(1, -1)));
		const read = run('read', '--project', moved, '--id', id);
		assert.strictEqual(read.status, 0, read.stderr);
		assert.deepStrictEqual(JSON.parse(read.stdout).session, { ...session, sessionPath: '', consoleTranscriptPath: '' });
		const transcriptRead = run('console', '--project', moved, '--id', id);
		assert.strictEqual(transcriptRead.status, 0, transcriptRead.stderr);
		assert.deepStrictEqual(JSON.parse(transcriptRead.stdout).consoleTranscript, { ...transcript, transcriptPath: '' });
		assert.deepStrictEqual(JSON.parse(run('list', '--project', moved).stdout).sessions.map(row => row.id), [id]);
		assert.strictEqual(run('compare', '--project', moved, '--id', id, '--other-id', id).status, 0);
	} finally { fs.renameSync(project + '-closed', project); }
	const profilerOnly = path.join(exports, 'profiler only');
	assert.strictEqual(invoke('export', '--id', id, '--out', profilerOnly).status, 0);
	assert.strictEqual(run('read', '--project', profilerOnly, '--id', id).status, 0);
	failure(run('console', '--project', profilerOnly, '--id', id), 'not_found');
	assert.strictEqual(fs.readFileSync(sessionFile, 'utf8'), JSON.stringify(session));
	assert.strictEqual(fs.readFileSync(transcriptFile, 'utf8'), JSON.stringify(transcript));
});
test('export rejects unsafe destinations and incomplete captures without partial output', () => {
	const exports = path.join(root, 'rejected exports'), out = path.join(exports, 'capture');
	fs.mkdirSync(exports);
	const existing = path.join(exports, 'existing');
	fs.mkdirSync(existing); fs.writeFileSync(path.join(existing, 'user.txt'), 'preserve');
	failure(invoke('export', '--id', id, '--out', existing), 'output_exists');
	assert.deepStrictEqual(fs.readdirSync(existing), ['user.txt']);
	failure(invoke('export', '--id', id, '--out', path.join(root, 'missing parent', 'capture')), 'not_found');
	failure(invoke('export', '--id', id, '--out', path.join(saved, 'nested.json')), 'unsafe_path');
	failure(invoke('export', '--id', 'missing', '--out', out), 'not_found');
	for (const args of [['--id', id], ['--id', id, '--out', out, '--scope', 'temp'],
		['--id', '--include-console', id, '--out', out],
		['--id', id, '--out', out, '--include-console', '--include-console'], ['--out', out]]) {
		failure(invoke('export', ...args), 'invalid_arguments');
	}
	failure(invoke('read', '--id', id, '--include-console'), 'invalid_arguments');
	const cases = [
		['not_found', () => fs.unlinkSync(transcriptFile)],
		['invalid_artifact', () => write(transcriptFile, { ...transcript, entryCount: 2 })],
		['invalid_artifact', () => write(sessionFile, { ...session, metrics: [{ ...session.metrics[0], count: 2 }] })],
		['invalid_artifact', () => fs.writeFileSync(sessionFile, '{"id":')]
	];
	for (const [code, corrupt] of cases) {
		corrupt();
		try { failure(invoke('export', '--id', id, '--out', out, '--include-console'), code); } finally { reset(); }
		assert.deepStrictEqual(fs.readdirSync(exports), ['existing']);
	}
	assert.deepStrictEqual(fs.readdirSync(saved).sort(), [id + '.console.json', id + '.json', 'unrelated.txt']);
});
test('export refuses a folder created just before publishing', () => {
	const exports = path.join(root, 'competing exports');
	fs.mkdirSync(exports);
	const out = path.join(fs.realpathSync(exports), 'capture');
	const preload = path.join(root, 'claim-export-destination.cjs');
	fs.writeFileSync(preload, `
		const fs = require('node:fs/promises');
		const { mkdirSync } = require('node:fs');
		const out = process.argv[process.argv.indexOf('--out') + 1];
		for (const [method, outputIndex] of [['mkdir', 0], ['rename', 1]]) {
			const original = fs[method];
			fs[method] = (...args) => {
				if (args[outputIndex] === out) mkdirSync(out);
				return original(...args);
			};
		}
	`);
	const result = spawnSync(process.execPath, ['--require', preload, cli, 'export', '--project', project, '--id', id, '--out', out], {
		cwd: root, encoding: 'utf8', timeout: 5000, env: { ...process.env, NODE_OPTIONS: '' }
	});
	assert.ifError(result.error);
	failure(result, 'output_exists');
	assert.deepStrictEqual(fs.readdirSync(out), []);
	assert.deepStrictEqual(fs.readdirSync(exports), ['capture']);
});
test('help is usable without a project and repeated reads leave all source bytes unchanged', () => {
	const help = run('--help');
	assert.strictEqual(help.status, 0);
	assert.match(help.stdout, /Default scope: saved/);
	assert.strictEqual(fs.readFileSync(sessionFile, 'utf8'), JSON.stringify(session));
	assert.strictEqual(fs.readFileSync(transcriptFile, 'utf8'), JSON.stringify(transcript));
});

assert.strictEqual(path.dirname(root), fs.realpathSync(os.tmpdir()));
assert(path.basename(root).startsWith('uct-session-cli-'));
fs.rmSync(root, { recursive: true });
console.log(`\n  ${passed} passed, 0 failed, ${passed} total`);
