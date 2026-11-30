// Hold an owned project's Unity lock with an agent-owned batch Editor, then capture the toolkit preflight and pinned CLI test result.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { installFresh, removeFresh, userState } = require('./capture-baseline');
const { UnityCliAdapter } = require('../../unity-cursor-toolkit/out/core/unityCliAdapter');
const { UnityCliTestAdapter } = require('../../unity-cursor-toolkit/out/core/unityCliTestAdapter');
const expectedSha256 = '3010efdd511df0ca631ba3d51e720afd0cfb19d6446bbf6fd38db39d78cfef6d';
const editorVersion = '6000.3.28f1';
const repo = path.resolve(__dirname, '../..');
const fail = message => { throw new Error(message); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const holderSource = `using System.Diagnostics;
using System.IO;
using System.Threading;
using UnityEditor;

public static class LockHolder
{
    // Bounded: exits normally on the release marker, or with code 3 after five minutes.
    public static void Hold()
    {
        File.WriteAllText("Temp/uct-lock-ready.txt", Process.GetCurrentProcess().Id.ToString());
        var clock = Stopwatch.StartNew();
        while (!File.Exists("Temp/uct-lock-release.txt") && clock.Elapsed.TotalSeconds < 300) Thread.Sleep(250);
        var released = File.Exists("Temp/uct-lock-release.txt");
        UnityEngine.Debug.Log("UCT_LOCK_HOLDER_EXIT released=" + released);
        EditorApplication.Exit(released ? 0 : 3);
    }
}
`;

async function main() {
    const installed = await installFresh();
    try {
        if (installed.release.installation.binarySha256 !== expectedSha256 || crypto.createHash('sha256').update(fs.readFileSync(installed.cli)).digest('hex') !== expectedSha256) fail('pinned_checksum_mismatch');
        const env = { ...process.env, UNITY_INSTALL_MISSING_TOOLS: '0' };
        for (const name of ['UNITY_NO_UPDATE_CHECK', 'UNITY_NO_CRASH_REPORT', 'UNITY_NO_CONSENT_PROMPT', 'UNITY_NO_EDITOR_IDENTITY_SERVER', 'UNITY_NO_AUTH_BROKER']) env[name] = '1';
        for (const name of ['UNITY_SERVICE_ACCOUNT_ID', 'UNITY_SERVICE_ACCOUNT_SECRET', 'UNITY_EDITOR_VERSION']) delete env[name];
        const stateBefore = userState();
        const cli = new UnityCliAdapter(installed.cli, env);
        const version = await cli.probe({ timeoutMs: 30000 });
        if (!version.ok) fail('pinned_version_mismatch');
        const inventory = await cli.invoke('editors', ['-i'], { timeoutMs: 30000, readOnly: false });
        const editors = inventory.ok && Array.isArray(inventory.data) ? inventory.data : fail('editor_inventory_failed');
        const editor = editors.filter(row => row.version === editorVersion);
        if (editor.length !== 1 || !fs.statSync(editor[0].location).isFile()) fail('editor_precondition_differs');
        const executable = editor[0].location;

        const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-cli-locked-'));
        const token = path.basename(projects);
        const project = path.join(projects, editorVersion);
        const logs = path.join(projects, 'logs');
        const roots = [[path.dirname(executable), '<editor:' + editorVersion + '>'], [projects, '<projects>'], [installed.directory, '<isolated-cli>'], [repo, '<repo>'], [os.tmpdir(), '<temp>'], [process.env.USERPROFILE, '<user>']];
        const scrub = text => {
            for (const [root, label] of roots) if (root) text = text.replaceAll(root, label).replaceAll(root.replaceAll('\\', '\\\\'), label).replaceAll(root.replaceAll('\\', '/'), label);
            for (const [input, label] of [[process.env.USERNAME, '<os-user>'], [process.env.COMPUTERNAME, '<host>']]) if (input) text = text.replaceAll(input, label);
            return text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
                .replace(/^.*(?:licensing|Session[ -]?Id|Correlation[ -]?Id|Machine[ -]?Id|access[ -]?token|bearer|license[ -]?(?:serial|key|id)|hardware[ -]?id|user[ -]?id|account[ -]?id).*$/gim, '<redacted credential or identity log line>')
                .replace(/^\s*(?:(?:Id|Product|Type|Expiration):.*|[A-Za-z0-9+\/=_-]{32,}\s*)$/gm, '<redacted credential or identity log line>');
        };
        fs.cpSync(path.join(__dirname, 'fixture/Assets'), path.join(project, 'Assets'), { recursive: true, filter: file => !file.endsWith('.meta') && !file.endsWith('Proof.unity') });
        fs.writeFileSync(path.join(project, 'Assets/Editor/LockHolder.cs'), holderSource);
        fs.mkdirSync(path.join(project, 'ProjectSettings'));
        fs.writeFileSync(path.join(project, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + editorVersion + '\n');
        fs.mkdirSync(path.join(project, 'Packages'));
        const builtIn = path.join(path.dirname(executable), 'Data/Resources/PackageManager/BuiltInPackages');
        const dependencies = { 'com.unity.modules.imgui': '1.0.0', 'com.unity.modules.jsonserialize': '1.0.0' };
        for (const name of ['com.unity.test-framework', 'com.unity.ext.nunit']) dependencies[name] = 'file:' + path.join(builtIn, name).replaceAll('\\', '/');
        // An unreachable registry makes any non-local package resolution fail instead of downloading.
        fs.writeFileSync(path.join(project, 'Packages/manifest.json'), JSON.stringify({ registry: 'http://127.0.0.1:9', dependencies }, null, 2));
        fs.mkdirSync(logs);

        // All processes whose command line names the owned directory, excluding this runner's shell queries.
        const owned = () => {
            const script = "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:UCT_LOCKED_TOKEN) -and $_.ProcessId -ne $PID } | ForEach-Object { @{ pid = $_.ProcessId; name = $_.Name; executable = $_.ExecutablePath; parent = $_.ParentProcessId } })";
            const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...env, UCT_LOCKED_TOKEN: token } });
            if (result.status !== 0) fail('owned_process_query_failed');
            return JSON.parse(result.stdout).filter(item => item.pid !== process.pid);
        };
        if (owned().length) fail('owned_directory_already_in_use');

        const lockfile = path.join(project, 'Temp/UnityLockfile'), ready = path.join(project, 'Temp/uct-lock-ready.txt'), release = path.join(project, 'Temp/uct-lock-release.txt');
        const holderLog = path.join(logs, 'holder.log');
        const holder = spawn(executable, ['-batchmode', '-nographics', '-projectPath', project, '-executeMethod', 'LockHolder.Hold', '-logFile', holderLog], { env, windowsHide: true, stdio: 'ignore' });
        const holderExit = new Promise(resolve => { holder.once('exit', (code, signal) => resolve({ code, signal })); holder.once('error', error => resolve({ code: null, error: error.code })); });
        let exited = null;
        void holderExit.then(result => { exited = result; });
        const identity = () => {
            const rows = owned().filter(item => item.pid === holder.pid);
            return rows.length === 1 && rows[0].name === 'Unity.exe' && path.resolve(rows[0].executable) === path.resolve(executable);
        };
        const record = { holder: {}, preflight: {}, cliTest: {} };
        try {
            const readyBy = Date.now() + 600000;
            while (!fs.existsSync(ready) && !exited && Date.now() < readyBy) await wait(1000);
            if (!fs.existsSync(ready)) fail(exited ? 'holder_exited_before_ready' : 'holder_ready_timeout');
            let readyPid = '';
            for (let i = 0; i < 20 && !readyPid; i++) { readyPid = fs.readFileSync(ready, 'utf8').trim(); if (!readyPid) await wait(100); }
            if (Number(readyPid) !== holder.pid || !identity()) fail('holder_identity_mismatch');
            let lockOpen;
            try { fs.closeSync(fs.openSync(lockfile, 'r+')); lockOpen = 'opened'; } catch (error) { lockOpen = error.code; }
            record.holder.ready = { readyMarkerPidMatchesSpawnedPid: true, executableMatchesInventory: true, lockfileExists: fs.existsSync(lockfile), lockfileOpenForWrite: lockOpen };
            if (!record.holder.ready.lockfileExists) fail('lockfile_missing_while_held');

            // Toolkit preflight: count every CLI call the test adapter attempts.
            const calls = [];
            const counted = { probe: options => { calls.push('probe'); return cli.probe(options); }, invoke: (command, args, options) => { calls.push(command); return cli.invoke(command, args, options); } };
            const before = owned().map(item => item.pid);
            const start = Date.now();
            const preflight = await new UnityCliTestAdapter(counted).runTests({ projectPath: project, mode: 'EditMode', filters: { test: 'CliEditTests.Passing' }, timeoutMs: 180000, onSelected: () => calls.push('onSelected') });
            const after = owned().map(item => item.pid);
            record.preflight = { durationMs: Date.now() - start, status: preflight.status, success: preflight.success, error: preflight.error && JSON.parse(scrub(JSON.stringify(preflight.error))), cliCalls: calls, ownedPidsBefore: before.length, ownedPidsAfter: after.length, newOwnedProcesses: after.filter(pid => !before.includes(pid)).length };
            if (preflight.error?.code !== 'project_locked' || calls.length || record.preflight.newOwnedProcesses || !identity()) fail('preflight_not_project_locked');

            // Pinned CLI on the same locked project, with the adapter's exact test arguments.
            const observed = new Map();
            let polling = true;
            const poll = (async () => { while (polling) { for (const item of owned()) if (item.pid !== holder.pid && item.name === 'Unity.exe') observed.set(item.pid, path.resolve(item.executable || '') === path.resolve(executable)); await wait(250); } })();
            const output = path.join(logs, 'locked-test.xml');
            const cliStart = Date.now();
            const result = await cli.invoke('test', [project, '--mode', 'EditMode', '--editor-version', editorVersion, '--editor-path', executable, '--architecture', String(editor[0].architecture), '--output', output, '--report-format', 'nunit', '--timeout', '150', '--filter', 'CliEditTests.Passing', '--', '-nographics'], { timeoutMs: 180000, readOnly: false })
                .finally(() => { polling = false; });
            await poll;
            // The native message names the lock owner's PID; record that it is the holder, then redact it.
            const pids = [...result.stdout.matchAll(/\(PID (\d+)\)/g)].map(match => Number(match[1]));
            const redactPid = text => scrub(text).replace(/\(PID \d+\)/g, '(PID <pid>)');
            if (result.stdout.length > 4000) fail('cli_stdout_unexpectedly_large');
            record.cliTest = {
                durationMs: Date.now() - cliStart, exitCode: result.exitCode, signal: result.signal, stdout: redactPid(result.stdout), stderr: redactPid(result.stderr).slice(0, 4000),
                messagePidsMatchHolder: pids.length > 0 && pids.every(pid => pid === holder.pid), otherEditorsStarted: observed.size, reportWritten: fs.existsSync(output), holderStillOwnsLock: identity() && fs.existsSync(lockfile),
                adapterError: result.ok ? undefined : { code: result.error.code, nativeCode: result.error.nativeCode }
            };
        } finally {
            fs.mkdirSync(path.dirname(release), { recursive: true });
            fs.writeFileSync(release, 'release');
            const exitBy = Date.now() + 120000;
            while (!exited && Date.now() < exitBy) await wait(500);
            if (!exited) {
                // Agent-owned batch instance only; the normal path above must have failed first.
                spawnSync(path.join(env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(holder.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
                record.holder.forcedTermination = true;
            }
        }
        await holderExit;
        const holderLogText = fs.existsSync(holderLog) ? scrub(fs.readFileSync(holderLog, 'utf8')) : '';
        let remaining = owned();
        for (let i = 0; i < 20 && remaining.length; i++) { await wait(500); remaining = owned(); }
        record.holder.exit = { ...exited, normal: exited.code === 0 && !record.holder.forcedTermination, logMarkers: holderLogText.split(/\r?\n/).filter(line => /UCT_LOCK_HOLDER_EXIT|another Unity instance|Exiting batchmode|Application will terminate/i.test(line)).slice(0, 20), lockfileRemainsAfterExit: fs.existsSync(lockfile) };
        record.remainingOwnedProcesses = remaining.map(item => item.name);
        if (JSON.stringify(userState()) !== JSON.stringify(stateBefore)) fail('profile_state_changed');
        const capture = {
            capturedAt: new Date().toISOString(), cliVersion: version.data.version, platform: 'windows-x64', binarySha256: expectedSha256, release: installed.release,
            preconditions: { selectedEditor: editorVersion, architecture: editor[0].architecture, projectManifestRegistry: 'unreachable loopback; built-in test packages only', holder: 'agent-owned -batchmode -nographics Editor running LockHolder.Hold from a generated owned project; exits on a release marker' },
            redactions: ['repository, user, temp and owned project roots', 'selected Editor root', 'isolated CLI directory', 'OS-user/host identifiers', 'credential/identity log lines', 'lock owner PID in the native message'],
            isolation: { profileRegularFilesUnchanged: true, accountStore: 'Not inspected; doctor and auth status not run.', projects: 'Owned synthetic project and logs retained in an owned temporary directory' },
            ...record
        };
        const destination = path.join(__dirname, 'captures', capture.capturedAt.slice(0, 10) + '-cli-1.0.0-beta.12-windows-x64-locked-project.json');
        fs.writeFileSync(destination, JSON.stringify(capture, null, 2) + '\n', { flag: 'wx' });
        console.log(JSON.stringify({ projects, preflight: record.preflight, cliTest: { exitCode: record.cliTest.exitCode, adapterError: record.cliTest.adapterError?.code, nativeCode: record.cliTest.adapterError?.nativeCode, messagePidsMatchHolder: record.cliTest.messagePidsMatchHolder, otherEditorsStarted: record.cliTest.otherEditorsStarted }, holderExit: record.holder.exit, remaining: record.remainingOwnedProcesses }));
        if (!record.holder.exit.normal || remaining.length) process.exitCode = 1;
    } finally { removeFresh(installed.directory); }
}
main().catch(error => { console.error(error.message && /^[A-Za-z0-9_ ]+$/.test(error.message) ? error.message : 'locked_capture_failed: ' + String(error.message).replace(/[A-Za-z]:[\\/][^\r\n]*/g, '<private-path>')); process.exitCode = 1; });
