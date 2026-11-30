// Prove beta.12 `unity run <owned fixture> --command <registered name>` with the qualified Pipeline pin on exact Editor 6000.3.9f1.
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { installFresh, removeFresh, userState } = require('./capture-baseline');
const { queryPipelineRegistry, evaluatePipelineEligibility } = require('../../unity-cursor-toolkit/out/core/pipelineEligibility');
const expectedSha256 = '3010efdd511df0ca631ba3d51e720afd0cfb19d6446bbf6fd38db39d78cfef6d';
const editorVersion = '6000.3.9f1', editorRevision = '7a9955a4f2fa', pin = '0.8.0-exp.1';
const pipelineShasum = '62c08c808737255821f3449466689a527a2eea50';
// Registry packages from the 2026-10-08 install proof lock. Pinned so resolution cannot select any other artifact.
const registryPins = { 'com.unity.pipeline': pin, 'com.unity.nuget.mono-cecil': '1.11.6', 'com.unity.nuget.newtonsoft-json': '3.2.2' };
const repo = path.resolve(__dirname, '../..');
const october8Lock = JSON.parse(fs.readFileSync(path.join(repo, 'experiments/pipeline-install-proof/results/2026-10-08T05-54-49-306Z-cli-1.0.0-beta.12-pipeline-0.8.0-exp.1-editor-6000.3.9f1-windows-x64.json'), 'utf8')).lockDelta;
const common = ['--non-interactive', '--no-log-proxy', '--no-banner'];
const officialTarballOrigins = ['https://download.packages.unity.com', 'https://packages.unity.com'];
const minimumAgeMs = 7 * 24 * 60 * 60 * 1000;
const fail = message => { throw new Error(message); };

const registryMetadata = name => new Promise((resolve, reject) => {
    let body = '';
    const request = https.get('https://packages.unity.com/' + name, { headers: { Accept: 'application/json' }, timeout: 30000 }, response => {
        if (response.statusCode !== 200) { response.resume(); reject(new Error('registry_http_' + response.statusCode)); return; }
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; if (body.length > 16 * 1024 * 1024) request.destroy(new Error('registry_response_too_large')); });
        response.on('end', () => { try { resolve({ httpDate: response.headers.date, metadata: JSON.parse(body) }); } catch { reject(new Error('registry_json_invalid')); } });
    });
    request.on('timeout', () => request.destroy(new Error('registry_timeout')));
    request.on('error', reject);
});

async function main() {
    const installed = await installFresh();
    try {
        if (installed.release.installation.binarySha256 !== expectedSha256 || crypto.createHash('sha256').update(fs.readFileSync(installed.cli)).digest('hex') !== expectedSha256) fail('pinned_checksum_mismatch');
        const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'uct-cli-registered-'));
        // Owned UPM cache: downloads never reach the shared or user package cache.
        const env = { ...process.env, UNITY_INSTALL_MISSING_TOOLS: '0', UPM_CACHE_ROOT: path.join(owned, 'upm-cache') };
        for (const name of ['UNITY_NO_UPDATE_CHECK', 'UNITY_NO_CRASH_REPORT', 'UNITY_NO_CONSENT_PROMPT', 'UNITY_NO_EDITOR_IDENTITY_SERVER', 'UNITY_NO_AUTH_BROKER']) env[name] = '1';
        for (const name of ['UNITY_SERVICE_ACCOUNT_ID', 'UNITY_SERVICE_ACCOUNT_SECRET', 'UNITY_EDITOR_VERSION']) delete env[name];
        const stateBefore = userState();
        const invoke = args => spawnSync(installed.cli, [...args, ...common], { cwd: installed.directory, env, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
        if (invoke(['--version']).stdout.trim() !== '1.0.0-beta.12') fail('pinned_version_mismatch');
        const inventory = invoke(['editors', '-i', '--format', 'json']);
        if (inventory.status !== 0) fail('editor_inventory_failed');
        const editors = JSON.parse(inventory.stdout).data;
        const executable = editors.find(editor => editor.version === editorVersion)?.location;
        if (!executable || !fs.existsSync(executable)) fail('exact_editor_missing');
        const productVersion = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Item -LiteralPath $env:UCT_EDITOR).VersionInfo.ProductVersion'], { encoding: 'utf8', windowsHide: true, env: { ...env, UCT_EDITOR: executable } }).stdout.trim();
        if (productVersion !== editorVersion + '_' + editorRevision) fail('exact_editor_identity_mismatch');

        // Fresh eligibility gate and official provenance before any package resolution.
        const snapshot = await queryPipelineRegistry();
        const eligibility = evaluatePipelineEligibility(editorVersion, pin, snapshot);
        if (!eligibility.ok) fail('pipeline_gate_refused_' + eligibility.error.code);
        const provenance = [];
        for (const [name, version] of Object.entries(registryPins)) {
            const { metadata, httpDate } = name === 'com.unity.pipeline' ? snapshot : await registryMetadata(name);
            const entry = metadata.versions?.[version], publishedAt = metadata.time?.[version];
            const ageMs = Math.min(Date.now(), Date.parse(httpDate)) - Date.parse(publishedAt);
            const tarball = entry?.dist?.tarball;
            if (metadata.name !== name || !entry || !(ageMs >= minimumAgeMs) || !tarball || !officialTarballOrigins.includes(new URL(tarball).origin)) fail('registry_pin_ineligible');
            provenance.push({ name, version, publishedAt, ageDays: Math.floor(ageMs / 86400000), shasum: entry.dist.shasum, tarballOrigin: new URL(tarball).origin });
        }
        if (provenance[0].shasum !== pipelineShasum) fail('pipeline_shasum_mismatch');

        const project = path.join(owned, 'project');
        fs.mkdirSync(path.join(project, 'ProjectSettings'), { recursive: true });
        fs.writeFileSync(path.join(project, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: ' + editorVersion + '\nm_EditorVersionWithRevision: ' + editorVersion + ' (' + editorRevision + ')\n');
        fs.cpSync(path.join(__dirname, 'registered-command-fixture/Assets'), path.join(project, 'Assets'), { recursive: true });
        fs.mkdirSync(path.join(project, 'Packages'));
        fs.writeFileSync(path.join(project, 'Packages/manifest.json'), JSON.stringify({ dependencies: registryPins }, null, 2));
        fs.mkdirSync(path.join(owned, 'logs'));

        const roots = [...editors.map(editor => [path.dirname(editor.location), '<editor:' + editor.version + '>']), [owned, '<owned>'], [installed.directory, '<isolated-cli>'], [repo, '<repo>'], [os.tmpdir(), '<temp>'], [process.env.USERPROFILE, '<user>']];
        const scrub = text => {
            for (const [root, label] of roots) if (root) text = text.replaceAll(root, label).replaceAll(root.replaceAll('\\', '\\\\'), label).replaceAll(root.replaceAll('\\', '/'), label);
            for (const [input, label] of [[process.env.USERNAME, '<os-user>'], [process.env.COMPUTERNAME, '<host>']]) if (input) text = text.replaceAll(input, label);
            return text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<email>')
                .replace(/^.*(?:licensing|Session[ -]?Id|Correlation[ -]?Id|Machine[ -]?Id|access[ -]?token|bearer|license[ -]?(?:serial|key|id)|hardware[ -]?id|user[ -]?id|account[ -]?id).*$/gim, '<redacted credential or identity log line>')
                .replace(/^\s*(?:(?:Id|Product|Type|Expiration):.*|[A-Za-z0-9+\/=_-]{32,}\s*)$/gm, '<redacted credential or identity log line>');
        };
        // Every process whose command line names the owned root, the CLI itself included while it runs.
        const ownedProcesses = () => {
            const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:UCT_OWNED) } | ForEach-Object { $_.Name }'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...env, UCT_OWNED: owned } });
            if (result.status !== 0) fail('owned_process_query_failed');
            return result.stdout.split(/\r?\n/).filter(Boolean);
        };
        const record = async (name, format, commandName, commandArgs, timeoutSeconds) => {
            const log = path.join(owned, 'logs', name + '.log');
            const args = ['run', project, '--command', commandName, '--timeout', String(timeoutSeconds), '--log-file', log, '--no-tail', '--no-accelerator', ...common, '--format', format, '--', ...commandArgs];
            const observed = new Set();
            const start = Date.now();
            let running = true;
            const poll = (async () => { while (running) { for (const processName of ownedProcesses()) observed.add(processName); await new Promise(resolve => setTimeout(resolve, 500)); } })();
            const result = await new Promise(resolve => {
                const child = spawn(installed.cli, args, { cwd: installed.directory, env, windowsHide: true, timeout: (timeoutSeconds + 120) * 1000 });
                let stdout = '', stderr = '';
                child.stdout.on('data', chunk => { stdout += chunk; });
                child.stderr.on('data', chunk => { stderr += chunk; });
                child.on('error', error => resolve({ status: null, error, stdout, stderr }));
                child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
            }).finally(() => { running = false; });
            await poll;
            const leftover = ownedProcesses();
            const editorLog = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
            let frames;
            try { frames = format === 'ndjson' ? result.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [JSON.parse(result.stdout)]; } catch { frames = null; }
            return {
                name, args: args.map(scrub), exitCode: result.status, signal: result.signal || null, error: result.error?.code, durationMs: Date.now() - start,
                stdout: scrub(result.stdout), stderr: scrub(result.stderr), stdoutIsCompleteFraming: frames !== null, frameCount: frames?.length,
                editorLogMarkers: scrub(editorLog).split(/\r?\n/).map(line => line.trim())
                    .filter(line => /^(\[RegisteredCommandProof\]|Unity Editor version|com\.unity\.pipeline@|Command 'proof_echo' failed|error CS\d+|Exiting batchmode|Application will terminate)/.test(line))
                    .map(line => line.slice(0, 200)).slice(0, 20),
                observedProcessNames: [...observed].sort(), leftoverProcessCount: leftover.length
            };
        };
        const records = [];
        records.push(await record('registered json cold', 'json', 'proof_echo', ['--value', '21'], 900));
        records.push(await record('registered ndjson warm', 'ndjson', 'proof_echo', ['--value', '7'], 300));
        records.push(await record('registered out-of-range argument', 'json', 'proof_echo', ['--value', '1001'], 300));
        records.push(await record('unregistered name', 'json', 'proof_absent', [], 300));
        if (records.some(item => item.leftoverProcessCount)) fail('owned_process_remains');

        const lock = JSON.parse(fs.readFileSync(path.join(project, 'Packages/packages-lock.json'), 'utf8')).dependencies;
        const essential = entry => entry && { version: entry.version, source: entry.source, url: entry.url };
        const lockComparison = october8Lock.map(({ packageId, after }) => ({ packageId, october8: essential(after), now: essential(lock[packageId]) }));
        const lockMatchesOctober8 = Object.keys(lock).length === october8Lock.length && lockComparison.every(item => JSON.stringify(item.october8) === JSON.stringify(item.now));
        const cached = fs.readdirSync(path.join(project, 'Library/PackageCache')).filter(entry => entry.startsWith('com.unity.pipeline@'));
        const installedPipelineVersion = cached.length === 1 ? JSON.parse(fs.readFileSync(path.join(project, 'Library/PackageCache', cached[0], 'package.json'), 'utf8')).version : null;
        const profileRegularFilesUnchanged = JSON.stringify(userState()) === JSON.stringify(stateBefore);
        const capture = {
            capturedAt: new Date().toISOString(), cliVersion: '1.0.0-beta.12', platform: 'windows-x64', binarySha256: expectedSha256, release: installed.release,
            editor: { version: editorVersion, productVersion },
            pipeline: { pin, eligibility, provenance, manifest: 'owned temporary fixture only: exact registry pins from the 2026-10-08 lock', lockMatchesOctober8, lockComparison, installedPipelineVersion },
            fixture: { command: 'proof_echo', source: 'experiments/unity-cli-baseline/registered-command-fixture/Assets/Editor/RegisteredCommandProof.cs', behavior: 'bounded integer in, deterministic object out, progress and log markers; no authoring writes' },
            redactions: ['repository, user, temp and owned roots', 'Editor roots from installed inventory', 'isolated CLI directory', 'OS-user/host identifiers', 'credential/identity log lines', 'Editor log reduced to proof, identity, package, compile and exit markers'],
            isolation: { profileRegularFilesUnchanged, upmCache: 'owned temporary directory', rawEvidence: 'owned temporary directory only', backgroundHelpersDisabled: ['update check', 'crash reporting', 'consent prompt', 'Editor identity server', 'auth broker', 'missing-tool install'] },
            records
        };
        const destination = path.join(__dirname, 'captures', capture.capturedAt.slice(0, 10) + '-cli-1.0.0-beta.12-windows-x64-registered-command.json');
        fs.writeFileSync(destination, JSON.stringify(capture, null, 2) + '\n', { flag: 'wx' });
        if (!profileRegularFilesUnchanged) fail('profile_state_changed');
        console.log(JSON.stringify({ lockMatchesOctober8, installedPipelineVersion, records: records.map(({ name, exitCode, durationMs, stdoutIsCompleteFraming, frameCount, observedProcessNames }) => ({ name, exitCode, durationMs, stdoutIsCompleteFraming, frameCount, observedProcessNames })) }));
    } finally { removeFresh(installed.directory); }
}
main().catch(error => { console.error(error.message && /^[A-Za-z0-9_ ]+$/.test(error.message) ? error.message : 'registered_capture_failed'); process.exitCode = 1; });
