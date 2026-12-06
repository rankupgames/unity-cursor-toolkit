import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { IToolProvider, ToolCallContext, ToolDefinition, ToolResult } from '../core/interfaces';
import { UnityCliAdapter } from '../core/unityCliAdapter';
import type { UnityCliResult } from '../core/unityCliAdapter';
import { parseUnityProjectVersion } from '../core/unityEditorLauncher';
import { PipelineAudit, PipelineAuditError, normalizePipelineNativeCode } from '../core/pipelineAudit';
import type { PipelineAuditClassification, PipelineAuditCompletion } from '../core/pipelineAudit';
import { PIPELINE_CATALOG_PAGE_SIZE, PIPELINE_COMMAND_REVIEWS, PIPELINE_EXECUTION_CLI, PIPELINE_EXECUTION_SOURCES,
	PIPELINE_EXECUTION_VERSION, PIPELINE_SDK_ASSEMBLY, pipelineCommandArguments, pipelineDeletionIdentity, samePipelinePath } from '../core/pipelineCommandPolicy';
import { readOnlyRefusalMessage } from './toolMetadata';
import policy = require('../core/pipelinePolicy.json');

export const PIPELINE_COMMAND_NAMES = [...policy.commands.map(command => command.name), ...PIPELINE_COMMAND_REVIEWS.keys()];
const PACKAGE_ID = 'com.unity.pipeline';
const MAX_BYTES = 1024 * 1024;
const REVIEWED = new Map(policy.commands.map(command => [command.name, command]));
type ObjectValue = Record<string, unknown>;
type Metadata = { projectPath: string; editorVersion: string; pipelineVersion: string; cliVersion: string; fingerprint: string; verifiedSources: boolean };
const object = (value: unknown): ObjectValue | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : null;

function classification(command: unknown): PipelineAuditClassification {
	if (typeof command === 'string') {
		const review = PIPELINE_COMMAND_REVIEWS.get(command);
		if (review) { return review.classification; }
	}
	const risk = typeof command === 'string' ? REVIEWED.get(command)?.risk : undefined;
	return risk === 'read-only' ? 'read_only' : risk === 'policy-escape' ? 'escape'
		: risk === 'mutating' || risk === 'destructive' ? risk : 'unknown';
}
function text(payload: ObjectValue): ToolResult {
	return { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(payload.success === false ? { isError: true } : {}) };
}
function refuse(code: string, message: string, details: ObjectValue = {}): PipelineAuditCompletion<ToolResult> {
	return { value: text({ success: false, origin: 'pipeline', executionEligible: false, executed: false, ...details,
		error: { code, message } }), outcome: 'refused', code };
}
function readBounded(file: string): string {
	const namedFile = () => {
		const stat = fs.lstatSync(file, { bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES) || !samePipelinePath(fs.realpathSync(file), file)) {
			throw new Error('Invalid metadata');
		}
		return stat;
	};
	const before = namedFile();
	const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
	try {
		const sameFile = (stat: fs.BigIntStats) => stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino
			&& stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
		if (!sameFile(fs.fstatSync(fd, { bigint: true })) || !sameFile(namedFile())) { throw new Error('Metadata changed'); }
		const bytes = Buffer.alloc(Number(before.size) + 1);
		let length = 0;
		while (length < bytes.length) {
			const read = fs.readSync(fd, bytes, length, bytes.length - length, length);
			if (read === 0) { break; }
			length += read;
		}
		if (length !== Number(before.size) || !sameFile(namedFile())) { throw new Error('Metadata changed'); }
		return bytes.toString('utf8', 0, length);
	} finally { fs.closeSync(fd); }
}
function metadata(projectPath: string): Metadata {
	const root = fs.realpathSync(projectPath);
	if (!fs.statSync(path.join(root, 'Assets')).isDirectory()) { throw new Error('Invalid project'); }
	const versionText = readBounded(path.join(root, 'ProjectSettings', 'ProjectVersion.txt'));
	const editorVersion = parseUnityProjectVersion(versionText);
	if (!editorVersion || Number(editorVersion.split('.')[0]) < 6000) { throw new Error('Invalid Editor version'); }
	const manifestText = readBounded(path.join(root, 'Packages', 'manifest.json'));
	const lockText = readBounded(path.join(root, 'Packages', 'packages-lock.json'));
	const manifest = object(JSON.parse(manifestText));
	const lock = object(JSON.parse(lockText));
	const requested = object(manifest?.dependencies)?.[PACKAGE_ID];
	const dependency = object(object(lock?.dependencies)?.[PACKAGE_ID]);
	if ((requested !== policy.pipelineVersion && requested !== PIPELINE_EXECUTION_VERSION) || dependency?.version !== requested
		|| dependency?.source !== 'registry' || dependency?.depth !== 0 || dependency?.url !== 'https://packages.unity.com'
		|| fs.existsSync(path.join(root, 'Packages', PACKAGE_ID))) { throw new Error('pipeline_pin_mismatch'); }
	const cache = path.join(root, 'Library', 'PackageCache');
	const candidates = fs.readdirSync(cache).filter(name => name.startsWith(PACKAGE_ID + '@'));
	const matches: Array<{ directory: string; text: string }> = [];
	for (const candidate of candidates) {
		const directory = path.join(cache, candidate);
		const packageText = readBounded(path.join(directory, 'package.json'));
		const pkg = object(JSON.parse(packageText));
		if (pkg?.name === PACKAGE_ID && pkg.version === requested) { matches.push({ directory, text: packageText }); }
	}
	if (matches.length !== 1) { throw new Error('pipeline_pin_mismatch'); }
	const fingerprint = createHash('sha256').update(versionText).update(manifestText).update(lockText).update(matches[0].text);
	let verifiedSources = false;
	if (requested === PIPELINE_EXECUTION_VERSION && editorVersion.startsWith('6000.')) {
		try {
			verifiedSources = samePipelinePath(fs.realpathSync(matches[0].directory), matches[0].directory)
				&& Object.entries(PIPELINE_EXECUTION_SOURCES).every(([relative, sha256]) => {
					const file = path.join(matches[0].directory, relative);
					const source = readBounded(file);
					fingerprint.update(source);
					return createHash('sha256').update(source).digest('hex') === sha256;
				});
		} catch { verifiedSources = false; }
	}
	return { projectPath: root, editorVersion, pipelineVersion: requested,
		cliVersion: requested === PIPELINE_EXECUTION_VERSION ? PIPELINE_EXECUTION_CLI : policy.cliVersion,
		verifiedSources, fingerprint: fingerprint.digest('hex') };
}
function samePath(candidate: unknown, expected: string): boolean {
	if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) { return false; }
	try {
		const actual = fs.realpathSync(candidate);
		return samePipelinePath(actual, expected);
	} catch { return false; }
}
function catalog(data: unknown, port: number): ObjectValue[] | null {
	const value = object(data), target = object(value?.target);
	if (!value || !target || target.host !== '127.0.0.1' || target.port !== port
		|| !Array.isArray(value.tools) || value.tools.length > 512 || value.count !== value.tools.length) { return null; }
	try { if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) { return null; } } catch { return null; }
	const names = new Set<string>();
	const tools: ObjectValue[] = [];
	for (const entry of value.tools) {
		const tool = object(entry);
		if (!tool || typeof tool.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(tool.name)
			|| names.has(tool.name) || typeof tool.description !== 'string' || tool.description.length > 8192
			|| typeof tool.group !== 'string' || tool.group.length > 128 || !Array.isArray(tool.parameters) || tool.parameters.length > 128) { return null; }
		names.add(tool.name);
		const parameters: ObjectValue[] = [], parameterNames = new Set<string>();
		for (const entry of tool.parameters) {
			const parameter = object(entry);
			if (!parameter || typeof parameter.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(parameter.name)
				|| parameterNames.has(parameter.name) || typeof parameter.type !== 'string' || parameter.type.length > 128
				|| typeof parameter.required !== 'boolean' || typeof parameter.description !== 'string' || parameter.description.length > 8192
				|| !Object.prototype.hasOwnProperty.call(parameter, 'default')) { return null; }
			parameterNames.add(parameter.name);
			parameters.push({ name: parameter.name, type: parameter.type, required: parameter.required,
				description: parameter.description, default: parameter.default });
		}
		const reviewed = REVIEWED.get(tool.name), risk = classification(tool.name);
		tools.push({ name: tool.name, description: tool.description, group: tool.group, schema: { parameters },
			classification: risk, classificationEvidence: reviewed ? 'reviewed SDK implementation; runtime handler unverified' : 'unreviewed runtime handler',
			...(reviewed ? { reviewedSource: reviewed.source, rationale: reviewed.rationale } : {}),
			executionEligible: false, reason: risk === 'unknown' ? 'unknown_command' : risk === 'read_only' ? 'provenance_unverified' : 'policy_refused' });
	}
	return tools;
}

function reviewedCatalog(entries: unknown[], local: Metadata, readOnly: boolean): ObjectValue[] | null {
	const ids = new Set<string>();
	const tools: ObjectValue[] = [];
	for (const entry of entries) {
		const row = object(entry);
		if (!row || typeof row.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(row.name)
			|| (row.group !== null && (typeof row.group !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(row.group)))
			|| typeof row.description !== 'string' || row.description.length > 8192 || typeof row.schema !== 'string' || row.schema.length > 65536
			|| !Array.isArray(row.parameters) || row.parameters.length > 128) { return null; }
		let schema: ObjectValue | null;
		try { schema = object(JSON.parse(row.schema)); } catch { return null; }
		if (!schema) { return null; }
		const id = row.group === null ? row.name : row.group + '.' + row.name;
		if (ids.has(id) || row.command !== (row.group === null ? row.name : row.group + ' ' + row.name)) { return null; }
		ids.add(id);
		const parameters: ObjectValue[] = [], parameterNames = new Set<string>();
		for (const item of row.parameters) {
			const parameter = object(item);
			if (!parameter || typeof parameter.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(parameter.name)
				|| parameterNames.has(parameter.name) || typeof parameter.type !== 'string' || parameter.type.length > 128 || typeof parameter.required !== 'boolean'
				|| typeof parameter.description !== 'string' || parameter.description.length > 8192
				|| !Object.prototype.hasOwnProperty.call(parameter, 'defaultValue')) { return null; }
			parameterNames.add(parameter.name);
			parameters.push({ name: parameter.name, type: parameter.type, required: parameter.required,
				description: parameter.description, default: parameter.defaultValue });
		}
		const review = PIPELINE_COMMAND_REVIEWS.get(id);
		const builtIn = row.package === PIPELINE_SDK_ASSEMBLY;
		const risk = builtIn ? review?.classification ?? 'unknown' : 'unknown';
		const policyRefused = !!review && (!review.parameters || (readOnly && risk !== 'read_only'));
		const executionEligible = builtIn && !!review?.parameters && local.verifiedSources
			&& !policyRefused
			&& row.readOnly === (risk === 'read_only') && row.destructive === (risk === 'destructive')
			&& JSON.stringify(parameters.map(parameter => [parameter.name, parameter.type, parameter.required])) === JSON.stringify(review.parameters);
		tools.push({ name: id, description: row.description, group: row.group, schema: { ...schema, parameters },
			classification: risk, classificationEvidence: builtIn && review ? 'reviewed SDK implementation' : 'unreviewed runtime handler',
			executionEligible, ...(!executionEligible ? { reason: risk === 'unknown' ? 'unknown_command' : policyRefused ? 'policy_refused' : 'provenance_unverified' } : {}) });
	}
	return tools;
}

function confirmsResult(command: string, value: unknown, args: ObjectValue, local: Metadata): boolean {
	const result = object(value);
	switch (command) {
		case 'editor.status':
			return result?.unityVersion === local.editorVersion && samePath(result.projectPath, local.projectPath);
		case 'authoring.get_root':
			return typeof result?.root === 'string' && /^Assets(?:\/[^\x00-\x1f]+)?$/.test(result.root);
		case 'authoring.set_root':
			return result?.root === args.root;
		case 'gameobject.get_selection':
			return Array.isArray(value);
		case 'gameobject.set_selection':
			return Array.isArray(value) && value.length === 0;
		case 'asset.read_text':
			return result?.assetPath === args.path && typeof result?.contents === 'string' && Number.isInteger(result.bytes)
				&& Number(result.bytes) >= 0 && Number(result.bytes) <= Number(args['max-bytes'] ?? 65536);
		case 'asset.delete':
			return result?.assetPath === args.asset && !fs.existsSync(path.join(local.projectPath, String(args.asset)));
		default: return false;
	}
}

/** Direct Pipeline CLI composition with command-aware audit and read-only policy. */
export class PipelineMcpTools implements IToolProvider {
	readonly toolGroupName = 'Pipeline';
	constructor(private readonly adapter: Pick<UnityCliAdapter, 'probe' | 'invoke'> = new UnityCliAdapter(process.env.UNITY_CURSOR_TOOLKIT_PIPELINE_CLI_PATH),
		private readonly audit = new PipelineAudit(process.env.UNITY_CURSOR_TOOLKIT_PIPELINE_AUDIT_PATH, PIPELINE_COMMAND_NAMES),
		private readonly readOnly = true) {}

	getTools(): ToolDefinition[] {
		return [{ name: 'commands', description: 'Discover Pipeline commands for an exact pinned project and Editor. Run reviewed first-party commands on Pipeline 1.0.1. Use qualified names and confirm asset deletion or authoring root changes.',
			inputSchema: { type: 'object', additionalProperties: false, properties: {
				action: { type: 'string', enum: ['list', 'run'] }, projectPath: { type: 'string', description: 'Absolute Unity project path.' },
				editorPid: { type: 'integer', minimum: 1 }, command: { type: 'string' }, args: { type: 'object' },
				dryRun: { type: 'boolean' }, timeoutMs: { type: 'integer', minimum: 1, maximum: 120000 }
			}, required: ['action', 'projectPath', 'editorPid'] }, annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } }];
	}

	async handleToolCall(name: string, args: Record<string, unknown>, context?: ToolCallContext): Promise<ToolResult> {
		const request = object(args), risk = request?.action === 'list' ? 'read_only' : classification(request?.command);
		let dispatchAttempted = false;
		try {
			return await this.audit.withInvocation({ action: request?.dryRun === true ? 'plan' : request?.action === 'list' ? 'list' : 'run',
				command: typeof request?.command === 'string' ? request.command : undefined, classification: risk }, async () => {
				const completed = await this.handle(name, request, () => { dispatchAttempted = true; }, context);
				return { ...completed, classification: risk };
			});
		} catch (error) {
			return refuse(error instanceof PipelineAuditError ? error.code : 'backend_error',
				'Pipeline invocation could not finish. Check the explicit audit file and pinned CLI; no alternate backend is used.',
				dispatchAttempted ? { dispatched: true, executed: null } : {}).value;
		}
	}

	private async handle(name: string, args: ObjectValue | null, onDispatch: () => void, context?: ToolCallContext): Promise<PipelineAuditCompletion<ToolResult>> {
		if (name !== 'commands' && name !== 'pipeline.commands') { return refuse('unknown_tool', 'Unknown Pipeline tool.'); }
		if (!args || Object.keys(args).some(key => !['action', 'projectPath', 'editorPid', 'command', 'args', 'dryRun', 'timeoutMs'].includes(key))
			|| typeof args.action !== 'string' || !['list', 'run'].includes(args.action) || typeof args.projectPath !== 'string' || !path.isAbsolute(args.projectPath)
			|| /[\0\r\n]/.test(args.projectPath) || !Number.isSafeInteger(args.editorPid) || (args.editorPid as number) <= 0
			|| (args.dryRun !== undefined && typeof args.dryRun !== 'boolean')
			|| (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || (args.timeoutMs as number) < 1 || (args.timeoutMs as number) > 120000))
			|| (args.command !== undefined && (typeof args.command !== 'string' || !/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(args.command)))
			|| (args.args !== undefined && !object(args.args)) || (args.action === 'run' && !args.command)
			|| (args.action === 'list' && (args.command !== undefined || args.args !== undefined))) {
			return refuse('invalid_arguments', 'Provide the approved action, absolute project path, positive Editor PID, and bounded arguments.');
		}
		try { if (args.args !== undefined && Buffer.byteLength(JSON.stringify(args.args)) > 65536) { throw new Error('Bound'); } }
		catch { return refuse('invalid_arguments', 'Command arguments must be a bounded JSON object.'); }
		if (context?.signal?.aborted) { return refuse('cancelled', 'Pipeline invocation was cancelled before backend traffic.'); }
		let local: Metadata;
		try { local = metadata(args.projectPath); }
		catch (error) { return refuse((error as Error).message === 'pipeline_pin_mismatch' ? 'pipeline_pin_mismatch' : 'project_metadata_invalid',
			'Project version, manifest, lock, and one resolved official Pipeline package must match the reviewed pin.'); }
		const modern = local.pipelineVersion === PIPELINE_EXECUTION_VERSION;
		const details = { action: args.action, dryRun: args.dryRun === true, projectPath: local.projectPath,
			editorPid: args.editorPid, editorVersion: local.editorVersion, cliVersion: local.cliVersion, pipelineVersion: local.pipelineVersion };
		const command = args.action === 'run' ? args.command as string : undefined;
		const readOnlyReason = command && this.readOnly ? readOnlyRefusalMessage(`pipeline.commands / ${command}`, 'pipeline') : undefined;
		if (args.action === 'run' && !modern) {
			const risk = classification(command), code = risk === 'unknown' ? 'unknown_command' : risk === 'read_only' ? 'provenance_unverified' : 'policy_refused';
			return { ...refuse(code, risk === 'read_only' ? 'The pinned catalog does not attest the selected handler. Execution is disabled.'
				: readOnlyReason ?? (risk === 'unknown' ? 'This command has no reviewed SDK classification.' : 'This reviewed command class is refused by Pipeline policy.'),
				{ ...details, command, classification: risk, targetVerified: false }) };
		}
		const commandArgs = object(args.args) ?? {};
		const review = command === undefined ? undefined : PIPELINE_COMMAND_REVIEWS.get(command);
		let nativeArgs: string[] | undefined;
		let deletionIdentity: string | undefined;
		if (command !== undefined) {
			const scoped = { ...details, command, classification: review?.classification ?? 'unknown', targetVerified: false };
			if (!review) { return refuse('unknown_command', readOnlyReason ?? 'This command has no reviewed SDK classification.', scoped); }
			const mutatingPlan = args.dryRun === true && review.classification === 'mutating';
			if (!review.parameters || (this.readOnly && review.classification !== 'read_only' && !mutatingPlan)) {
				return refuse('policy_refused', readOnlyReason ?? 'Pipeline policy refused this command class.', scoped);
			}
			if (!local.verifiedSources) { return refuse('provenance_unverified', 'The resolved Pipeline sources do not match the reviewed execution pin.', scoped); }
			if ((review.classification === 'destructive' || review.classification === 'escape') && args.dryRun !== true && commandArgs.confirm !== true) {
				return refuse('confirmation_required', 'This command requires explicit args.confirm=true after reviewing a dry run.', scoped);
			}
			if (command === 'asset.delete') {
				const identity = pipelineDeletionIdentity(local.projectPath, commandArgs.asset);
				if (!identity) { return refuse('invalid_arguments', 'Provide a regular asset file inside this project.', scoped); }
				deletionIdentity = identity;
			}
			const validated = pipelineCommandArguments(command, commandArgs, local.projectPath);
			if (!validated) { return refuse('invalid_arguments', 'Provide exactly the reviewed arguments and a valid asset path inside this project.', scoped); }
			nativeArgs = validated;
		}
		if (args.dryRun === true) {
			const plan = ['probe pinned CLI', 'verify exact project, PID and Editor version', 'list catalog from verified port'];
			if (command) { plan.push('verify the first-party command and run it directly'); }
			return { value: text({ success: true, origin: 'pipeline', ...details, executed: false, targetVerified: false,
				executionEligible: false, reason: 'provenance_unverified', ...(command ? { command, classification: review?.classification } : {}), plan }),
				outcome: 'success', code: 'ok' };
		}
		const deadline = Date.now() + (typeof args.timeoutMs === 'number' ? args.timeoutMs : 30000);
		const options = () => ({ readOnly: true, cwd: local.projectPath, signal: context?.signal, timeoutMs: deadline - Date.now() });
		const interrupted = (): PipelineAuditCompletion<ToolResult> | undefined => context?.signal?.aborted
			? refuse('cancelled', 'Pipeline invocation was cancelled before the next diagnostic.', details)
			: Date.now() >= deadline ? refuse('timed_out', 'Pipeline discovery exceeded its total deadline.', details) : undefined;
		const nativeFailure = (result: Extract<UnityCliResult, { ok: false }>): PipelineAuditCompletion<ToolResult> => {
			const nativeCode = normalizePipelineNativeCode(result.error.nativeCode);
			const exitCode = result.exitCode ?? undefined;
			return { value: text({ success: false, origin: 'pipeline', executionEligible: false, executed: false, ...details,
				error: { code: result.error.code, message: 'Pinned CLI diagnostic failed (' + result.error.code + '); no fallback is used.', nativeCode, exitCode } }),
				outcome: 'failure', code: result.error.code, nativeCode, exitCode };
		};
		{ const stopped = interrupted(); if (stopped) { return stopped; } }
		const probe = await this.adapter.probe(options(), local.cliVersion);
		if (!probe.ok) { return nativeFailure(probe); }
		if (probe.data.version !== local.cliVersion) { return refuse('version_mismatch', 'CLI probe must match the reviewed exact version.', details); }
		{ const stopped = interrupted(); if (stopped) { return stopped; } }
		const before = await this.adapter.invoke('status', ['--project-path', local.projectPath], options());
		if (!before.ok) { return nativeFailure(before); }
		const port = this.targetPort(before.data, local, args.editorPid as number);
		if (port === null) { return refuse('target_unverified', 'CLI status did not prove one exact ready project, PID and Editor version.', details); }
		{ const stopped = interrupted(); if (stopped) { return stopped; } }
		let tools: ObjectValue[] | null;
		let catalogExitCode: number | undefined;
		if (modern) {
			const entries: unknown[] = [];
			let total: number | undefined;
			do {
				const stopped = interrupted(); if (stopped) { return stopped; }
				const page = await this.adapter.invoke('command', ['--pid', String(args.editorPid), '--detail', 'full',
					'--limit', String(PIPELINE_CATALOG_PAGE_SIZE), '--offset', String(entries.length)], options());
				if (!page.ok) { return nativeFailure(page); }
				catalogExitCode = page.exitCode ?? undefined;
				const data = object(page.data);
				if (!data || !Array.isArray(data.commands) || !Number.isInteger(data.total) || Number(data.total) < 0 || Number(data.total) > 512
					|| data.offset !== entries.length || data.limit !== PIPELINE_CATALOG_PAGE_SIZE || data.count !== data.commands.length
					|| (total !== undefined && total !== data.total)
					|| data.commands.length !== Math.min(PIPELINE_CATALOG_PAGE_SIZE, Number(data.total) - entries.length)) {
					return refuse('invalid_catalog', 'The pinned CLI did not return a complete bounded catalog page.', details);
				}
				total = Number(data.total);
				entries.push(...data.commands);
			} while (entries.length < total);
			tools = reviewedCatalog(entries, local, this.readOnly);
		} else {
			const listed = await this.adapter.invoke('list', ['--project-path', local.projectPath], options());
			if (!listed.ok) { return nativeFailure(listed); }
			catalogExitCode = listed.exitCode ?? undefined;
			tools = catalog(listed.data, port);
		}
		if (!tools) { return refuse('invalid_catalog', 'The bounded command catalog must have unique names and valid schemas.', details); }
		{ const stopped = interrupted(); if (stopped) { return stopped; } }
		const after = await this.adapter.invoke('status', ['--project-path', local.projectPath], options());
		if (!after.ok) { return nativeFailure(after); }
		try {
			if (this.targetPort(after.data, local, args.editorPid as number) !== port || metadata(local.projectPath).fingerprint !== local.fingerprint) {
				return refuse('target_unverified', 'Project metadata or Editor identity changed during discovery.', details);
			}
		} catch { return refuse('target_unverified', 'Project metadata changed during discovery.', details); }
		{ const stopped = interrupted(); if (stopped) { return stopped; } }
		if (command && nativeArgs && review) {
			const selected = tools.find(tool => tool.name === command);
			const scoped = { ...details, command, classification: review.classification, targetVerified: true };
			if (selected?.executionEligible !== true) { return refuse('provenance_unverified', 'The live catalog did not match the reviewed first-party command.', scoped); }
			if (JSON.stringify(pipelineCommandArguments(command, commandArgs, local.projectPath)) !== JSON.stringify(nativeArgs)
				|| (deletionIdentity !== undefined && pipelineDeletionIdentity(local.projectPath, commandArgs.asset) !== deletionIdentity)) {
				return refuse('invalid_arguments', 'The command arguments or selected asset changed before execution.', scoped);
			}
			const nativeOptions = options();
			if (nativeOptions.timeoutMs <= 0) { return refuse('timed_out', 'Pipeline exceeded its deadline before execution.', scoped); }
			onDispatch();
			const invoked = await this.adapter.invoke('command', ['--pid', String(args.editorPid), '--timeout',
				String(Math.max(1, Math.floor(nativeOptions.timeoutMs / 1000))), command, ...nativeArgs],
				{ ...nativeOptions, readOnly: review.classification === 'read_only' });
			const outcome = { ...scoped, dispatched: true, executionEligible: true };
			if (!invoked.ok) {
				const nativeCode = normalizePipelineNativeCode(invoked.error.nativeCode), exitCode = invoked.exitCode ?? undefined;
				return { value: text({ success: false, origin: 'pipeline', ...outcome, executed: null,
					error: { code: invoked.error.code, message: 'Pipeline did not return a confirmed result.', nativeCode, exitCode } }),
					outcome: 'failure', code: invoked.error.code, nativeCode, exitCode, editorVersion: local.editorVersion, editorPid: args.editorPid as number };
			}
			let resultError: string | undefined;
			const resultOptions = options();
			if (context?.signal?.aborted) { resultError = 'cancelled'; }
			else if (resultOptions.timeoutMs <= 0) { resultError = 'timed_out'; }
			else {
				const status = await this.adapter.invoke('status', ['--project-path', local.projectPath], resultOptions);
				try {
					if (context?.signal?.aborted) { resultError = 'cancelled'; }
					else if (Date.now() >= deadline) { resultError = 'timed_out'; }
					else if (!status.ok || this.targetPort(status.data, local, args.editorPid as number) !== port
						|| metadata(local.projectPath).fingerprint !== local.fingerprint) { resultError = 'target_unverified'; }
					else if (!confirmsResult(command, invoked.data, commandArgs, local)) { resultError = 'invalid_output'; }
				} catch { resultError = 'target_unverified'; }
			}
			if (resultError) {
				return { value: text({ success: false, origin: 'pipeline', ...outcome, targetVerified: false, executed: null,
					error: { code: resultError, message: 'Pipeline dispatched the command but its outcome could not be verified.' } }),
					outcome: 'failure', code: resultError, exitCode: invoked.exitCode ?? undefined };
			}
			return { value: text({ success: true, origin: 'pipeline', ...outcome, executed: true, result: invoked.data }),
				outcome: 'success', code: 'ok', editorVersion: local.editorVersion, editorPid: args.editorPid as number, exitCode: invoked.exitCode ?? undefined };
		}
		const executionEligible = tools.some(tool => tool.executionEligible === true);
		return { value: text({ success: true, origin: 'pipeline', ...details, targetVerified: true, executionEligible,
			...(!executionEligible ? { reason: 'provenance_unverified' } : {}), commands: tools, count: tools.length }), outcome: 'success', code: 'ok',
			editorVersion: local.editorVersion, editorPid: args.editorPid as number, exitCode: catalogExitCode };
	}

	private targetPort(data: unknown, local: Metadata, pid: number): number | null {
		// beta.12 status filters by substring; list can choose a different match unless identity is unique.
		const status = object(data);
		if (status?.count !== 1 || !Array.isArray(status.instances) || status.instances.length !== 1) { return null; }
		const instance = object(status.instances[0]);
		return instance?.pid === pid && instance.version === local.editorVersion && instance.state === 'ready'
			&& samePath(instance.project, local.projectPath) && Number.isInteger(instance.port)
			&& (instance.port as number) > 0 && (instance.port as number) <= 65535 ? instance.port as number : null;
	}
}
