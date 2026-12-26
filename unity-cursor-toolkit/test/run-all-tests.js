/**
 * Run each JavaScript suite in its own process and report one verified total.
 */
const { execFile } = require('child_process');
const { availableParallelism } = require('os');
const path = require('path');

const suites = [
	'viewport-measurement-tests.js',
	'run-tests.js',
	'player-viewport-proof-tests.js',
	'simplified-context-tests.js',
	'remote-shell-tests.js',
	'session-cli-tests.js',
	'unity-test-tools-tests.js',
	'pipeline-mcp-tests.js',
	'launch-json-generator-tests.js',
	'editor-recovery-tests.js',
	'session-monitor-tests.js',
	'package-sync-tests.js',
	'unity-cli-test-adapter-tests.js',
	'mcp-test-runner-tests.js',
	'unity-test-command-tests.js',
	'pipeline-audit-tests.js',
	'coreclr-debugger-acquisition-tests.js',
	'coreclr-debug-adapter-tests.js',
	'coreclr-player-target-tests.js'
];
const SUITE_TIMEOUT_MS = 120_000;

async function main() {
	const queue = suites.entries();
	const results = [];
	async function worker() {
		for (const [index, suite] of queue) {
			results[index] = await new Promise(resolve => {
				execFile(process.execPath, [path.join(__dirname, suite)], {
					encoding: 'utf8',
					maxBuffer: 256 * 1024 * 1024,
					timeout: SUITE_TIMEOUT_MS
				}, (error, stdout, stderr) => resolve({ suite, error, stdout, stderr }));
			});
		}
	}

	// The viewport and CLI suites spawn their own children. Bound the number alive at once.
	await Promise.all(Array.from({ length: Math.min(3, availableParallelism()) }, worker));

	let total = 0;
	for (const { suite, error, stdout, stderr } of results) {
		process.stdout.write(stdout);
		process.stderr.write(stderr);
		if (error) {
			console.error(`${suite} failed (${error.signal ?? error.code})`);
			process.exitCode = 1;
			continue;
		}

		const summary = [...stdout.matchAll(/^\s*(\d+) passed, (\d+) failed, (\d+) total\s*$/gm)].at(-1);
		if (!summary || Number(summary[2]) !== 0 || Number(summary[1]) !== Number(summary[3]) || Number(summary[3]) === 0) {
			console.error(`${suite} did not report a passing, consistent test count`);
			process.exitCode = 1;
			continue;
		}
		total += Number(summary[3]);
	}

	if (!process.exitCode) process.stdout.write(`\nTests: ${total} passed, ${total} total\n`);
}

main().catch(error => {
	console.error(error);
	process.exitCode = 1;
});
