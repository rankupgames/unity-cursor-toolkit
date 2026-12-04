// Build a Windows Player from a fresh owned project, then cancel a second fresh build while BuildPipeline runs.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawnSync } = require('child_process');
const { installFresh, removeFresh, userState } = require('./capture-baseline');
const { UnityCliAdapter } = require('../../unity-cursor-toolkit/out/core/unityCliAdapter');
const expectedSha256 = '3010efdd511df0ca631ba3d51e720afd0cfb19d6446bbf6fd38db39d78cfef6d';
const editorVersion = '6000.3.28f1';
const repo = path.resolve(__dirname, '../..');
const fail = message => { throw new Error(message); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const probeSource = `using System;
using System.IO;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEngine;

public static class BuildProbe
{
    public static void Build()
    {
        var args = Environment.GetCommandLineArgs();
        var output = args[Array.IndexOf(args, "-buildOutput") + 1];
        var target = (BuildTarget)Enum.Parse(typeof(BuildTarget), args[Array.IndexOf(args, "-buildTarget") + 1]);
        EditorSceneManager.SaveScene(EditorSceneManager.NewScene(NewSceneSetup.DefaultGameObjects), "Assets/BuildProbe.unity");
        Directory.CreateDirectory(Path.GetDirectoryName(output));
        Debug.Log("UCT_BUILD_BEGIN");
        var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions { scenes = new[] { "Assets/BuildProbe.unity" }, locationPathName = output, target = target, options = BuildOptions.Development });
        Debug.Log("UCT_BUILD_RESULT " + report.summary.result + " bytes=" + report.summary.totalSize);
        EditorApplication.Exit(report.summary.result == BuildResult.Succeeded ? 0 : 1);
    }
}
`;
// First-seen log markers; the Bee lines show the Player build graph running.
const markers = { probeBegin: /UCT_BUILD_BEGIN/, buildPlayerStart: /BuildPlayer: start building target/, playerBuildProgress: /DisplayProgressbar: .*Player Build/, beeStep: /^\[\s*\d+\/\d+\s/, buildFinished: /Build Finished, Result/, probeResult: /UCT_BUILD_RESULT/ };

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
        const editor = (inventory.ok && Array.isArray(inventory.data) ? inventory.data : fail('editor_inventory_failed')).filter(row => row.version === editorVersion);
        if (editor.length !== 1 || !fs.statSync(editor[0].location).isFile()) fail('editor_precondition_differs');
        // `editors module list` omits the host Mono player, so check the bundled playback engine instead.
        const windowsModule = fs.existsSync(path.join(path.dirname(editor[0].location), 'Data/PlaybackEngines/windowsstandalonesupport')) ? 'bundled' : fail('windows_module_precondition_differs');
        const executable = editor[0].location;

        const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-cli-build-'));
        const token = path.basename(projects);
        const logs = path.join(projects, 'logs');
        fs.mkdirSync(logs);
        const roots = [[path.dirname(executable), '<editor:' + editorVersion + '>'], [projects, '<projects>'], [installed.directory, '<isolated-cli>'], [repo, '<repo>'], [os.tmpdir(), '<temp>'], [process.env.USERPROFILE, '<user>']];
        const scrub = text => {
            for (const [root, label] of roots) if (root) text = text.replaceAll(root, label).replaceAll(root.replaceAll('\\', '\\\\'), label).replaceAll(root.replaceAll('\\', '/'), label);
            for (const [input, label] of [[process.env.USERNAME, '<os-user>'], [process.env.COMPUTERNAME, '<host>']]) if (input) text = text.replaceAll(input, label);
            return text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
                .replace(/^.*(?:licensing|Session[ -]?Id|Correlation[ -]?Id|Machine[ -]?Id|access[ -]?token|bearer|license[ -]?(?:serial|key|id)|hardware[ -]?id|user[ -]?id|account[ -]?id).*$/gim, '<redacted credential or identity log line>')
                .replace(/^\s*(?:(?:Id|Product|Type|Expiration):.*|[A-Za-z0-9+\/=_-]{32,}\s*)$/gm, '<redacted credential or identity log line>');
        };
        const project = name => {
            const directory = path.join(projects, name);
            fs.mkdirSync(path.join(directory, 'Assets/Editor'), { recursive: true });
            fs.writeFileSync(path.join(directory, 'Assets/Editor/BuildProbe.cs'), probeSource);
            fs.mkdirSync(path.join(directory, 'ProjectSettings'));
            fs.writeFileSync(path.join(directory, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + editorVersion + '\n');
            fs.mkdirSync(path.join(directory, 'Packages'));
            // An unreachable registry makes any non-local package resolution fail instead of downloading.
            fs.writeFileSync(path.join(directory, 'Packages/manifest.json'), JSON.stringify({ registry: 'http://127.0.0.1:9', dependencies: { 'com.unity.modules.imgui': '1.0.0', 'com.unity.modules.jsonserialize': '1.0.0' } }, null, 2));
            return directory;
        };
        // Every process, flagged when its command line names the owned directory.
        const processes = () => new Promise((resolve, reject) => {
            const script = "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object { @{ pid = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; created = $_.CreationDate.ToUniversalTime().ToString('o'); owned =[bool]($_.CommandLine -and $_.CommandLine.Contains($env:UCT_BUILD_TOKEN)) } })";
            execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: { ...env, UCT_BUILD_TOKEN: token } }, (error, stdout) => error ? reject(new Error('process_query_failed')) : resolve(JSON.parse(stdout).filter(item => item.pid !== process.pid)));
        });
        const userEditors = async () => (await processes()).filter(item => item.name === 'Unity.exe' && !item.owned).map(item => item.pid).sort();
        const unrelatedBefore = await userEditors();
        if ((await processes()).some(item => item.owned)) fail('owned_directory_already_in_use');
        const listing = directory => {
            const files = {};
            const walk = current => { for (const entry of fs.readdirSync(current, { withFileTypes: true })) { const full = path.join(current, entry.name); if (entry.isDirectory()) walk(full); else files[path.relative(directory, full).replaceAll('\\', '/')] = fs.statSync(full).size; } };
            if (fs.existsSync(directory)) walk(directory);
            return files;
        };

        const build = async (name, cancelWhen) => {
            const directory = project(name);
            const output = path.join(projects, 'out-' + name);
            const log = path.join(logs, name + '.log');
            if (fs.existsSync(output)) fail('output_not_fresh');
            const controller = new AbortController();
            const seen = {}, observed = new Map();
            let polling = true, trigger;
            const start = Date.now();
            const watch = (async () => {
                while (polling) {
                    const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
                    for (const [key, pattern] of Object.entries(markers)) if (seen[key] === undefined && text.split(/\r?\n/).some(line => pattern.test(line))) seen[key] = Date.now() - start;
                    if (seen.outputEntry === undefined && fs.existsSync(output) && fs.readdirSync(output).length) seen.outputEntry = Date.now() - start;
                    if (!trigger && cancelWhen) {
                        trigger = cancelWhen(seen, Date.now() - start);
                        if (trigger && !trigger.startsWith('missed')) { seen.cancelRequested = Date.now() - start; controller.abort(); }
                    }
                    await wait(50);
                }
            })();
            const poll = (async () => {
                while (polling) {
                    // Owned processes and their descendants, keyed by PID.
                    try {
                        const rows = await processes();
                        // Windows keeps stale parent PIDs, so a descendant must also start after this build and after its parent.
                        const created = new Map(rows.map(item => [item.pid, Date.parse(item.created)]));
                        const tree = new Set(rows.filter(item => item.owned).map(item => item.pid));
                        for (let grown = true; grown;) { grown = false; for (const item of rows) if (!tree.has(item.pid) && tree.has(item.parent) && created.get(item.pid) >= start - 1000 && created.get(item.pid) >= created.get(item.parent)) { tree.add(item.pid); grown = true; } }
                        for (const item of rows) if (tree.has(item.pid)) observed.set(item.pid, item.name);
                    } catch { /* A failed snapshot is retried; the final check below is authoritative. */ }
                    await wait(100);
                }
            })();
            const result = await cli.invoke('build', [directory, '--target', 'StandaloneWindows64', '--execute-method', 'BuildProbe.Build', '--output-path', path.join(output, 'Proof.exe'), '--log-file', log, '--timeout', '840', '--allow-dirty-build', '--no-provenance', '--no-accelerator'], { timeoutMs: 900000, signal: controller.signal, readOnly: false })
                .finally(() => { polling = false; });
            await Promise.all([watch, poll]);
            const durationMs = Date.now() - start;
            // Settle, then confirm no observed owned or descendant process survives.
            let surviving = [];
            for (let i = 0; i < 20; i++) { const alive = new Set((await processes()).map(item => item.pid)); surviving = [...observed].filter(([pid]) => alive.has(pid)); if (!surviving.length) break; await wait(500); }
            let forcedEditorCleanup = false;
            for (const [pid, processName] of surviving) if (processName === 'Unity.exe') {
                // Agent-owned batch Editor only; the adapter cancellation path must have failed first.
                spawnSync(path.join(env.SystemRoot, 'System32/taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
                forcedEditorCleanup = true;
            }
            const logText = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
            const lastJson = result.stdout.lastIndexOf('\n{') >= 0 ? result.stdout.slice(result.stdout.lastIndexOf('\n{') + 1) : result.stdout.trimStart().startsWith('{') ? result.stdout : '';
            let envelope;
            try { envelope = JSON.parse(lastJson); } catch { envelope = undefined; }
            return {
                name, trigger, durationMs, firstSeenMs: seen, exitCode: result.exitCode, signal: result.signal,
                adapter: result.ok ? { ok: true } : { ok: false, code: result.error.code, nativeCode: result.error.nativeCode, terminationReason: result.error.terminationReason },
                stdoutCharacters: result.stdout.length, stderrCharacters: result.stderr.length, stdoutEndsWithEnvelope: envelope !== undefined,
                envelope: envelope && { success: envelope.success, command: envelope.command, errors: JSON.parse(scrub(JSON.stringify(envelope.errors || []))) },
                stderrExcerpt: scrub(result.stderr).slice(0, 1000),
                logMarkers: scrub(logText).split(/\r?\n/).filter(line => Object.values(markers).slice(0, 3).concat(markers.buildFinished, markers.probeResult, /Exiting batchmode|Application will terminate|Error building Player|Build was canceled/i).some(pattern => pattern.test(line))).slice(0, 30),
                logEndsWithBuildResult: markers.probeResult.test(logText),
                output: listing(output), outputDirectoryExists: fs.existsSync(output),
                lockfileRemains: fs.existsSync(path.join(directory, 'Temp/UnityLockfile')),
                observedProcessNames: [...new Set(observed.values())].sort(), survivingProcessNames: surviving.map(([, processName]) => processName), forcedEditorCleanup
            };
        };

        const clean = await build('clean');
        if (clean.exitCode !== 0 || !clean.output['Proof.exe']) fail('clean_build_failed');
        // Cancel inside BuildPipeline: on the first Player output entry, or halfway through the clean Player build phase.
        const halfway = Math.round((clean.firstSeenMs.buildFinished - clean.firstSeenMs.buildPlayerStart) / 2);
        const interrupted = await build('interrupted', (seen, elapsed) => seen.buildFinished !== undefined ? 'missed: build finished before cancel'
            : seen.outputEntry !== undefined && seen.buildPlayerStart !== undefined ? 'first output entry after BuildPlayer start'
            : seen.buildPlayerStart !== undefined && elapsed - seen.buildPlayerStart >= halfway ? 'half clean BuildPlayer phase (' + halfway + ' ms)' : undefined);
        const cleanFiles = Object.keys(clean.output);
        const interruptedFiles = Object.keys(interrupted.output);
        const comparison = {
            cleanFiles: cleanFiles.length, cleanBytes: Object.values(clean.output).reduce((sum, size) => sum + size, 0),
            interruptedFiles: interruptedFiles.length, interruptedBytes: Object.values(interrupted.output).reduce((sum, size) => sum + size, 0),
            interruptedSubsetOfClean: interruptedFiles.every(file => file in clean.output),
            interruptedMatchesClean: interruptedFiles.length === cleanFiles.length && interruptedFiles.every(file => clean.output[file] === interrupted.output[file]),
            missingFromInterrupted: cleanFiles.filter(file => !(file in interrupted.output)).slice(0, 20),
            sizeDiffers: interruptedFiles.filter(file => file in clean.output && clean.output[file] !== interrupted.output[file]).slice(0, 20)
        };
        const unrelatedAfter = await userEditors();
        if (JSON.stringify(userState()) !== JSON.stringify(stateBefore)) fail('profile_state_changed');
        const compact = record => ({ ...record, output: undefined, outputTopLevel: [...new Set(Object.keys(record.output).map(file => file.split('/')[0]))].sort() });
        const capture = {
            capturedAt: new Date().toISOString(), cliVersion: version.data.version, platform: 'windows-x64', binarySha256: expectedSha256, release: installed.release,
            preconditions: { selectedEditor: editorVersion, architecture: editor[0].architecture, windowsStandaloneSupport: windowsModule, projectManifestRegistry: 'unreachable loopback; built-in modules only', probe: 'generated owned BuildProbe.Build saves a default scene, then calls BuildPipeline.BuildPlayer with BuildOptions.Development; no artificial delay', cancellation: 'UnityCliAdapter AbortSignal; taskkill /T /F of the owned CLI tree' },
            redactions: ['repository, user, temp and owned project roots', 'selected Editor root', 'isolated CLI directory', 'OS-user/host identifiers', 'credential/identity log lines', 'stdout stored as length and final envelope only'],
            isolation: { profileRegularFilesUnchanged: true, unrelatedUnityEditorPidsUnchanged: JSON.stringify(unrelatedBefore) === JSON.stringify(unrelatedAfter), unrelatedUnityEditorCount: unrelatedBefore.length, accountStore: 'Not inspected; doctor and auth status not run.', projects: 'Owned synthetic projects, Player outputs and logs retained in an owned temporary directory' },
            clean: compact(clean), interrupted: compact(interrupted), comparison
        };
        const destination = path.join(__dirname, 'captures', capture.capturedAt.slice(0, 10) + '-cli-1.0.0-beta.12-windows-x64-build-interruption.json');
        fs.writeFileSync(destination, JSON.stringify(capture, null, 2) + '\n', { flag: 'wx' });
        console.log(JSON.stringify({ projects, clean: { exitCode: clean.exitCode, durationMs: clean.durationMs, firstSeenMs: clean.firstSeenMs, surviving: clean.survivingProcessNames }, interrupted: { trigger: interrupted.trigger, exitCode: interrupted.exitCode, adapter: interrupted.adapter, firstSeenMs: interrupted.firstSeenMs, surviving: interrupted.survivingProcessNames, forced: interrupted.forcedEditorCleanup, lockfileRemains: interrupted.lockfileRemains }, comparison, unrelatedUnchanged: capture.isolation.unrelatedUnityEditorPidsUnchanged }));
        if (clean.survivingProcessNames.length || interrupted.survivingProcessNames.length || interrupted.forcedEditorCleanup) process.exitCode = 1;
    } finally { removeFresh(installed.directory); }
}
main().catch(error => { console.error(error.message && /^[A-Za-z0-9_ ]+$/.test(error.message) ? error.message : 'build_interruption_capture_failed: ' + String(error.message).replace(/[A-Za-z]:[\\/][^\r\n]*/g, '<private-path>')); process.exitCode = 1; });
