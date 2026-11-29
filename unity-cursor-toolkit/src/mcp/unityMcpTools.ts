/**
 * Unity MCP Tools -- IToolProvider that proxies tool calls to Unity
 * over the TCP connection. Each tool sends a command to Unity's MCPBridge
 * and returns the result.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import type { IToolProvider, ICommandSender, ToolCallContext, ToolDefinition, ToolResult } from '../core/interfaces';
import { buildBatchmodeCommandPlan, runBatchmodeGameCommand, shouldUseEditorBatchmode } from './gameCommandBatchmode';
import type { EditorRecoveryMonitor } from './editorRecoveryMonitor';
import { getToolAnnotations, isDryRun, isMutatingToolCall, withDryRunProperty } from './toolMetadata';
import { resolveProjectRoot } from './standaloneProjectTools';

export class UnityMcpTools implements IToolProvider {

	public readonly toolGroupName = 'unity';

	private readonly commandSender: ICommandSender;

	constructor(commandSender: ICommandSender, private readonly projectRoot: () => string | undefined = resolveProjectRoot, private readonly recovery?: EditorRecoveryMonitor) {
		this.commandSender = commandSender;
	}

	public getTools(): ToolDefinition[] {
		return [
			{
				name: 'coreclr_migration',
				title: 'CoreCLR Migration',
				description: 'Read-only source scan, Markdown report, or migration rules. Optionally inspect loaded user static field metadata through Unity.',
				inputSchema: {
					type: 'object',
					properties: {
						action: { type: 'string', enum: ['scan', 'report', 'rules'] },
						includeStatics: { type: 'boolean', description: 'For scan/report, include loaded user static field metadata. Requires a matching connected Unity project. Defaults to false.' }
					},
					required: ['action']
				},
				annotations: getToolAnnotations('coreclr_migration')
			},
			{
				name: 'manage_scene',
				title: 'Manage Scene',
				description: 'Manage Unity scenes: get hierarchy, load, save, or create a scene.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['getHierarchy', 'load', 'save', 'create'] },
						scenePath: { type: 'string', description: 'Scene asset path (for load/create)' },
						path: { type: 'string', description: 'Alias for scenePath' }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('manage_scene')
			},
			{
				name: 'manage_gameobject',
				title: 'Manage GameObject',
				description: 'Create, find, destroy, or transform GameObjects in the active scene.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['create', 'find', 'destroy', 'setTransform', 'setParent'] },
						name: { type: 'string' },
						instanceId: { type: 'number', description: 'Object ID for Editors before Unity 6.5.' },
						entityId: { type: 'string', description: 'Opaque object ID returned by Unity 6.5 or newer. Takes precedence over instanceId.' },
						position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } } },
						rotation: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' }, w: { type: 'number' } } },
						scale: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } } },
						parentName: { type: 'string' },
						parentInstanceId: { type: 'number', description: 'Parent ID for Editors before Unity 6.5.' },
						parentEntityId: { type: 'string', description: 'Opaque parent object ID returned by Unity 6.5 or newer.' }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('manage_gameobject')
			},
			{
				name: 'manage_component',
				title: 'Manage Component',
				description: 'Add, remove, or inspect components on a GameObject.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['add', 'remove', 'getProperties', 'setProperty'] },
						gameObjectName: { type: 'string' },
						instanceId: { type: 'number', description: 'Object ID for Editors before Unity 6.5.' },
						entityId: { type: 'string', description: 'Opaque object ID returned by Unity 6.5 or newer. Takes precedence over instanceId.' },
						componentType: { type: 'string' },
						propertyName: { type: 'string' },
						propertyValue: { type: 'string' }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('manage_component')
			},
			{
				name: 'manage_asset',
				title: 'Manage Asset',
				description: 'Import, move, rename, delete, or refresh Unity assets.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['import', 'move', 'rename', 'delete', 'refresh'] },
						path: { type: 'string' },
						newPath: { type: 'string' },
						source: { type: 'string' },
						dest: { type: 'string' },
						newName: { type: 'string' }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('manage_asset')
			},
			{
				name: 'manage_material',
				title: 'Manage Material',
				description: 'Create materials or set material properties (color, float, texture).',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['create', 'setColor', 'setFloat', 'setTexture'] },
						path: { type: 'string' },
						propertyName: { type: 'string' },
						property: { type: 'string', description: 'Alias for propertyName' },
						color: { type: 'object', properties: { r: { type: 'number' }, g: { type: 'number' }, b: { type: 'number' }, a: { type: 'number' } } },
						value: { type: 'number' },
						texturePath: { type: 'string' }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('manage_material')
			},
			{
				name: 'play_mode',
				title: 'Play Mode',
				description: 'Control Unity play mode: enter, exit, pause, or step.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['enter', 'exit', 'pause', 'step'] }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('play_mode')
			},
			{
				name: 'editor_lifecycle',
				title: 'Editor Lifecycle',
				description: 'Inspect save state, save and quit Unity safely, or read and change Code Optimization.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: {
							type: 'string',
							enum: ['status', 'save', 'saveAndQuit', 'getCodeOptimization', 'setCodeOptimization'],
							description: 'Use saveAndQuit instead of terminating a user editor process.'
						},
						mode: { type: 'string', enum: ['Debug', 'Release'], description: 'Required for setCodeOptimization.' }
					}),
					required: ['action']
				},
				annotations: getToolAnnotations('editor_lifecycle')
			},
			{
				name: 'execute_menu_item',
				title: 'Execute Menu Item',
				description: 'Execute any Unity menu command by its path (e.g. "Window/General/Console").',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						menuPath: { type: 'string', description: 'Full menu path' }
					}),
					required: ['menuPath']
				},
				annotations: getToolAnnotations('execute_menu_item')
			},
			{
				name: 'screenshot',
				title: 'Screenshot',
				description: 'Capture the current game or scene view. Returns the file path of the screenshot.',
				inputSchema: { type: 'object', properties: {} },
				annotations: getToolAnnotations('screenshot')
			},
			{
				name: 'project_info',
				title: 'Project Info',
				description: 'Get Unity project info: version, active scene, build target, platform, play mode state.',
				inputSchema: { type: 'object', properties: {} },
				annotations: getToolAnnotations('project_info')
			},
			{
				name: 'editor_validation',
				title: 'Editor Validation',
				description: 'Regenerate Unity project files, request script compilation, and poll the latest validation result.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: {
							type: 'string',
							enum: ['list', 'status', 'sync_project_files', 'request_compile', 'sync_and_compile', 'recover'],
							description: 'Editor validation action. Defaults to sync_and_compile.'
						}
					})
				},
				annotations: getToolAnnotations('editor_validation')
			},
			{
				name: 'game_command',
				title: 'Game Command',
				description: 'List, schedule, poll, or cancel game-authored runtime commands and workflows registered inside the Unity project.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: { type: 'string', enum: ['list', 'run', 'status', 'cancel'], description: 'Game command action. Defaults to list.' },
						commandName: { type: 'string', description: 'Registered command name for action run.' },
						name: { type: 'string', description: 'Alias for commandName.' },
						runId: { type: 'string', description: 'Run id returned by action run, used by status and cancel.' },
						id: { type: 'string', description: 'Alias for runId.' },
						args: { type: 'object', description: 'Command-specific argument object forwarded to the registered Unity handler.' },
						host: { type: 'string', enum: ['editor', 'editorBatchmode', 'player', 'auto'], description: 'Execution host. Defaults to auto/editor bridge behavior.' },
						unityPath: { type: 'string', description: 'Unity executable path for host editorBatchmode.' },
						timeoutMs: { type: 'number', description: 'Batchmode timeout in milliseconds. Defaults to 120000.' }
					})
				},
				annotations: getToolAnnotations('game_command')
			},
			{
				name: 'profiler_snapshot',
				title: 'Profiler Snapshot',
				description: 'Capture the current Unity profiler session plus a compact whole-console transcript artifact, list retained sessions, read the session or console transcript, save a session, clear temp sessions, or discover available counters.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						action: {
							type: 'string',
							enum: ['current', 'listSessions', 'readSession', 'readConsoleTranscript', 'saveSession', 'clearSessions', 'discoverCounters'],
							description: 'Profiler snapshot action. Defaults to current.'
						},
						sessionId: { type: 'string', description: 'Session id for readSession, readConsoleTranscript, or saveSession.' },
						id: { type: 'string', description: 'Alias for sessionId.' },
						includeConsole: { type: 'boolean', description: 'Include compact whole-console transcript artifact metadata and grouped error summary in current snapshots. Defaults to true.' },
						includeRaw: { type: 'boolean', description: 'Include raw frame arrays and full configured detail.' },
						includeSaved: { type: 'boolean', description: 'Include saved sessions when listing, or also clear saved sessions with clearSessions. Defaults to false.' },
						format: { type: 'string', enum: ['json', 'markdown'], description: 'Return current snapshot as JSON object or Markdown content.' },
						limit: { type: 'number', description: 'Maximum counters returned by discoverCounters.' }
					})
				},
				annotations: getToolAnnotations('profiler_snapshot')
			},
			{
				name: 'build_trigger',
				title: 'Build Trigger',
				description: 'Trigger a Unity build with specified settings.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						buildPath: { type: 'string', description: 'Output path for the build' },
						path: { type: 'string', description: 'Alias for buildPath' },
						buildTarget: { type: 'number', description: 'Unity BuildTarget enum value. Defaults to the active editor target.' },
						development: { type: 'boolean', description: 'Development build flag' }
					})
				},
				annotations: getToolAnnotations('build_trigger')
			},
			{
				name: 'batch_execute',
				title: 'Batch Execute',
				description: 'Execute multiple tool calls in sequence. If any fails, the batch stops.',
				inputSchema: {
					type: 'object',
					properties: withDryRunProperty({
						operations: {
							type: 'array',
							items: {
								type: 'object',
								properties: {
									tool: { type: 'string' },
									args: { type: 'object' }
								},
								required: ['tool', 'args']
							}
						}
					}),
					required: ['operations']
				},
				annotations: getToolAnnotations('batch_execute')
			}
		];
	}

	public async handleToolCall(name: string, args: Record<string, unknown>, context?: ToolCallContext): Promise<ToolResult> {
		if (name.startsWith('toolkit.')) { name = name.slice('toolkit.'.length); }
		if (['test_runner', 'list_tests', 'run_tests'].includes(name)) {
			return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: {
				code: 'capability_unavailable', message: 'Test tools require a direct call through the shared test provider.',
				recovery: 'Call list_tests or run_tests directly; they cannot be nested in batch_execute.'
			} }) }], isError: true };
		}
		if (name === 'coreclr_migration') {
			try {
				const { handleMigrationTool } = await import('../migration/tools');
				return await handleMigrationTool(args, this.projectRoot(), this.commandSender);
			} catch (error) {
				return { content: [{ type: 'text', text: JSON.stringify({
					errorCode: (error as { code?: string })?.code ?? 'SCAN_FAILED',
					error: error instanceof Error ? error.message : String(error)
				}) }], isError: true };
			}
		}

		if (name === 'batch_execute') {
			return this.handleBatchExecute(args, context);
		}

		// SessionMonitorTools advertises this tool and relays its Editor-owned actions here.
		if (name !== 'session_monitor' && !this.getTools().some(tool => tool.name === name)) {
			return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: {
				code: 'unknown_tool', message: 'Unknown toolkit batch tool: ' + name
			} }) }], isError: true };
		}

		if (name === 'editor_validation' && args.action === 'recover' && args.dryRun !== true && this.recovery) {
			return { content: [{ type: 'text', text: JSON.stringify(this.recovery.recover()) }] };
		}

		const unityArgs = UnityMcpTools.normalizeToolArgs(name, args);
		if (name === 'game_command' && shouldUseEditorBatchmode(unityArgs)) {
			return this.handleEditorBatchmodeGameCommand(args, unityArgs, context?.signal);
		}

		if (isDryRun(args) && isMutatingToolCall(name, args)) {
			return UnityMcpTools.buildDryRunResult(name, unityArgs);
		}

		const result = await this.commandSender.request('mcpToolCall', { toolName: name, args: unityArgs });

		if (result == null) {
			this.recovery?.recover('unity_timeout');
			return {
				content: [{ type: 'text', text: `Unity did not respond. Is the project connected and the MCPBridge installed?` }],
				isError: true
			};
		}

		const resultPayload = result.result;
		const observed = UnityMcpTools.parseResult(resultPayload ?? result);
		if (observed) this.recovery?.observe(name, observed);
		const resultText = typeof resultPayload === 'string'
			? resultPayload
			: JSON.stringify(resultPayload ?? result);
		const isError = result.error === true || UnityMcpTools.isUnityErrorResult(observed);

		return {
			content: [{ type: 'text', text: resultText }],
			isError
		};
	}

	private static parseResult(value: unknown): Record<string, unknown> | undefined {
		if (typeof value === 'string') {
			try { value = JSON.parse(value) as unknown; } catch { return undefined; }
		}
		return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
	}

	private static isUnityErrorResult(result: unknown): boolean {
		return typeof result === 'object'
			&& result != null
			&& (result as { success?: unknown }).success === false;
	}

	public static normalizeToolArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
		let normalized: Record<string, unknown>;
		switch (name) {
			case 'manage_scene':
				normalized = UnityMcpTools.normalizeSceneArgs(args);
				break;
			case 'manage_asset':
				normalized = UnityMcpTools.normalizeAssetArgs(args);
				break;
			case 'manage_material':
				normalized = UnityMcpTools.normalizeMaterialArgs(args);
				break;
			case 'manage_gameobject':
				normalized = UnityMcpTools.normalizeGameObjectArgs(args);
				break;
			case 'manage_component':
				normalized = UnityMcpTools.normalizeComponentArgs(args);
				break;
			case 'build_trigger':
				normalized = UnityMcpTools.withAlias(args, 'buildPath', 'path');
				break;
			case 'profiler_snapshot':
				normalized = UnityMcpTools.withAlias(args, 'sessionId', 'id');
				break;
			case 'game_command':
				normalized = UnityMcpTools.normalizeGameCommandArgs(args);
				break;
			default:
				normalized = args;
				break;
		}
		return UnityMcpTools.stripControlArgs(normalized);
	}

	private static buildDryRunResult(name: string, args: Record<string, unknown>): ToolResult {
		return {
			content: [{
				type: 'text',
				text: JSON.stringify({
					success: true,
					dryRun: true,
					command: 'mcpToolCall',
					toolName: name,
					args
				})
			}]
		};
	}

	private static stripControlArgs(args: Record<string, unknown>): Record<string, unknown> {
		if (args.dryRun == null) {
			return args;
		}

		const normalized = { ...args };
		delete normalized.dryRun;
		return normalized;
	}

	private static normalizeSceneArgs(args: Record<string, unknown>): Record<string, unknown> {
		return UnityMcpTools.withAlias(args, 'scenePath', 'path');
	}

	private static normalizeAssetArgs(args: Record<string, unknown>): Record<string, unknown> {
		const normalized = { ...args };
		const action = String(normalized.action ?? '');
		if (normalized.newPath != null) {
			if (action === 'move') {
				normalized.source ??= normalized.path;
				normalized.dest ??= normalized.newPath;
			}
			if (action === 'rename') {
				normalized.newName ??= UnityMcpTools.basenameWithoutExtension(normalized.newPath);
			}
		}
		return normalized;
	}

	private static normalizeMaterialArgs(args: Record<string, unknown>): Record<string, unknown> {
		const normalized = UnityMcpTools.withAlias(args, 'propertyName', 'property');
		const color = UnityMcpTools.colorToArray(normalized.color);
		if (color) {
			normalized.color = color;
		}
		return normalized;
	}

	private static normalizeGameObjectArgs(args: Record<string, unknown>): Record<string, unknown> {
		const normalized = { ...args };
		const position = UnityMcpTools.vectorToArray(normalized.position, ['x', 'y', 'z']);
		const rotation = UnityMcpTools.vectorToArray(normalized.rotation, ['x', 'y', 'z', 'w'], [0, 0, 0, 1]);
		const scale = UnityMcpTools.vectorToArray(normalized.scale, ['x', 'y', 'z']);

		if (position) {
			normalized.position = position;
		}
		if (rotation) {
			normalized.rotation = rotation;
		}
		if (scale) {
			normalized.localScale = scale;
			delete normalized.scale;
		}

		return normalized;
	}

	private static normalizeComponentArgs(args: Record<string, unknown>): Record<string, unknown> {
		const normalized = UnityMcpTools.withAlias(args, 'gameObjectName', 'name');
		if (normalized.propertyName != null && normalized.propertyPath == null) {
			normalized.propertyPath = normalized.propertyName;
		}
		if (normalized.propertyValue != null) {
			const value = normalized.propertyValue;
			if (typeof value === 'number') {
				normalized.valueNumber = value;
			} else if (typeof value === 'boolean') {
				normalized.valueBool = value;
			} else {
				normalized.valueString = String(value);
			}
		}
		return normalized;
	}

	/**
	 * Adds legacy aliases used by Unity-side command handlers so callers can use
	 * either the descriptive MCP schema names or shorter command ids.
	 */
	private static normalizeGameCommandArgs(args: Record<string, unknown>): Record<string, unknown> {
		let normalized = UnityMcpTools.withAlias(args, 'commandName', 'name');
		normalized = UnityMcpTools.withAlias(normalized, 'runId', 'id');
		return normalized;
	}

	private static withAlias(args: Record<string, unknown>, from: string, to: string): Record<string, unknown> {
		if (args[from] == null || args[to] != null) {
			return args;
		}
		return { ...args, [to]: args[from] };
	}

	private static vectorToArray(value: unknown, keys: string[], defaults?: number[]): number[] | null {
		if (Array.isArray(value)) {
			return value.map(Number);
		}
		if (typeof value !== 'object' || value == null) {
			return null;
		}

		const record = value as Record<string, unknown>;
		return keys.map((key, index) => UnityMcpTools.toNumber(record[key], defaults?.[index] ?? 0));
	}

	private static colorToArray(value: unknown): number[] | null {
		return UnityMcpTools.vectorToArray(value, ['r', 'g', 'b', 'a'], [0, 0, 0, 1]);
	}

	private static toNumber(value: unknown, fallback: number): number {
		if (typeof value === 'number' && Number.isFinite(value)) {
			return value;
		}
		if (typeof value === 'string') {
			const parsed = Number(value);
			if (Number.isFinite(parsed)) {
				return parsed;
			}
		}
		return fallback;
	}

	private static basenameWithoutExtension(value: unknown): string | undefined {
		if (typeof value !== 'string' || value.length === 0) {
			return undefined;
		}

		const fileName = value.split(/[\\/]/).pop();
		if (fileName == null || fileName.length === 0) {
			return undefined;
		}

		const lastDot = fileName.lastIndexOf('.');
		return lastDot > 0 ? fileName.slice(0, lastDot) : fileName;
	}

	private async handleBatchExecute(args: Record<string, unknown>, context?: ToolCallContext): Promise<ToolResult> {
		const operations = args.operations as Array<{ tool: string; args: Record<string, unknown> }>;
		if (!Array.isArray(operations) || operations.length === 0) {
			return { content: [{ type: 'text', text: 'No operations provided.' }], isError: true };
		}

		// Validate every operation before a dry-run plan or any Unity forwarding.
		const pendingOperations = [...operations];
		for (const op of pendingOperations) {
			const name = typeof op?.tool === 'string' ? op.tool.replace(/^toolkit\./, '') : '';
			if (!op || typeof op.args !== 'object' || op.args == null || Array.isArray(op.args)
				|| !this.getTools().some(tool => tool.name === name) || ['list_tests', 'run_tests', 'test_runner'].includes(name)
				|| (name === 'batch_execute' && (!Array.isArray(op.args.operations) || op.args.operations.length === 0))) {
				return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: {
					code: 'capability_unavailable', message: 'Batch operations require toolkit tools; test tools must be called directly.'
				} }) }], isError: true };
			}
			if (name === 'batch_execute') {
				pendingOperations.push(...op.args.operations as Array<{ tool: string; args: Record<string, unknown> }>);
			}
		}
		if (isDryRun(args) && isMutatingToolCall('batch_execute', args)) {
			return UnityMcpTools.buildDryRunResult('batch_execute', {
				operations: operations.map((op) => ({
					tool: op.tool,
					args: UnityMcpTools.normalizeToolArgs(op.tool.replace(/^toolkit\./, ''), op.args)
				}))
			});
		}

		const results: string[] = [];

		for (let i = 0; i < operations.length; i++) {
			const op = operations[i];
			const result = await this.handleToolCall(op.tool, op.args, context);

			if (result.isError) {
				results.push(`[${i + 1}/${operations.length}] ${op.tool}: FAILED - ${result.content[0]?.text}`);
				results.push(`Batch stopped at operation ${i + 1}.`);
				return { content: [{ type: 'text', text: results.join('\n') }], isError: true };
			}

			results.push(`[${i + 1}/${operations.length}] ${op.tool}: ${result.content[0]?.text}`);
		}

		return { content: [{ type: 'text', text: results.join('\n') }] };
	}

	private async handleEditorBatchmodeGameCommand(originalArgs: Record<string, unknown>, unityArgs: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
		const action = typeof unityArgs.action === 'string' ? unityArgs.action : 'list';
		if (action !== 'list' && action !== 'run') {
			return {
				content: [{ type: 'text', text: JSON.stringify({ success: false, error: `game_command host editorBatchmode supports list and run, not ${action}.` }) }],
				isError: true
			};
		}

		try {
			if (isDryRun(originalArgs)) {
				const plan = await buildBatchmodeCommandPlan(unityArgs);
				return {
					content: [{
						type: 'text',
						text: JSON.stringify({
							success: true,
							dryRun: true,
							host: 'editorBatchmode',
							batchmode: plan
						}, null, 2)
					}]
				};
			}

			const result = await runBatchmodeGameCommand(unityArgs, signal);
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
				isError: result.success === false
			};
		} catch (error) {
			return {
				content: [{ type: 'text', text: JSON.stringify({ success: false, error: error instanceof Error ? error.message : String(error) }) }],
				isError: true
			};
		}
	}
}
