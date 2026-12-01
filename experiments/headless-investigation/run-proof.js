/** Reproduce the bounded static-field investigation in an owned Unity project. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const commandName = 'editor.investigate.static_inventory';
const packageName = 'com.rankupgames.unity-cursor-toolkit';
const newtonsoftName = 'com.unity.nuget.newtonsoft-json';

function powershell(script, env) {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, ...env }
    }).trim();
}

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

async function main() {
    assert.equal(process.platform, 'win32', 'The proof uses Windows Editor and process metadata.');
    assert.equal(process.argv.length, 4, 'Pass the Unity 6 executable and cached Newtonsoft 3.2.2 package directory.');
    const [unityPath, newtonsoft] = process.argv.slice(2).map(file => fs.realpathSync(file));
    const productVersion = powershell(
        '$ErrorActionPreference="Stop"; (Get-Item -LiteralPath $env:UCT_INVESTIGATION_EDITOR).VersionInfo.ProductVersion',
        { UCT_INVESTIGATION_EDITOR: unityPath }
    );
    const [, editorVersion, editorRevision] = /^(6000\.\d+\.\d+f\d+)_([0-9a-f]+)$/.exec(productVersion) ?? [];
    assert.ok(editorVersion && editorRevision, 'Select an exact Unity 6 final Editor executable.');
    const cachedPackage = JSON.parse(fs.readFileSync(path.join(newtonsoft, 'package.json'), 'utf8'));
    assert.equal(cachedPackage.name, newtonsoftName);
    assert.equal(cachedPackage.version, '3.2.2');
    const builtin = path.join(path.dirname(unityPath), 'Data/Resources/PackageManager/BuiltInPackages');
    const dependencies = Object.fromEntries(fs.readdirSync(builtin, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.startsWith('com.unity.modules.'))
        .map(({ name }) => {
            const manifest = JSON.parse(fs.readFileSync(path.join(builtin, name, 'package.json'), 'utf8'));
            return [manifest.name, manifest.version];
        }));
    assert.ok(dependencies['com.unity.modules.jsonserialize'], 'The JSON module is required.');
    const { runBatchmodeGameCommand } = require(path.join(root, 'unity-cursor-toolkit/out/mcp/gameCommandBatchmode'));
    const proof = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-headless-investigation-'));
    const project = path.join(proof, 'project');
    const packages = path.join(project, 'Packages');
    fs.mkdirSync(path.join(project, 'Assets/Editor'), { recursive: true });
    fs.mkdirSync(path.join(project, 'ProjectSettings'));
    fs.mkdirSync(packages);
    fs.copyFileSync(path.join(__dirname, 'StaticInventoryCommand.cs'), path.join(project, 'Assets/Editor/StaticInventoryCommand.cs'));
    fs.cpSync(path.join(root, 'Packages', packageName), path.join(packages, packageName), { recursive: true });
    fs.cpSync(newtonsoft, path.join(packages, newtonsoftName), { recursive: true });
    writeJson(path.join(packages, 'manifest.json'), { dependencies });
    fs.writeFileSync(path.join(project, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + editorVersion + '\n'
        + 'm_EditorVersionWithRevision: ' + editorVersion + ' (' + editorRevision + ')\n');
    process.env.UNITY_CURSOR_TOOLKIT_PROJECT_PATH = project;
    console.log('Evidence: ' + proof);

    const cases = [];
    const run = { editorVersion, editorRevision, platform: 'Windows', architecture: process.arch, commandName };
    let currentCase = null;
    let fieldCount;
    try {
        const first = await runCase('inventory', 'scan', 'succeeded', 300000);
        await runCase('invalid-input', 'reject', 'failed', 120000);
        await runCase('oversized-result', 'oversized', 'failed', 120000);
        await runCase('timeout', 'hold', 'timed_out', 90000);
        await runCase('cancel', 'hold', 'cancelled', 120000);
        const repeated = await runCase('repeat', 'scan', 'succeeded', 120000);
        currentCase = null;
        assert.deepEqual(repeated, first, 'The same input must reproduce the field metadata after interrupted runs.');
        fieldCount = first.length;
    } catch (error) {
        writeJson(path.join(proof, 'observation.json'), {
            passed: false, observedAt: new Date().toISOString(), ...run, failedCase: currentCase, error: error.message, cases
        });
        throw error;
    }
    writeJson(path.join(proof, 'observation.json'), {
        passed: true, observedAt: new Date().toISOString(), ...run, fieldCount, reproducibleInventory: true, cases
    });

    async function runCase(name, mode, expected, timeoutMs) {
        currentCase = name;
        const evidence = path.join(proof, name);
        fs.mkdirSync(evidence);
        const marker = path.join(evidence, 'command-started.txt');
        process.env.UCT_INVESTIGATION_MARKER = marker;
        const request = { action: 'run', host: 'editorBatchmode', commandName, args: { mode }, timeoutMs };
        writeJson(path.join(evidence, 'request.json'), { ...request, editorVersion, editorRevision });
        const controller = new AbortController();
        const cancelTimer = expected === 'cancelled' ? setInterval(() => {
            if (fs.existsSync(marker)) controller.abort();
        }, 100) : undefined;
        const startedAt = Date.now();
        const outcome = await runBatchmodeGameCommand({ ...request, unityPath }, controller.signal)
            .finally(() => { clearInterval(cancelTimer); });
        const elapsedMs = Date.now() - startedAt;
        const result = outcome.result;
        if (result !== undefined) writeJson(path.join(evidence, 'command-result.json'), result);
        const fields = result?.result?.data?.fields;
        if (Array.isArray(fields)) writeJson(path.join(evidence, 'static-fields.json'), fields);
        const recordedLog = fs.existsSync(outcome.plan.logPath);
        const resultBytes = fs.existsSync(outcome.plan.resultPath) ? fs.statSync(outcome.plan.resultPath).size : 0;
        const processCount = powershell(
            '$ErrorActionPreference="Stop"; $target=$env:UCT_INVESTIGATION_PROJECT; @(Get-CimInstance Win32_Process | Where-Object { $_.Name -in "Unity.exe","UnityPackageManager.exe" -and $_.CommandLine -and $_.CommandLine.Replace("\\","/").Contains($target) }).Count',
            { UCT_INVESTIGATION_PROJECT: project.replaceAll('\\', '/') }
        );
        assert.match(processCount, /^\d+$/, 'Owned process count could not be verified.');
        const remaining = Number(processCount);
        const planDirectory = path.dirname(outcome.plan.argsPath);
        const artifactDirectory = remaining === 0 ? 'unity' : planDirectory;
        if (remaining === 0) {
            assert.equal(path.dirname(planDirectory), fs.realpathSync(os.tmpdir()));
            assert.ok(path.basename(planDirectory).startsWith('uct-batch-'));
            assert.equal(fs.realpathSync(planDirectory), planDirectory);
            assert.equal(fs.realpathSync(evidence), evidence);
            assert.equal(path.dirname(evidence), proof);
            fs.renameSync(planDirectory, path.join(evidence, artifactDirectory));
        }
        const status = outcome.terminationReason ?? (outcome.success ? 'succeeded' : 'failed');
        const observedVersion = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : null;
        const observation = {
            name, mode, timeoutMs, status, exitCode: outcome.exitCode, signal: outcome.signal, elapsedMs,
            observedVersion, recordedLog, resultBytes, remainingOwnedProcesses: remaining, nativeStatus: result?.status ?? null
        };
        writeJson(path.join(evidence, 'outcome.json'), {
            ...observation, error: outcome.error,
            files: {
                log: path.join(artifactDirectory, path.basename(outcome.plan.logPath)),
                result: resultBytes ? path.join(artifactDirectory, path.basename(outcome.plan.resultPath)) : null
            }
        });
        console.log(JSON.stringify(observation));
        assert.equal(status, expected);
        assert.equal(observedVersion, editorVersion, 'The exact Editor must enter the command before completion.');
        assert.ok(recordedLog);
        assert.equal(remaining, 0);
        if (expected === 'succeeded') {
            assert.equal(outcome.exitCode, 0);
            assert.equal(result.status, 'Succeeded');
            assert.equal(result.result.data.truncated, false);
            assert.deepEqual(result.result.data.errors, []);
            assert.ok(fields.some(field => field.type === 'HeadlessStaticInventoryCommand' && field.field === 'InvestigationSentinel'));
        } else if (mode === 'oversized') {
            assert.equal(outcome.exitCode, 0);
            assert.equal(result, undefined);
            assert.match(outcome.error, /result exceeds 8 MiB/);
            assert.ok(resultBytes > 8 * 1024 * 1024);
        } else if (expected === 'failed') {
            assert.equal(outcome.exitCode, 1);
            assert.equal(result.status, 'Failed');
            assert.equal(result.result.message, 'Choose the scan or hold mode.');
        } else {
            assert.ok(outcome.exitCode !== null || outcome.signal !== null);
            assert.match(outcome.error, /owned process tree was terminated/);
        }
        cases.push(observation);
        return fields;
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
