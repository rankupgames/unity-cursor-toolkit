// Verify the fresh official beta.12 pin, then capture its exit codes and exact Editor selection in owned synthetic projects.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { installFresh, removeFresh, userState } = require('./capture-baseline');
const expectedSha256 = '3010efdd511df0ca631ba3d51e720afd0cfb19d6446bbf6fd38db39d78cfef6d';
const selectedEditor = '6000.3.28f1', moduleEditor = '6000.3.9f1', absentEditor = '6000.6.4f1', moduleId = 'ios';
const repo = path.resolve(__dirname, '../..');
const october8 = JSON.parse(fs.readFileSync(path.join(__dirname, 'captures/2026-10-08-cli-1.0.0-beta.12-windows-x64.json'), 'utf8'));
const helpCommands = [[], ['open'], ['build'], ['run'], ['test'], ['editors', 'module', 'list']];
const common = ['--non-interactive', '--no-log-proxy', '--no-banner'];
const fail = message => { throw new Error(message); };

async function main() {
    const installed = await installFresh();
    try {
        const bytes = fs.readFileSync(installed.cli);
        if (installed.release.installation.binarySha256 !== expectedSha256 || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) fail('pinned_checksum_mismatch');
        const env = { ...process.env, UNITY_INSTALL_MISSING_TOOLS: '0' };
        for (const name of ['UNITY_NO_UPDATE_CHECK', 'UNITY_NO_CRASH_REPORT', 'UNITY_NO_CONSENT_PROMPT', 'UNITY_NO_EDITOR_IDENTITY_SERVER', 'UNITY_NO_AUTH_BROKER']) env[name] = '1';
        for (const name of ['UNITY_SERVICE_ACCOUNT_ID', 'UNITY_SERVICE_ACCOUNT_SECRET', 'UNITY_EDITOR_VERSION']) delete env[name];
        const stateBefore = userState();
        const invoke = args => { const start = Date.now(); const result = spawnSync(installed.cli, [...args, ...common], { cwd: installed.directory, env, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }); return { ...result, durationMs: Date.now() - start }; };
        const json = (args, label) => { const result = invoke([...args, '--format', 'json']); if (result.status !== 0) fail(label); return JSON.parse(result.stdout).data; };
        if (invoke(['--version']).stdout.trim() !== '1.0.0-beta.12') fail('pinned_version_mismatch');
        const editors = json(['editors', '-i'], 'editor_inventory_failed');
        const locationOf = version => editors.find(editor => editor.version === version)?.location;
        if (!locationOf(selectedEditor) || !locationOf(moduleEditor) || locationOf(absentEditor)) fail('editor_precondition_differs');
        const moduleStatus = version => json(['editors', 'module', 'list', version], 'module_inventory_failed').find(module => module.id === moduleId)?.status;
        const modules = { [moduleEditor]: moduleStatus(moduleEditor), [selectedEditor]: moduleStatus(selectedEditor) };
        if (modules[moduleEditor] !== 'Installed' || modules[selectedEditor] === 'Installed') fail('module_precondition_differs');

        const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-cli-acceptance-'));
        const roots = [...editors.map(editor => [path.dirname(editor.location), '<editor:' + editor.version + '>']), [projects, '<projects>'], [installed.directory, '<isolated-cli>'], [repo, '<repo>'], [os.tmpdir(), '<temp>'], [process.env.USERPROFILE, '<user>']];
        const scrub = text => {
            for (const [root, label] of roots) if (root) text = text.replaceAll(root, label).replaceAll(root.replaceAll('\\', '\\\\'), label).replaceAll(root.replaceAll('\\', '/'), label);
            for (const [input, label] of [[process.env.USERNAME, '<os-user>'], [process.env.COMPUTERNAME, '<host>']]) if (input) text = text.replaceAll(input, label);
            return text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
                .replace(/^(\s*Created GICache directory at )[^\r\n]+/gim, '$1<cache>')
                .replace(/^.*(?:licensing|Session[ -]?Id|Correlation[ -]?Id|Machine[ -]?Id|access[ -]?token|bearer|license[ -]?(?:serial|key|id)|hardware[ -]?id|user[ -]?id|account[ -]?id).*$/gim, '<redacted credential or identity log line>')
                .replace(/^\s*(?:(?:Id|Product|Type|Expiration):.*|[A-Za-z0-9+\/=_-]{32,}\s*)$/gm, '<redacted credential or identity log line>');
        };
        const project = (version, withPackages) => {
            const directory = path.join(projects, version);
            fs.mkdirSync(path.join(directory, 'ProjectSettings'), { recursive: true });
            fs.writeFileSync(path.join(directory, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + version + '\n');
            fs.mkdirSync(path.join(directory, 'Packages'));
            const dependencies = { 'com.unity.modules.imgui': '1.0.0', 'com.unity.modules.jsonserialize': '1.0.0' };
            if (withPackages) {
                fs.cpSync(path.join(__dirname, 'fixture/Assets'), path.join(directory, 'Assets'), { recursive: true, filter: file => !file.endsWith('.meta') && !file.endsWith('Proof.unity') });
                const builtIn = path.join(path.dirname(locationOf(version)), 'Data/Resources/PackageManager/BuiltInPackages');
                for (const name of ['com.unity.test-framework', 'com.unity.ext.nunit']) dependencies[name] = 'file:' + path.join(builtIn, name).replaceAll('\\', '/');
            }
            // An unreachable registry makes any non-local package resolution fail instead of downloading.
            fs.writeFileSync(path.join(directory, 'Packages/manifest.json'), JSON.stringify({ registry: 'http://127.0.0.1:9', dependencies }, null, 2));
            return directory;
        };
        const missingProject = project(absentEditor, false);
        const selectedProject = project(selectedEditor, true);
        const launched = () => {
            const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'Unity.exe\'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:UCT_ACCEPTANCE_PROJECTS) } | ForEach-Object { $_.ExecutablePath }'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...env, UCT_ACCEPTANCE_PROJECTS: projects } });
            if (result.status !== 0) fail('owned_editor_query_failed');
            return result.stdout.split(/\r?\n/).filter(Boolean).map(scrub);
        };
        const record = async (name, args, launchExpected) => {
            const observedExecutables = new Set();
            const start = Date.now();
            let running = true;
            const poll = (async () => { while (running && launchExpected) { for (const executable of launched()) observedExecutables.add(executable); await new Promise(resolve => setTimeout(resolve, 500)); } })();
            const result = await new Promise(resolve => {
                const child = spawn(installed.cli, args, { cwd: installed.directory, env, windowsHide: true, timeout: 300000 });
                let stdout = '', stderr = '';
                child.stdout.on('data', chunk => { stdout += chunk; });
                child.stderr.on('data', chunk => { stderr += chunk; });
                child.on('error', error => resolve({ status: null, error, stdout, stderr }));
                child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
            }).finally(() => { running = false; });
            await poll;
            const leftover = launched();
            if (leftover.length) fail('owned_editor_remains');
            const log = args.includes('--log-file') ? args[args.indexOf('--log-file') + 1] : null;
            const editorLog = log && fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
            const output = args.includes('--output') ? args[args.indexOf('--output') + 1] : null;
            const testRun = output && fs.existsSync(output) ? fs.readFileSync(output, 'utf8').match(/<test-run [^>]*>/)?.[0] : undefined;
            return { name, args: args.map(scrub), exitCode: result.status, signal: result.signal || null, error: result.error?.code, durationMs: Date.now() - start, stdout: scrub(result.stdout), stderr: scrub(result.stderr), editorLogMarkers: scrub(editorLog).split(/\r?\n/).filter(line => /CLI_PROOF|Targeting platform|build target was unsupported/.test(line)).slice(0, 40), testRun: testRun && scrub(testRun), observedExecutables: [...observedExecutables] };
        };
        const records = [];
        records.push(await record('version', ['--version', ...common]));
        for (const command of helpCommands) {
            const args = [...command, '--help'];
            const result = await record('help ' + (command.join(' ') || 'root'), [...args, ...common]);
            const previous = october8.records.find(item => JSON.stringify(item.args) === JSON.stringify(args));
            records.push({ ...result, stdout: undefined, stdoutSha256: crypto.createHash('sha256').update(result.stdout).digest('hex'), stdoutCharacters: result.stdout.length, matchesOctober8Help: previous?.stdout === result.stdout });
        }
        records.push(await record('invalid command', ['__invalid_capture_command__', '--format', 'json', ...common]));
        records.push(await record('invalid option', ['version', '--invalid-capture-option', '--format', 'json', ...common]));
        const logs = name => path.join(projects, 'logs', name + '.log');
        fs.mkdirSync(path.join(projects, 'logs'));
        records.push(await record('missing exact Editor', ['run', missingProject, '--timeout', '60', '--log-file', logs('missing-editor'), ...common, '--format', 'json', '--', '-executeMethod', 'CliProof.Run', '-nographics'], true));
        records.push(await record('exact Editor run', ['run', selectedProject, '--timeout', '240', '--log-file', logs('run'), ...common, '--format', 'json', '--', '-executeMethod', 'CliProof.Run', '-nographics'], true));
        records.push(await record('failing EditMode test', ['test', selectedProject, '--mode', 'EditMode', '--filter', 'CliEditTests.DeliberateFailure', '--output', path.join(projects, 'logs/edit-fail.xml'), '--timeout', '180', ...common, '--format', 'json', '--', '-nographics'], true));
        records.push(await record('missing module native target', ['build', selectedProject, '--target', 'iOS', '--output-path', path.join(projects, 'Build/ios'), '--log-file', logs('missing-module-native'), '--timeout', '120', '--allow-dirty-build', '--no-provenance', '--no-accelerator', ...common, '--format', 'json'], true));
        records.push(await record('missing module execute method', ['build', selectedProject, '--target', 'iOS', '--execute-method', 'CliProof.Build', '--output-path', path.join(projects, 'Build/ios-method'), '--log-file', logs('missing-module-method'), '--timeout', '120', '--allow-dirty-build', '--no-provenance', '--no-accelerator', ...common, '--format', 'json'], true));
        if (JSON.stringify(userState()) !== JSON.stringify(stateBefore)) fail('profile_state_changed');
        const capture = {
            capturedAt: new Date().toISOString(), cliVersion: '1.0.0-beta.12', platform: 'windows-x64', binarySha256: expectedSha256, release: installed.release,
            preconditions: { installedEditorVersions: editors.map(editor => editor.version), absentEditor, selectedEditor, moduleEditor, module: moduleId, moduleStatus: modules, projectManifestRegistry: 'unreachable loopback; local and built-in packages only' },
            redactions: ['repository, user, temp and owned project roots', 'Editor roots from installed inventory', 'isolated CLI directory', 'OS-user/host identifiers', 'credential/identity log lines', 'help stdout stored as SHA-256 and comparison'],
            isolation: { profileRegularFilesUnchanged: true, accountStore: 'Not inspected; doctor and auth status not run.', backgroundHelpersDisabled: ['update check', 'crash reporting', 'consent prompt', 'Editor identity server', 'auth broker', 'missing-tool install'], projects: 'Synthetic projects retained in an owned temporary directory' },
            records
        };
        const destination = path.join(__dirname, 'captures', capture.capturedAt.slice(0, 10) + '-cli-1.0.0-beta.12-windows-x64-acceptance.json');
        fs.writeFileSync(destination, JSON.stringify(capture, null, 2) + '\n', { flag: 'wx' });
        console.log(JSON.stringify({ projects, records: records.map(({ name, exitCode, durationMs, observedExecutables, matchesOctober8Help }) => ({ name, exitCode, durationMs, observedExecutables, matchesOctober8Help })) }));
    } finally { removeFresh(installed.directory); }
}
main().catch(error => { console.error(error.message && /^[A-Za-z0-9_ ]+$/.test(error.message) ? error.message : 'acceptance_capture_failed'); process.exitCode = 1; });
