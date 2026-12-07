'use strict';
// Synthetic fixtures only. No debugger binary is downloaded or executed.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { acquireCoreClrDebugger, CoreClrDebuggerError, DEBUGGER_PATH_SETTING } = require('../out/debug/coreclrDebuggerAcquisition');
const pinned = require('../src/debug/coreclrDebugger.json');

let passed = 0, failed = 0;
async function test(name, run) {
	try { await run(); passed++; console.log('PASS ' + name); }
	catch (error) { failed++; console.error('FAIL ' + name + ': ' + error.stack); }
}
const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const host = { platform: 'win32', arch: 'x64' };
const executable = Buffer.from('synthetic debugger');
const shim = Buffer.from('synthetic shim');

function zip(entries) {
	const locals = [], centrals = [];
	let offset = 0;
	for (const [name, content] of entries) {
		const nameBytes = Buffer.from(name);
		const data = content ? zlib.deflateRawSync(content) : Buffer.alloc(0);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(content ? 8 : 0, 8);
		local.writeUInt32LE(data.length, 18); local.writeUInt32LE(content ? content.length : 0, 22); local.writeUInt16LE(nameBytes.length, 26);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(content ? 8 : 0, 10);
		central.writeUInt32LE(data.length, 20); central.writeUInt32LE(content ? content.length : 0, 24);
		central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
		locals.push(local, nameBytes, data); centrals.push(central, nameBytes);
		offset += 30 + nameBytes.length + data.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

function tarGz(entries) {
	const blocks = [];
	const header = (name, size, type) => {
		const block = Buffer.alloc(512);
		block.write(name, 0, 100); block.write('0000755\0', 100); block.write(size.toString(8).padStart(11, '0') + '\0', 124);
		block.write(type, 156); block.write('ustar\0', 257); block.write('00', 263);
		block.fill(' ', 148, 156);
		let sum = 0; for (const byte of block) sum += byte;
		block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
		return block;
	};
	const pad = data => Buffer.concat([data, Buffer.alloc((512 - data.length % 512) % 512)]);
	for (const [name, content, pax] of entries) {
		if (pax) {
			const record = (key, value) => { const body = ` ${key}=${value}\n`; let length = body.length + 1; length += String(length).length - 1; return `${length}${body}`; };
			const paxBody = Buffer.from(Object.entries(pax).map(([key, value]) => record(key, value)).join(''));
			blocks.push(header('PaxHeader', paxBody.length, 'x'), pad(paxBody));
		}
		blocks.push(header(name, content ? content.length : 0, content ? '0' : '5'));
		if (content) blocks.push(pad(content));
	}
	blocks.push(Buffer.alloc(1024));
	return zlib.gzipSync(Buffer.concat(blocks));
}

function manifestFor(archive, format = 'zip', executableName = 'dncdbg/dncdbg.exe') {
	const shimName = format === 'zip' ? 'dncdbg/dbgshim.dll' : 'dncdbg/libdbgshim.so';
	return { name: 'dncdbg', version: '9.9.9', installDocs: 'https://example.invalid/install', platforms: {
		[format === 'zip' ? 'win32-x64' : 'linux-x64']: { url: 'https://example.invalid/dncdbg.' + format, format, size: archive.length,
			sha256: sha256(archive), executable: executableName, files: { [executableName]: sha256(executable), [shimName]: sha256(shim) } } } };
}

function fixture() {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'uct-coreclr-debugger-')));
	return { root, clean() { fs.rmSync(root, { recursive: true, force: true }); } };
}

function fetcher(archive) {
	const calls = [];
	return { calls, fetchArchive: async (url, maxBytes) => { calls.push({ url, maxBytes }); return archive; } };
}

const offline = async () => { const error = new Error('getaddrinfo ENOTFOUND github.com'); error.code = 'ENOTFOUND'; throw error; };
const neverFetch = async () => { throw new Error('network must not be used'); };

async function rejectsWith(promise, code, check = () => {}) {
	await assert.rejects(promise, error => {
		assert(error instanceof CoreClrDebuggerError, 'expected CoreClrDebuggerError, got ' + error);
		assert.strictEqual(error.code, code);
		check(error);
		return true;
	});
}

const stagingLeft = root => fs.existsSync(path.join(root, 'coreclr-debugger'))
	&& fs.readdirSync(path.join(root, 'coreclr-debugger')).some(name => name.startsWith('.staging-'));

(async () => {
	await test('committed manifest pins the DNCDbg v1.3.0 publisher digests and the probed Windows x64 binaries', async () => {
		assert.strictEqual(pinned.name, 'dncdbg');
		assert.strictEqual(pinned.version, '1.3.0');
		assert.deepStrictEqual(Object.keys(pinned.platforms).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64']);
		for (const asset of Object.values(pinned.platforms)) {
			assert(asset.url.startsWith('https://github.com/viewizard/dncdbg/releases/download/v1.3.0/dncdbg-1.3.0-'), asset.url);
			assert.match(asset.sha256, /^[0-9a-f]{64}$/);
			assert(asset.executable in asset.files);
		}
		const windows = pinned.platforms['win32-x64'];
		assert.strictEqual(windows.sha256, '6da4486a2a7922e0a696d370e1bb0cb639281c87119f457d542d9d145efc4ae3');
		assert.strictEqual(windows.files['dncdbg/dncdbg.exe'], 'e71d96b3a52911afe59f6d0bf5c1d9f55940e09969913d2eb3bf3c28ddce1e3a');
	});

	await test('platform resolution maps supported pairs and names unsupported ones', async () => {
		const f = fixture();
		try {
			for (const [candidate, key] of [[{ platform: 'win32', arch: 'x64' }, 'win32-x64'], [{ platform: 'win32', arch: 'arm64' }, 'win32-arm64'],
				[{ platform: 'darwin', arch: 'x64' }, 'darwin-x64'], [{ platform: 'darwin', arch: 'arm64' }, 'darwin-arm64'],
				[{ platform: 'linux', arch: 'x64', libc: 'glibc' }, 'linux-x64'], [{ platform: 'linux', arch: 'arm64', libc: 'glibc' }, 'linux-arm64']]) {
				await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: false, host: candidate, fetchArchive: neverFetch }),
					'debugger_download_disabled', error => assert.strictEqual(error.platform, key));
			}
			for (const [candidate, key] of [[{ platform: 'win32', arch: 'ia32' }, 'win32-ia32'], [{ platform: 'linux', arch: 'x64', libc: 'musl' }, 'linux-musl-x64'],
				[{ platform: 'linux', arch: 'arm', libc: 'glibc' }, 'linux-arm'], [{ platform: 'freebsd', arch: 'x64' }, 'freebsd-x64']]) {
				await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host: candidate, fetchArchive: neverFetch }),
					'debugger_platform_unsupported', error => {
						assert.strictEqual(error.platform, key);
						assert(error.message.includes(key) && error.message.includes(DEBUGGER_PATH_SETTING));
					});
			}
			assert(!fs.existsSync(path.join(f.root, 'coreclr-debugger')));
		} finally { f.clean(); }
	});

	await test('verified zip download installs the executable, then later sessions reuse the cache without network', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/', null], ['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim], ['dncdbg/extra.txt', Buffer.from('ignored')]]);
			const manifest = manifestFor(archive);
			const source = fetcher(archive);
			const first = await acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host, manifest, fetchArchive: source.fetchArchive });
			const expected = path.join(f.root, 'coreclr-debugger', 'dncdbg', '9.9.9', 'win32-x64', 'dncdbg', 'dncdbg.exe');
			assert.deepStrictEqual(first, { executablePath: expected, source: 'download', name: 'dncdbg', version: '9.9.9', platform: 'win32-x64' });
			assert.deepStrictEqual(source.calls, [{ url: 'https://example.invalid/dncdbg.zip', maxBytes: archive.length }]);
			assert(fs.readFileSync(expected).equals(executable));
			assert(!fs.existsSync(path.join(path.dirname(expected), 'extra.txt')));
			assert(!stagingLeft(f.root));
			for (const autoDownload of [true, false]) {
				const again = await acquireCoreClrDebugger({ storageRoot: f.root, autoDownload, host, manifest, fetchArchive: neverFetch });
				assert.deepStrictEqual(again, { ...first, source: 'cache' });
			}
		} finally { f.clean(); }
	});

	await test('tar.gz download handles pax headers, ./ prefixes and AppleDouble entries and sets executable mode', async () => {
		const f = fixture();
		try {
			const archive = tarGz([['./._dncdbg', Buffer.from('apple')], ['./dncdbg/', null], ['./dncdbg/._dncdbg', Buffer.from('apple')],
				['./dncdbg/dncdbg', executable, { mtime: '1791534254.1', 'LIBARCHIVE.xattr.com.apple.provenance': 'AQIA' }],
				['ignored-short-name', shim, { path: './dncdbg/libdbgshim.so' }]]);
			const manifest = manifestFor(archive, 'tar.gz', 'dncdbg/dncdbg');
			const result = await acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host: { platform: 'linux', arch: 'x64', libc: 'glibc' },
				manifest, fetchArchive: fetcher(archive).fetchArchive });
			assert.strictEqual(result.platform, 'linux-x64');
			assert(fs.readFileSync(result.executablePath).equals(executable));
			assert(fs.readFileSync(path.join(path.dirname(result.executablePath), 'libdbgshim.so')).equals(shim));
			if (process.platform !== 'win32') assert.strictEqual(fs.statSync(result.executablePath).mode & 0o111, 0o111);
		} finally { f.clean(); }
	});

	await test('checksum mismatch fails typed and leaves no cache entry or staging data', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			const manifest = manifestFor(archive);
			const tampered = Buffer.from(archive); tampered[tampered.length - 30] ^= 0xff;
			await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host, manifest, fetchArchive: fetcher(tampered).fetchArchive }),
				'debugger_checksum_mismatch');
			const wrongContent = zip([['dncdbg/dncdbg.exe', Buffer.from('other')], ['dncdbg/dbgshim.dll', shim]]);
			await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host,
				manifest: { ...manifest, platforms: { 'win32-x64': { ...manifest.platforms['win32-x64'], size: wrongContent.length, sha256: sha256(wrongContent) } } },
				fetchArchive: fetcher(wrongContent).fetchArchive }), 'debugger_checksum_mismatch');
			assert(!fs.existsSync(path.join(f.root, 'coreclr-debugger', 'dncdbg')));
			assert(!stagingLeft(f.root));
		} finally { f.clean(); }
	});

	await test('a corrupted cache entry is never reused and is replaced by a verified download', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			const manifest = manifestFor(archive);
			const first = await acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host, manifest, fetchArchive: fetcher(archive).fetchArchive });
			fs.writeFileSync(first.executablePath, 'partial');
			await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: false, host, manifest, fetchArchive: neverFetch }), 'debugger_download_disabled');
			const source = fetcher(archive);
			const repaired = await acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host, manifest, fetchArchive: source.fetchArchive });
			assert.strictEqual(repaired.source, 'download');
			assert.strictEqual(source.calls.length, 1);
			assert(fs.readFileSync(repaired.executablePath).equals(executable));
		} finally { f.clean(); }
	});

	await test('a repair waits for another installer and keeps the verified entry it installed', async () => {
		const f = fixture();
		const originalOpen = fs.promises.open;
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			const options = { storageRoot: f.root, autoDownload: true, host, manifest: manifestFor(archive), fetchArchive: fetcher(archive).fetchArchive };
			const first = await acquireCoreClrDebugger(options);
			const entryDir = path.dirname(path.dirname(first.executablePath));
			const lockPath = `${entryDir}.install-lock`;
			const sentinel = path.join(entryDir, 'first-installer');
			fs.writeFileSync(first.executablePath, 'partial');
			fs.writeFileSync(lockPath, '', { flag: 'wx' });
			fs.promises.open = async (...args) => {
				try { return await originalOpen(...args); }
				catch (error) {
					if (args[0] === lockPath && error.code === 'EEXIST') {
						fs.writeFileSync(first.executablePath, executable);
						fs.writeFileSync(sentinel, 'other install finished');
						fs.unlinkSync(lockPath);
					}
					throw error;
				}
			};
			const repaired = await acquireCoreClrDebugger(options);
			assert.strictEqual(repaired.executablePath, first.executablePath);
			assert.ok(fs.existsSync(sentinel), 'the waiting installer must keep the verified entry');
			assert.ok(!fs.existsSync(lockPath));
		} finally {
			fs.promises.open = originalOpen;
			f.clean();
		}
	});

	await test('offline download fails loudly and points to the manual setting and install docs', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host, manifest: manifestFor(archive), fetchArchive: offline }),
				'debugger_download_failed', error => {
					assert(error.message.includes('ENOTFOUND'));
					assert(error.message.includes(DEBUGGER_PATH_SETTING));
					assert(error.message.includes('https://example.invalid/install'));
				});
			assert(!fs.existsSync(path.join(f.root, 'coreclr-debugger', 'dncdbg')));
		} finally { f.clean(); }
	});

	await test('concurrent acquisitions share one download', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			const source = fetcher(archive);
			const options = { storageRoot: f.root, autoDownload: true, host, manifest: manifestFor(archive), fetchArchive: source.fetchArchive };
			const results = await Promise.all([acquireCoreClrDebugger(options), acquireCoreClrDebugger(options), acquireCoreClrDebugger(options)]);
			assert.strictEqual(source.calls.length, 1);
			assert(results.every(result => result.executablePath === results[0].executablePath));
		} finally { f.clean(); }
	});

	await test('a downloads-disabled lookup does not block a concurrent enabled lookup', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			const source = fetcher(archive);
			const options = { storageRoot: f.root, host, manifest: manifestFor(archive), fetchArchive: source.fetchArchive };
			await Promise.all([
				rejectsWith(acquireCoreClrDebugger({ ...options, autoDownload: false }), 'debugger_download_disabled'),
				acquireCoreClrDebugger({ ...options, autoDownload: true })
			]);
			assert.strictEqual(source.calls.length, 1);
		} finally { f.clean(); }
	});

	await test('manual debugger path bypasses download and platform support and is validated', async () => {
		const f = fixture();
		try {
			const manual = path.join(f.root, 'dncdbg.exe');
			fs.writeFileSync(manual, executable, { mode: 0o755 });
			const unsupported = { platform: 'linux', arch: 'x64', libc: 'musl' };
			const result = await acquireCoreClrDebugger({ storageRoot: f.root, debuggerPath: '  ' + manual + ' ', autoDownload: true, host: unsupported, fetchArchive: neverFetch });
			assert.deepStrictEqual(result, { executablePath: manual, source: 'manual', name: 'dncdbg', version: '1.3.0' });
			for (const invalid of ['relative/dncdbg.exe', path.join(f.root, 'missing.exe'), f.root]) {
				await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, debuggerPath: invalid, autoDownload: true, host, fetchArchive: neverFetch }),
					'debugger_path_invalid', error => assert(error.message.includes(DEBUGGER_PATH_SETTING)));
			}
			assert(!fs.existsSync(path.join(f.root, 'coreclr-debugger')));
		} finally { f.clean(); }
	});

	await test('malformed manifests and archives fail closed', async () => {
		const f = fixture();
		try {
			const archive = zip([['dncdbg/dncdbg.exe', executable], ['dncdbg/dbgshim.dll', shim]]);
			const good = manifestFor(archive);
			const asset = good.platforms['win32-x64'];
			for (const broken of [{ ...asset, url: 'http://example.invalid/a.zip' }, { ...asset, sha256: 'abc' }, { ...asset, executable: 'missing.exe' },
				{ ...asset, files: { ...asset.files, '../escape.dll': asset.sha256 } }, { ...asset, format: 'rar' }]) {
				await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host, manifest: { ...good, platforms: { 'win32-x64': broken } },
					fetchArchive: neverFetch }), 'debugger_manifest_invalid');
			}
			const missingShim = zip([['dncdbg/dncdbg.exe', executable]]);
			await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host,
				manifest: { ...good, platforms: { 'win32-x64': { ...asset, size: missingShim.length, sha256: sha256(missingShim) } } },
				fetchArchive: fetcher(missingShim).fetchArchive }), 'debugger_archive_invalid');
			const notZip = Buffer.from('not an archive');
			await rejectsWith(acquireCoreClrDebugger({ storageRoot: f.root, autoDownload: true, host,
				manifest: { ...good, platforms: { 'win32-x64': { ...asset, size: notZip.length, sha256: sha256(notZip) } } },
				fetchArchive: fetcher(notZip).fetchArchive }), 'debugger_archive_invalid');
			assert(!fs.existsSync(path.join(f.root, 'coreclr-debugger', 'dncdbg')));
		} finally { f.clean(); }
	});

	console.log(`\n  ${passed} passed, ${failed} failed, ${passed + failed} total`);
	if (failed > 0) process.exitCode = 1;
})();
