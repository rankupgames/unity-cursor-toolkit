'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

// Compare the normalized snapshots emitted by the two bridge runs and the pinned CLI run.
const files = process.argv.slice(2);
assert.equal(files.length, 3, 'Pass the legacy bridge, Unity 6 bridge, and Unity 6 CLI observations in that order.');
const [legacy, modern, cli] = files.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
assert.match(legacy.editorVersion, /^20\d{2}\./);
assert.match(modern.editorVersion, /^6000\./);
assert.equal(cli.editorVersion, modern.editorVersion);
for (const run of [legacy, modern]) {
	assert.equal(run.passed, true);
	assert.equal(run.normalEditorExit, true);
	assert.deepEqual(run.remainingOwnedProcesses, []);
	assert.equal(run.cases.find(item => item.name === 'empty-selection-refused').result.error.code, 'test_selection_empty');
	assert.equal(run.cases.find(item => item.name === 'native-cancellation-confirmed').result.workStopped, true);
	assert.equal(run.cases.find(item => item.name === 'native-deadline-confirmed-after-execution-start').result.workStopped, true);
}
assert.equal(cli.passed, true);
assert.deepEqual(cli.editorsRemaining, []);

const countFields = ['total', 'passed', 'failed', 'skipped', 'inconclusive', 'notRun'];
function assertFields(value, fields, location) {
	assert.deepEqual(Object.keys(value).sort(), [...fields].sort(), location);
}
function assertDuration(value, location) {
	assert.ok(Number.isFinite(value) && value >= 0, location);
}
function checkSnapshot(snapshot, editorVersion, backend, status, mode, leafStatus, message, errorCode) {
	const fields = ['success', 'backend', 'runId', 'status', 'editorVersion', 'mode', 'selection', 'tests', 'summary'];
	if (errorCode) fields.push('error');
	assertFields(snapshot, fields, 'UnityTestSnapshot');
	assert.equal(snapshot.backend, backend);
	assert.equal(snapshot.editorVersion, editorVersion);
	assert.match(snapshot.runId, backend === 'cli' ? /^cli-[a-f0-9]{32}$/ : /^[a-f0-9]{32}$/);
	assert.equal(snapshot.success, status === 'completed');
	assert.equal(snapshot.status, status);
	assert.equal(snapshot.mode, mode);
	assert.equal(snapshot.tests.length, 1);
	const [test] = snapshot.tests;
	assertFields(test, ['id', 'fullName', 'status', 'durationMs', 'message', 'stackTrace'], 'UnityTestCase');
	assert.ok(typeof test.id === 'string' && test.id.length > 0);
	assert.ok(typeof test.fullName === 'string' && test.fullName.length > 0);
	assert.deepEqual(snapshot.selection, [test.fullName]);
	assert.equal(test.status, leafStatus);
	assert.equal(test.message, message);
	assert.equal(typeof test.stackTrace, 'string');
	assert.equal(Boolean(test.stackTrace), leafStatus === 'failed' || (leafStatus === 'inconclusive' && backend === 'bridge'));
	if (leafStatus === 'failed') assert.ok(test.stackTrace.includes(test.fullName));
	assertDuration(test.durationMs, 'UnityTestCase.durationMs');
	assertFields(snapshot.summary, [...countFields, 'durationMs'], 'UnityTestSummary');
	const expectedCounts = countFields.map(field => Number(field === 'total' || field === leafStatus));
	assert.deepEqual(countFields.map(field => snapshot.summary[field]), expectedCounts);
	assertDuration(snapshot.summary.durationMs, 'UnityTestSummary.durationMs');
	if (errorCode) {
		const errorFields = ['code', 'message', 'recovery'];
		if (backend === 'cli') errorFields.push('nativeCode', 'exitCode');
		assertFields(snapshot.error, errorFields, 'UnityTestError');
		assert.equal(snapshot.error.code, errorCode);
		assert.ok(typeof snapshot.error.message === 'string' && snapshot.error.message.length > 0);
		assert.ok(typeof snapshot.error.recovery === 'string' && snapshot.error.recovery.length > 0);
		if (backend === 'cli') {
			assert.equal(snapshot.error.nativeCode, 'TESTS_FAILED');
			assert.equal(snapshot.error.exitCode, 8);
		}
	}
	return { selection: snapshot.selection, leafStatus: test.status, message: test.message, counts: expectedCounts };
}

const cases = [
	['literal-metacharacter-name', 'EditMode', 'passed', ''],
	['failure-stack', 'EditMode', 'failed', 'UCT_EXPECTED_FAILURE_STACK'],
	['skipped-mapping', 'EditMode', 'skipped', 'UCT_EXPECTED_SKIP'],
	['inconclusive-mapping', 'EditMode', 'inconclusive', 'UCT_EXPECTED_INCONCLUSIVE'],
	['play-reload-and-heartbeat', 'PlayMode', 'passed', '']
].map(([name, mode, leafStatus, message]) => {
	const bridgeStatus = leafStatus === 'failed' ? 'failed' : 'completed';
	const bridgeCode = bridgeStatus === 'failed' ? 'test_runner_failed' : undefined;
	const cliStatus = leafStatus === 'inconclusive' ? 'failed' : bridgeStatus;
	const cliCode = cliStatus === 'failed' ? 'tests_failed' : undefined;
	const snapshots = [legacy, modern].map(run => run.cases.find(item => item.name === name).result);
	const cliObservation = cli.cases.find(item => item.name === name);
	assert.deepEqual(cliObservation.editorsRemaining, []);
	assert.equal(new Set([...snapshots, cliObservation.cli].map(snapshot => snapshot.runId)).size, 3);
	const [older, newer] = snapshots.map((snapshot, index) => checkSnapshot(snapshot, [legacy.editorVersion, modern.editorVersion][index],
		'bridge', bridgeStatus, mode, leafStatus, message, bridgeCode));
	assert.deepEqual(older, newer, name);
	assert.deepEqual(newer, checkSnapshot(cliObservation.cli, modern.editorVersion, 'cli', cliStatus, mode, leafStatus, message, cliCode), name);
	return { name, mode, selection: older.selection, leafStatus, bridgeStatus, cliStatus,
		...(bridgeCode ? { bridgeCode } : {}), ...(cliCode ? { cliCode } : {}) };
});

process.stdout.write(JSON.stringify({
	legacyEditor: legacy.editorVersion,
	unity6Editor: modern.editorVersion,
	bridgeCases: { legacy: legacy.cases.length, unity6: modern.cases.length },
	cliCases: cli.cases.length,
	comparedCases: cases,
	remainingOwnedEditors: 0
}, null, 2) + '\n');
