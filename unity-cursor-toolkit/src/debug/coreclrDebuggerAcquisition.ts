/**
 * Resolves the CoreCLR debugger executable: a manual path, a verified cache entry,
 * or a pinned download from committed configuration. No debugger binary ships in the VSIX.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import * as zlib from 'zlib';
import pinnedManifest = require('./coreclrDebugger.json');

export const DEBUGGER_PATH_SETTING = 'unityCursorToolkit.debug.coreclr.debuggerPath';
export const AUTO_DOWNLOAD_SETTING = 'unityCursorToolkit.debug.coreclr.autoDownload';

export type CoreClrDebuggerErrorCode =
	| 'debugger_platform_unsupported'
	| 'debugger_path_invalid'
	| 'debugger_download_disabled'
	| 'debugger_download_failed'
	| 'debugger_checksum_mismatch'
	| 'debugger_archive_invalid'
	| 'debugger_manifest_invalid'
	| 'debugger_cache_failed';

export class CoreClrDebuggerError extends Error {
	constructor(readonly code: CoreClrDebuggerErrorCode, message: string, readonly platform?: string) {
		super(message);
		this.name = 'CoreClrDebuggerError';
	}
}

export interface CoreClrDebuggerAsset {
	url: string;
	format: 'zip' | 'tar.gz';
	size: number;
	sha256: string;
	executable: string;
	files: Record<string, string>;
}

export interface CoreClrDebuggerManifest {
	name: string;
	version: string;
	installDocs: string;
	platforms: Record<string, CoreClrDebuggerAsset>;
}

export interface CoreClrDebuggerHost {
	platform: string;
	arch: string;
	/** Linux only. Musl builds are not pinned. */
	libc?: 'glibc' | 'musl';
}

export interface AcquireCoreClrDebuggerOptions {
	/** Extension global storage directory, for example `context.globalStorageUri.fsPath`. */
	storageRoot: string;
	/** Value of `unityCursorToolkit.debug.coreclr.debuggerPath`. Empty means unset. */
	debuggerPath?: string;
	/** Value of `unityCursorToolkit.debug.coreclr.autoDownload`. */
	autoDownload: boolean;
	host?: CoreClrDebuggerHost;
	manifest?: CoreClrDebuggerManifest;
	fetchArchive?: (url: string, maxBytes: number) => Promise<Buffer>;
}

export interface AcquiredCoreClrDebugger {
	executablePath: string;
	source: 'manual' | 'cache' | 'download';
	name: string;
	version: string;
	/** Platform key such as `win32-x64`. Absent for a manual path. */
	platform?: string;
}

const DOWNLOAD_DEADLINE_MS = 120_000;
const MAX_REDIRECTS = 5;
const CACHE_INSTALL_WAIT_MS = 10_000;
const inFlight = new Map<string, Promise<AcquiredCoreClrDebugger>>();

/** Single entry point for CoreCLR debugger acquisition. Rejects only with CoreClrDebuggerError. */
export async function acquireCoreClrDebugger(options: AcquireCoreClrDebuggerOptions): Promise<AcquiredCoreClrDebugger> {
	const manifest = validateManifest(options.manifest ?? (pinnedManifest as CoreClrDebuggerManifest));
	const manualPath = options.debuggerPath?.trim();
	if (manualPath) {
		return { executablePath: await validateManualPath(manualPath), source: 'manual', name: manifest.name, version: manifest.version };
	}
	const platform = platformKey(options.host ?? currentHost());
	const asset = manifest.platforms[platform];
	if (!asset) {
		throw new CoreClrDebuggerError('debugger_platform_unsupported',
			`${manifest.name} ${manifest.version} has no pinned build for ${platform}. Set ${DEBUGGER_PATH_SETTING} to a local install. See ${manifest.installDocs}`, platform);
	}
	if (!path.isAbsolute(options.storageRoot)) {
		throw new CoreClrDebuggerError('debugger_cache_failed', 'The debugger cache root must be an absolute path.', platform);
	}
	const cacheRoot = path.join(options.storageRoot, 'coreclr-debugger');
	const entryDir = path.join(cacheRoot, manifest.name, manifest.version, platform);
	if (!options.autoDownload) return acquireEntry(manifest, asset, platform, cacheRoot, entryDir, options);
	const pending = inFlight.get(entryDir);
	if (pending) { return pending; }
	const acquisition = acquireEntry(manifest, asset, platform, cacheRoot, entryDir, options)
		.finally(() => inFlight.delete(entryDir));
	inFlight.set(entryDir, acquisition);
	return acquisition;
}

async function acquireEntry(manifest: CoreClrDebuggerManifest, asset: CoreClrDebuggerAsset, platform: string,
	cacheRoot: string, entryDir: string, options: AcquireCoreClrDebuggerOptions): Promise<AcquiredCoreClrDebugger> {
	const result = (source: 'cache' | 'download'): AcquiredCoreClrDebugger =>
		({ executablePath: path.join(entryDir, asset.executable), source, name: manifest.name, version: manifest.version, platform });
	if (await isVerifiedEntry(entryDir, asset)) { return result('cache'); }
	if (!options.autoDownload) {
		throw new CoreClrDebuggerError('debugger_download_disabled',
			`No verified ${manifest.name} ${manifest.version} is cached and ${AUTO_DOWNLOAD_SETTING} is off. Set ${DEBUGGER_PATH_SETTING} or enable download. See ${manifest.installDocs}`, platform);
	}
	let archive: Buffer;
	try {
		archive = await (options.fetchArchive ?? downloadArchive)(asset.url, asset.size);
	} catch (error) {
		throw new CoreClrDebuggerError('debugger_download_failed',
			`Could not download ${manifest.name} ${manifest.version} for ${platform}: ${errorMessage(error)}. For offline or locked-down machines, install it manually and set ${DEBUGGER_PATH_SETTING}. See ${manifest.installDocs}`, platform);
	}
	if (archive.length !== asset.size || sha256(archive) !== asset.sha256) {
		throw new CoreClrDebuggerError('debugger_checksum_mismatch',
			`The downloaded ${manifest.name} archive for ${platform} does not match the pinned SHA-256. Nothing was cached.`, platform);
	}
	const files = extractFiles(archive, asset, platform);
	await install(files, asset, platform, cacheRoot, entryDir);
	return result('download');
}

async function install(files: Map<string, Buffer>, asset: CoreClrDebuggerAsset, platform: string, cacheRoot: string, entryDir: string): Promise<void> {
	const staging = path.join(cacheRoot, `.staging-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
	try {
		for (const [relative, content] of files) {
			const target = path.join(staging, relative);
			await fs.promises.mkdir(path.dirname(target), { recursive: true });
			await fs.promises.writeFile(target, content, { mode: 0o755 });
		}
		if (!await isVerifiedEntry(staging, asset)) {
			throw new CoreClrDebuggerError('debugger_cache_failed', `The staged debugger for ${platform} failed verification.`, platform);
		}
		await fs.promises.mkdir(path.dirname(entryDir), { recursive: true });
		const lockPath = `${entryDir}.install-lock`;
		const lock = await acquireInstallLock(lockPath);
		try {
			if (await isVerifiedEntry(entryDir, asset)) return;
			await fs.promises.rm(entryDir, { recursive: true, force: true });
			await fs.promises.rename(staging, entryDir);
		} finally {
			await lock.close();
			await fs.promises.unlink(lockPath);
		}
	} catch (error) {
		if (error instanceof CoreClrDebuggerError) { throw error; }
		throw new CoreClrDebuggerError('debugger_cache_failed', `Could not write the debugger cache for ${platform}: ${errorMessage(error)}`, platform);
	} finally {
		await fs.promises.rm(staging, { recursive: true, force: true });
	}
}

async function acquireInstallLock(lockPath: string): Promise<fs.promises.FileHandle> {
	const deadline = Date.now() + CACHE_INSTALL_WAIT_MS;
	for (;;) {
		try { return await fs.promises.open(lockPath, 'wx'); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			if (Date.now() >= deadline) {
				throw new Error('Another session is installing the debugger. If all sessions are closed, clear the debugger cache and retry.');
			}
			await new Promise<void>(resolve => setTimeout(resolve, 50));
		}
	}
}

async function isVerifiedEntry(dir: string, asset: CoreClrDebuggerAsset): Promise<boolean> {
	for (const [relative, digest] of Object.entries(asset.files)) {
		let content: Buffer;
		try { content = await fs.promises.readFile(path.join(dir, relative)); }
		catch { return false; }
		if (sha256(content) !== digest) { return false; }
	}
	return true;
}

async function validateManualPath(manualPath: string): Promise<string> {
	const invalid = (reason: string) => new CoreClrDebuggerError('debugger_path_invalid', `${DEBUGGER_PATH_SETTING} ${reason}: ${manualPath}`);
	if (!path.isAbsolute(manualPath)) { throw invalid('must be an absolute path'); }
	let stat: fs.Stats;
	try { stat = await fs.promises.stat(manualPath); }
	catch { throw invalid('does not exist'); }
	if (!stat.isFile()) { throw invalid('is not a file'); }
	if (process.platform !== 'win32') {
		try { await fs.promises.access(manualPath, fs.constants.X_OK); }
		catch { throw invalid('is not executable'); }
	}
	return manualPath;
}

function currentHost(): CoreClrDebuggerHost {
	if (process.platform !== 'linux') { return { platform: process.platform, arch: process.arch }; }
	const report = process.report?.getReport() as unknown as { header?: { glibcVersionRuntime?: string } } | undefined;
	return { platform: process.platform, arch: process.arch, libc: report?.header?.glibcVersionRuntime ? 'glibc' : 'musl' };
}

function platformKey(host: CoreClrDebuggerHost): string {
	return host.platform === 'linux' && host.libc === 'musl' ? `linux-musl-${host.arch}` : `${host.platform}-${host.arch}`;
}

function validateManifest(manifest: CoreClrDebuggerManifest): CoreClrDebuggerManifest {
	const digest = /^[0-9a-f]{64}$/;
	const safeRelative = (file: string) => file.length > 0 && !path.isAbsolute(file) && !file.split(/[\\/]/).some(part => part === '' || part === '.' || part === '..');
	const valid = typeof manifest?.name === 'string' && /^[A-Za-z0-9._-]+$/.test(manifest.name)
		&& typeof manifest.version === 'string' && /^[A-Za-z0-9._-]+$/.test(manifest.version)
		&& typeof manifest.installDocs === 'string' && manifest.platforms && typeof manifest.platforms === 'object'
		&& Object.values(manifest.platforms).every(asset => typeof asset?.url === 'string' && asset.url.startsWith('https://')
			&& (asset.format === 'zip' || asset.format === 'tar.gz') && Number.isSafeInteger(asset.size) && asset.size > 0
			&& digest.test(asset.sha256) && asset.files && typeof asset.files === 'object' && asset.executable in asset.files
			&& Object.entries(asset.files).every(([file, fileDigest]) => safeRelative(file) && digest.test(fileDigest)));
	if (!valid) { throw new CoreClrDebuggerError('debugger_manifest_invalid', 'The CoreCLR debugger manifest is invalid.'); }
	return manifest;
}

function extractFiles(archive: Buffer, asset: CoreClrDebuggerAsset, platform: string): Map<string, Buffer> {
	const wanted = new Set(Object.keys(asset.files));
	let files: Map<string, Buffer>;
	try {
		files = asset.format === 'zip' ? readZip(archive, wanted) : readTarGz(archive, wanted);
	} catch (error) {
		throw new CoreClrDebuggerError('debugger_archive_invalid', `The ${platform} debugger archive could not be read: ${errorMessage(error)}`, platform);
	}
	for (const [file, digest] of Object.entries(asset.files)) {
		const content = files.get(file);
		if (!content) { throw new CoreClrDebuggerError('debugger_archive_invalid', `The ${platform} debugger archive has no ${file}.`, platform); }
		if (sha256(content) !== digest) {
			throw new CoreClrDebuggerError('debugger_checksum_mismatch', `${file} in the ${platform} debugger archive does not match the pinned SHA-256.`, platform);
		}
	}
	return files;
}

/** Reads only the named entries. Archives above 4 GiB (zip64) are rejected. */
function readZip(archive: Buffer, wanted: Set<string>): Map<string, Buffer> {
	let end = -1;
	for (let offset = archive.length - 22; offset >= Math.max(0, archive.length - 22 - 0xffff); offset--) {
		if (archive.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
	}
	if (end < 0) { throw new Error('zip end record not found'); }
	const count = archive.readUInt16LE(end + 10);
	let offset = archive.readUInt32LE(end + 16);
	const files = new Map<string, Buffer>();
	for (let index = 0; index < count; index++) {
		if (archive.readUInt32LE(offset) !== 0x02014b50) { throw new Error('zip central directory is corrupt'); }
		const method = archive.readUInt16LE(offset + 10);
		const compressedSize = archive.readUInt32LE(offset + 20);
		const size = archive.readUInt32LE(offset + 24);
		const nameLength = archive.readUInt16LE(offset + 28);
		const extraLength = archive.readUInt16LE(offset + 30);
		const commentLength = archive.readUInt16LE(offset + 32);
		const localOffset = archive.readUInt32LE(offset + 42);
		const name = archive.toString('utf8', offset + 46, offset + 46 + nameLength);
		offset += 46 + nameLength + extraLength + commentLength;
		if (!wanted.has(name)) { continue; }
		if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) { throw new Error('zip64 entries are not supported'); }
		if (archive.readUInt32LE(localOffset) !== 0x04034b50) { throw new Error('zip local header is corrupt'); }
		const dataStart = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
		const data = archive.subarray(dataStart, dataStart + compressedSize);
		if (data.length !== compressedSize) { throw new Error(`zip entry ${name} is truncated`); }
		const content = method === 0 ? Buffer.from(data) : method === 8 ? zlib.inflateRawSync(data) : undefined;
		if (!content) { throw new Error(`zip entry ${name} uses unsupported method ${method}`); }
		if (content.length !== size) { throw new Error(`zip entry ${name} has the wrong size`); }
		files.set(name, content);
	}
	return files;
}

/** Reads only the named regular files from a ustar or pax tar.gz. */
function readTarGz(archive: Buffer, wanted: Set<string>): Map<string, Buffer> {
	const tar = zlib.gunzipSync(archive);
	const files = new Map<string, Buffer>();
	const text = (start: number, length: number) => tar.toString('utf8', start, start + length).replace(/\0.*$/s, '');
	let paxPath: string | undefined;
	for (let offset = 0; offset + 512 <= tar.length;) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every(byte => byte === 0)) { break; }
		const size = parseInt(text(offset + 124, 12).trim() || '0', 8);
		if (!Number.isSafeInteger(size) || size < 0) { throw new Error('tar entry size is invalid'); }
		const type = String.fromCharCode(header[156] || 0x30);
		const prefix = text(offset + 257, 6).startsWith('ustar') ? text(offset + 345, 155) : '';
		const dataStart = offset + 512;
		if (dataStart + size > tar.length) { throw new Error('tar entry is truncated'); }
		const data = tar.subarray(dataStart, dataStart + size);
		offset = dataStart + Math.ceil(size / 512) * 512;
		if (type === 'x') { paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1]; continue; }
		if (type === 'g') { continue; }
		const rawName = paxPath ?? (prefix ? `${prefix}/${text(dataStart - 512, 100)}` : text(dataStart - 512, 100));
		paxPath = undefined;
		const name = rawName.replace(/^(\.\/)+/, '');
		if (type === '0' && wanted.has(name)) { files.set(name, Buffer.from(data)); }
	}
	return files;
}

/** HTTPS GET with bounded redirects, size and time. Redirects must stay on HTTPS. */
function downloadArchive(url: string, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let request: ReturnType<typeof https.get> | undefined;
		const finish = (error: Error | undefined, body?: Buffer) => {
			if (settled) { return; }
			settled = true; clearTimeout(deadline);
			if (error) { request?.destroy(); reject(error); } else { resolve(body!); }
		};
		const deadline = setTimeout(() => finish(new Error('download deadline exceeded')), DOWNLOAD_DEADLINE_MS);
		const get = (target: string, redirects: number) => {
			if (!target.startsWith('https://')) { finish(new Error('refused a non-HTTPS URL')); return; }
			request = https.get(target, { headers: { Accept: 'application/octet-stream', 'User-Agent': 'unity-cursor-toolkit' } }, response => {
				const status = response.statusCode ?? 0;
				if (status >= 300 && status < 400 && response.headers.location) {
					response.resume();
					if (redirects >= MAX_REDIRECTS) { finish(new Error('too many redirects')); return; }
					get(new URL(response.headers.location, target).toString(), redirects + 1);
					return;
				}
				if (status !== 200) { response.resume(); finish(new Error(`HTTP ${status}`)); return; }
				const chunks: Buffer[] = [];
				let bytes = 0;
				response.on('data', (chunk: Buffer) => {
					bytes += chunk.length;
					if (bytes > maxBytes) { finish(new Error('download exceeded the pinned size')); return; }
					chunks.push(chunk);
				});
				response.once('end', () => finish(undefined, Buffer.concat(chunks)));
				response.once('error', error => finish(error));
				response.once('aborted', () => finish(new Error('download was interrupted')));
			});
			request.once('error', error => finish(error));
		};
		get(url, 0);
	});
}

function sha256(content: Buffer): string {
	return crypto.createHash('sha256').update(content).digest('hex');
}

function errorMessage(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	const message = error instanceof Error ? error.message : String(error);
	return code && !message.includes(code) ? `${code} ${message}` : message;
}
