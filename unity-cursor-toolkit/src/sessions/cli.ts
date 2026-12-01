#!/usr/bin/env node

/** Read existing profiler artifacts without connecting to or starting Unity. */
import * as fs from 'fs/promises';
import * as path from 'path';
import { DuplicateJsonFieldError, parseUniqueJson } from '../core/uniqueJson';

type JsonObject = Record<string, unknown>;
type Rule = (value: unknown) => boolean;
type ErrorCode = 'invalid_arguments' | 'not_found' | 'unsafe_path' | 'too_large' | 'invalid_artifact' | 'read_failed' | 'output_exists';
const MAX_BYTES = 64 * 1024 * 1024; // Matches the recorder's temporary artifact budget.
const SESSION_ROOT = ['Library', 'UnityCursorToolkit', 'ProfilerSessions'];
const USAGE = 'Usage: sessions <list|read|console> --project <Unity-project> [--scope saved|temp] [--id <session-id>]\n'
	+ '       sessions compare --project <Unity-project> --id <before-id> --other-id <after-id> [--other-project <Unity-project>]\n'
	+ '       sessions export --project <Unity-project> --id <session-id> --out <new-folder> [--include-console]\n'
	+ 'Default scope: saved. Clipboard captures use temp until explicitly saved. Output is JSON.\n';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const FRAME_TIMINGS = ['cpuFrameTimeMs', 'gpuFrameTimeMs', 'cpuMainThreadFrameTimeMs',
	'cpuRenderThreadFrameTimeMs', 'cpuMainThreadPresentWaitTimeMs'] as const;
type FrameTiming = Record<(typeof FRAME_TIMINGS)[number], number>;
type Metric = {
	category: string; name: string; unit: string; timingNanoseconds: boolean;
	valid: boolean; count: number; min: number; max: number; avg: number; values?: number[];
};
type Summary = { status: 'recorded' | 'missing' | 'invalid' | 'empty'; sampleCount: number; min: number | null; max: number | null; avg: number | null };

class SessionError extends Error {
	constructor(readonly code: ErrorCode, message: string) { super(message); }
}

const object = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const text: Rule = value => typeof value === 'string';
const nonempty: Rule = value => typeof value === 'string' && value.length > 0;
const boolean: Rule = value => typeof value === 'boolean';
const finite: Rule = value => typeof value === 'number' && Number.isFinite(value);
const count: Rule = value => finite(value) && Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 2147483647;
const timestamp: Rule = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,7}Z$/.test(value) && Number.isFinite(Date.parse(value));
const array = (rule: Rule): Rule => value => Array.isArray(value) && value.every(rule);
const shape = (required: Record<string, Rule>, optional: Record<string, Rule> = {}): Rule => value => object(value)
	&& Object.entries(required).every(([key, rule]) => Object.prototype.hasOwnProperty.call(value, key) && rule(value[key]))
	&& Object.keys(value).every(key => Object.prototype.hasOwnProperty.call(required, key)
		|| (Object.prototype.hasOwnProperty.call(optional, key) && optional[key](value[key])));
const fields = (names: readonly string[], rule: Rule): Record<string, Rule> => Object.fromEntries(names.map(name => [name, rule]));
const logType: Rule = value => ['log', 'warning', 'error', 'exception', 'assert'].includes(value as string);
const occurrence = shape({ index: count, timestampUtc: timestamp, elapsedMs: finite });
const group = shape({ ...fields(['key', 'message', 'firstFrame', 'stackTrace'], text), type: logType,
	...fields(['count', 'firstIndex', 'lastIndex'], count), firstTimestampUtc: timestamp, lastTimestampUtc: timestamp, timeline: array(occurrence) });
const errorGroup = shape({ ...fields(['count', 'firstIndex', 'lastIndex'], count), firstTimestampUtc: timestamp, lastTimestampUtc: timestamp });
const dictionary = (rule: Rule): Rule => value => object(value) && Object.values(value).every(rule);
const metric = shape({ ...fields(['category', 'name', 'unit', 'error'], text), valid: boolean, timingNanoseconds: boolean,
	count, ...fields(['last', 'min', 'max', 'avg'], finite) }, { values: array(finite) });
const sessionRule = shape({
	...fields(['id', 'unityVersion'], nonempty), ...fields(['startedUtc', 'capturedUtc'], timestamp),
	mode: value => value === 'play' || value === 'editor',
	...fields(['activeScene', 'bottleneck', 'sessionPath', 'consoleTranscriptPath'], text),
	...fields(['consoleEntryCount', 'consoleErrorGroupCount', 'frameBufferLength'], count),
	...fields(['consoleTrimmed', 'isPlaying', 'isPaused', 'isCompiling', 'hierarchyEnabled', 'deepProfiling', 'frameTimingStatsEnabled'], boolean),
	metrics: array(metric), warnings: array(text),
	frameTimings: array(shape(fields(FRAME_TIMINGS, finite))),
	hotFrames: array(shape({ frameIndex: count, threadName: text, cpuFrameTimeMs: finite, gpuFrameTimeMs: finite })),
	hotPaths: array(shape({ name: text, path: text, framesSeen: count, ...fields(['totalTimeMs', 'selfTimeMs', 'maxTimeMs', 'gcBytes', 'calls'], finite) }))
}, { loadedScenes: array(shape({ name: text, path: text, isActive: boolean })) });
const transcriptRule = shape({ sessionId: nonempty, startedUtc: timestamp, capturedUtc: timestamp, transcriptPath: text,
	trimmed: boolean, entryCount: count, groupCount: count, errorGroupCount: count,
	entries: array(shape({ index: count, key: nonempty, type: logType, timestampUtc: timestamp, elapsedMs: finite })),
	groups: dictionary(group), errorGroups: dictionary(errorGroup) });

type Options = {
	action: string; project: string; scope: string; id?: string; otherId?: string; otherProject?: string; out?: string; includeConsole: boolean;
};

function parseOptions(argv: string[]): Options {
	const [action, ...args] = argv;
	if (!['list', 'read', 'console', 'compare', 'export'].includes(action)) {
		throw new SessionError('invalid_arguments', USAGE.trim());
	}
	const keys = ['--project', '--scope', '--id'];
	if (action === 'compare') keys.push('--other-id', '--other-project');
	if (action === 'export') keys.push('--out');
	const values = new Map<string, string>();
	let includeConsole = false;
	for (let index = 0; index < args.length; index++) {
		const key = args[index];
		if (action === 'export' && key === '--include-console' && !includeConsole) {
			includeConsole = true;
			continue;
		}
		const value = args[++index];
		if (!keys.includes(key) || values.has(key) || !value?.trim() || value.startsWith('--')) {
			throw new SessionError('invalid_arguments', 'Options must be known, unique, and have a nonempty value.');
		}
		values.set(key, value);
	}
	const project = values.get('--project'), scope = values.get('--scope') ?? 'saved', id = values.get('--id');
	const otherId = values.get('--other-id'), otherProject = values.get('--other-project');
	if (!project || !['saved', 'temp'].includes(scope) || (action === 'list' ? id !== undefined : !id || !SESSION_ID.test(id))) {
		throw new SessionError('invalid_arguments', 'Specify --project, scope saved or temp, and --id for read, console, or compare.');
	}
	if (action === 'compare' && (scope !== 'saved' || !otherId || !SESSION_ID.test(otherId))) {
		throw new SessionError('invalid_arguments', 'Compare requires two saved capture IDs in --id and --other-id.');
	}
	const out = values.get('--out');
	if (action === 'export' && (scope !== 'saved' || !out)) {
		throw new SessionError('invalid_arguments', 'Export requires one saved capture ID and a new --out folder.');
	}
	return { action, project, scope, id, otherId, otherProject, out, includeConsole };
}

function isWithin(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function artifactPath(directory: string, name: string): Promise<string> {
	const file = path.join(directory, name);
	const info = await fs.lstat(file);
	if (!info.isFile() || info.nlink !== 1 || !isWithin(directory, await fs.realpath(file))) {
		throw new SessionError('unsafe_path', 'Session artifacts must be regular, unlinked files inside the selected storage directory.');
	}
	return file;
}

async function readObject(file: string): Promise<JsonObject> {
	const handle = await fs.open(file, 'r');
	return readHandle().finally(() => handle.close());

	async function readHandle(): Promise<JsonObject> {
		const before = await handle.stat();
		if (!before.isFile() || before.size > MAX_BYTES) throw new SessionError('too_large', 'Artifacts must be regular files no larger than 64 MiB.');
		const buffer = Buffer.alloc(before.size + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		const after = await handle.stat();
		if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
			throw new SessionError('read_failed', 'The artifact changed during the read. Retry after capture completes.');
		}
		const source = buffer.subarray(0, length).toString('utf8');
		if (!Buffer.from(source, 'utf8').equals(buffer.subarray(0, length))) {
			throw new SessionError('invalid_artifact', 'Artifact JSON must use valid UTF-8.');
		}
		const parsed = parseUniqueJson(source);
		if (!object(parsed)) throw new SessionError('invalid_artifact', 'Artifact JSON must contain an object.');
		return parsed;
	}
}

function validateSession(value: JsonObject, id: string): void {
	if (!sessionRule(value) || value.id !== id || Date.parse(value.startedUtc as string) > Date.parse(value.capturedUtc as string)) {
		throw new SessionError('invalid_artifact', 'The session is incomplete, unsupported, or does not match the selected ID.');
	}
}

const unavailable = (status: 'missing' | 'invalid' | 'empty'): Summary => (
	{ status, sampleCount: 0, min: null, max: null, avg: null }
);

function summarizeFrames(frames: FrameTiming[], name: keyof FrameTiming): Summary {
	if (!frames.length) return unavailable('empty');
	// Unity uses zero GPU frame time when GPU timing is unavailable.
	const samples = name === 'gpuFrameTimeMs' ? frames.filter(frame => frame.gpuFrameTimeMs !== 0) : frames;
	if (!samples.length) return unavailable('missing');
	let min = Infinity, max = -Infinity, avg = 0;
	for (const frame of samples) {
		const value = frame[name];
		min = Math.min(min, value);
		max = Math.max(max, value);
		avg += value / samples.length;
	}
	if (!Number.isFinite(avg)) throw new SessionError('invalid_artifact', 'The frame timing average is outside the supported numeric range.');
	return { status: 'recorded', sampleCount: samples.length, min, max, avg };
}

function summarizeMetric(value: Metric | undefined): Summary {
	if (!value) return unavailable('missing');
	if (!value.valid) return unavailable('invalid');
	if (value.values !== undefined && value.values.length !== value.count) {
		throw new SessionError('invalid_artifact', 'A counter sample count does not match its raw values.');
	}
	if (!value.count) return unavailable('empty');
	const { min, max, avg } = value;
	// Unity sums the samples as doubles before dividing by the count.
	const roundoff = Number.EPSILON * Math.max(Math.abs(min), Math.abs(max)) * value.count;
	if (min > max || avg < min - roundoff || avg > max + roundoff) {
		throw new SessionError('invalid_artifact', 'A counter average or range is inconsistent.');
	}
	if (value.values !== undefined) {
		let sampleMin = Infinity, sampleMax = -Infinity, sum = 0;
		for (const sample of value.values) {
			sampleMin = Math.min(sampleMin, sample);
			sampleMax = Math.max(sampleMax, sample);
			sum += sample;
		}
		const sampleAvg = sum / value.count;
		if (sampleMin !== min || sampleMax !== max || !Number.isFinite(sampleAvg) || Math.abs(sampleAvg - avg) > roundoff) {
			throw new SessionError('invalid_artifact', 'A counter summary does not match its raw samples.');
		}
	}
	return { status: 'recorded', sampleCount: value.count, min, max, avg };
}

function pair(before: Summary, after: Summary) {
	const averageDelta = before.avg === null || after.avg === null ? null : after.avg - before.avg;
	if (averageDelta !== null && !Number.isFinite(averageDelta)) {
		throw new SessionError('invalid_artifact', 'The average delta is outside the supported numeric range.');
	}
	return { before, after, averageDelta };
}

function indexMetrics(metrics: Metric[]): Map<string, Metric> {
	const index = new Map<string, Metric>();
	for (const metric of metrics) {
		const key = JSON.stringify([metric.category, metric.name, metric.unit, metric.timingNanoseconds]);
		if (index.has(key)) throw new SessionError('invalid_artifact', 'A capture repeats a counter identity.');
		index.set(key, metric);
	}
	return index;
}

function compareSessions(before: JsonObject, after: JsonObject): JsonObject {
	const first = indexMetrics(before.metrics as Metric[]), second = indexMetrics(after.metrics as Metric[]);
	const keys = [...new Set([...first.keys(), ...second.keys()])].sort();
	const metadata = ({ id, capturedUtc, unityVersion, frameTimingStatsEnabled, frameTimings }: JsonObject) => (
		{ id, capturedUtc, unityVersion, frameTimingStatsEnabled, frameTimingRowCount: (frameTimings as FrameTiming[]).length }
	);
	return {
		before: metadata(before),
		after: metadata(after),
		frameTimings: FRAME_TIMINGS.map(name => ({
			name, unit: 'ms',
			...pair(summarizeFrames(before.frameTimings as FrameTiming[], name), summarizeFrames(after.frameTimings as FrameTiming[], name))
		})),
		counters: keys.map(key => {
			const firstMetric = first.get(key), secondMetric = second.get(key);
			const { category, name, unit, timingNanoseconds } = (firstMetric ?? secondMetric)!;
			return { category, name, unit, timingNanoseconds, ...pair(summarizeMetric(firstMetric), summarizeMetric(secondMetric)) };
		})
	};
}

function validateTranscript(value: JsonObject, session: JsonObject): void {
	if (!transcriptRule(value) || value.sessionId !== session.id || value.startedUtc !== session.startedUtc || value.capturedUtc !== session.capturedUtc) {
		throw new SessionError('invalid_artifact', 'The transcript is incomplete or does not match the selected capture.');
	}
	const entries = value.entries as JsonObject[], groups = value.groups as Record<string, JsonObject>;
	const errors = Object.entries(groups).filter(([, item]) => ['error', 'exception', 'assert'].includes(item.type as string));
	const indices = new Set(entries.map(entry => entry.index));
	const grouped = new Map<string, JsonObject[]>();
	for (const entry of entries) {
		const key = entry.key as string;
		if (!grouped.has(key)) grouped.set(key, []);
		grouped.get(key)!.push(entry);
	}
	const errorGroups = value.errorGroups as Record<string, JsonObject>;
	const summaryFields = ['count', 'firstIndex', 'lastIndex', 'firstTimestampUtc', 'lastTimestampUtc'];
	if (value.entryCount !== entries.length || value.entryCount !== session.consoleEntryCount || indices.size !== entries.length
		|| value.groupCount !== Object.keys(groups).length || value.errorGroupCount !== errors.length
		|| value.errorGroupCount !== session.consoleErrorGroupCount || value.trimmed !== session.consoleTrimmed
		|| Object.keys(errorGroups).length !== errors.length || errors.some(([key]) => !Object.prototype.hasOwnProperty.call(errorGroups, key))
		|| entries.some((entry, index) => index > 0 && (entries[index - 1].index as number) >= (entry.index as number))
		|| entries.some(entry => !Object.prototype.hasOwnProperty.call(groups, entry.key as string) || groups[entry.key as string].type !== entry.type)
		|| Object.entries(groups).some(([key, item]) => {
			const selected = grouped.get(key) ?? [], timeline = item.timeline as JsonObject[];
			const first = selected[0], last = selected[selected.length - 1];
			return !first || item.key !== key || item.count !== selected.length || timeline.length !== selected.length
				|| item.firstIndex !== first.index || item.lastIndex !== last.index
				|| item.firstTimestampUtc !== first.timestampUtc || item.lastTimestampUtc !== last.timestampUtc
				|| timeline.some((point, index) => point.index !== selected[index].index
					|| point.timestampUtc !== selected[index].timestampUtc || point.elapsedMs !== selected[index].elapsedMs)
				|| (Object.prototype.hasOwnProperty.call(errorGroups, key) && summaryFields.some(field => errorGroups[key][field] !== item[field]));
		})) {
		throw new SessionError('invalid_artifact', 'Transcript counts, groups, or entry identities are inconsistent.');
	}
}

async function scopeDirectory(projectPath: string, scope: string): Promise<string> {
	const project = await fs.realpath(path.resolve(projectPath));
	const directory = await fs.realpath(path.join(project, ...SESSION_ROOT, scope));
	if (!isWithin(project, directory) || !(await fs.stat(directory)).isDirectory()) {
		throw new SessionError('unsafe_path', 'Session storage must be a directory inside the selected project.');
	}
	return directory;
}

async function loadSession(directory: string, id: string): Promise<JsonObject> {
	const session = await readObject(await artifactPath(directory, id + '.json'));
	validateSession(session, id);
	return session;
}

async function loadTranscript(directory: string, session: JsonObject): Promise<JsonObject> {
	// Persisted absolute paths are historical metadata, never read destinations.
	const transcript = await readObject(await artifactPath(directory, session.id + '.console.json'));
	validateTranscript(transcript, session);
	return transcript;
}

/** Copy one validated saved capture into a new folder that uses the saved-session layout. */
async function exportSession(directory: string, session: JsonObject, out: string, includeConsole: boolean): Promise<JsonObject> {
	const id = session.id as string;
	indexMetrics(session.metrics as Metric[]).forEach(metric => summarizeMetric(metric));
	FRAME_TIMINGS.forEach(name => summarizeFrames(session.frameTimings as FrameTiming[], name));
	// Source-machine paths are cleared; readers locate the companion transcript by ID.
	const artifacts: Array<[string, JsonObject]> = [[id + '.json', { ...session, sessionPath: '', consoleTranscriptPath: '' }]];
	if (includeConsole) artifacts.push([id + '.console.json', { ...await loadTranscript(directory, session), transcriptPath: '' }]);
	const target = path.resolve(out), name = path.basename(target);
	const parent = await fs.realpath(path.dirname(target)).catch(() => {
		throw new SessionError('not_found', 'The parent folder of --out must exist.');
	});
	if (!name || !(await fs.stat(parent)).isDirectory()) throw new SessionError('invalid_arguments', 'Choose a new folder for --out.');
	const destination = path.join(parent, name);
	if (isWithin(path.dirname(directory), destination)) {
		throw new SessionError('unsafe_path', 'Choose an --out folder outside the project session storage.');
	}
	const staging = await fs.mkdtemp(path.join(parent, '.' + name + '.export-'));
	try {
		const storage = path.join(staging, ...SESSION_ROOT, 'saved');
		await fs.mkdir(storage, { recursive: true });
		for (const [file, value] of artifacts) {
			await fs.writeFile(path.join(storage, file), JSON.stringify(value), { flag: 'wx' });
		}
		const copy = await loadSession(storage, id);
		if (includeConsole) await loadTranscript(storage, copy);
		// Claim the output exclusively before publishing the complete Library directory.
		await fs.mkdir(destination).catch((error: NodeJS.ErrnoException) => {
			if (error.code === 'EEXIST') throw new SessionError('output_exists', 'The --out folder already exists. Choose a new folder.');
			throw error;
		});
		const [library] = SESSION_ROOT;
		await fs.rename(path.join(staging, library), path.join(destination, library)).catch(async (error: unknown) => {
			await fs.rmdir(destination);
			throw error;
		});
	} finally {
		await fs.rm(staging, { recursive: true, force: true });
	}
	return { success: true, id, exportPath: destination, includesConsole: includeConsole };
}

async function execute(argv: string[]): Promise<JsonObject> {
	const options = parseOptions(argv);
	const directory = await scopeDirectory(options.project, options.scope);
	if (options.action === 'list') {
		const names = (await fs.readdir(directory)).filter(name => name.endsWith('.json') && !name.endsWith('.console.json')).sort();
		const sessions: JsonObject[] = [];
		for (const name of names) {
			const file = await artifactPath(directory, name), info = await fs.stat(file);
			sessions.push({ id: name.slice(0, -5), kind: options.scope, path: file, lastWriteUtc: info.mtime.toISOString(), bytes: info.size });
		}
		return { success: true, sessions };
	}
	const id = options.id!;
	const session = await loadSession(directory, id);
	if (options.action === 'read') return { success: true, session };
	if (options.action === 'compare') {
		const otherDirectory = options.otherProject ? await scopeDirectory(options.otherProject, options.scope) : directory;
		const otherId = options.otherId!;
		const other = otherDirectory === directory && otherId === id ? session : await loadSession(otherDirectory, otherId);
		return { success: true, comparison: compareSessions(session, other) };
	}
	if (options.action === 'export') return exportSession(directory, session, options.out!, options.includeConsole);
	return { success: true, id, consoleTranscript: await loadTranscript(directory, session) };
}

if (process.argv.length === 3 && process.argv[2] === '--help') {
	process.stdout.write(USAGE);
} else {
	void Promise.resolve().then(() => execute(process.argv.slice(2))).then(result => {
		process.stdout.write(JSON.stringify(result, null, 2) + '\n');
	}, (error: unknown) => {
		const systemCode = (error as NodeJS.ErrnoException)?.code;
		const failure = error instanceof SessionError ? error
			: error instanceof DuplicateJsonFieldError ? new SessionError('invalid_artifact', 'Artifact JSON contains duplicate fields.')
			: error instanceof SyntaxError ? new SessionError('invalid_artifact', 'Artifact JSON is malformed.')
				: systemCode === 'ENOENT' ? new SessionError('not_found', 'The selected project, storage directory, or artifact does not exist.')
					: new SessionError('read_failed', 'The selected artifact could not be read. Check its permissions and capture state.');
		process.stderr.write(JSON.stringify({ success: false, error: { code: failure.code, message: failure.message } }) + '\n');
		process.exitCode = 1;
	});
}
