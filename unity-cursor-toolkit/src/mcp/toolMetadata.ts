/**
 * Shared MCP metadata helpers for agent-facing tool descriptions.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import type { ToolAnnotations } from '../core/interfaces';

export const MCP_READ_ONLY_ENV = 'UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY';

const MUTATING_TOOLS = {
	run_tests: true,
	manage_asset: true,
	manage_component: true,
	manage_gameobject: true,
	manage_material: true,
	play_mode: true,
	editor_lifecycle: true,
	execute_menu_item: true,
	editor_validation: true,
	game_command: true,
	build_trigger: true,
	clear_console: true,
	profiler_snapshot: true,
	session_monitor: true,
	unity_context: true,
	viewport_stream: true
} as const;

const READ_ONLY_TOOLS = {
	// The Pipeline provider applies policy to each command before backend calls.
	'pipeline.commands': true,
	list_tests: true,
	project_info: true,
	coreclr_migration: true,
	screenshot: true,
	read_console: true,
	resolve_meta: true
} as const;

const READ_ONLY_ACTIONS: Record<string, readonly string[]> = {
	manage_scene: ['getHierarchy'],
	manage_gameobject: ['find'],
	manage_component: ['getProperties'],
	editor_lifecycle: ['status', 'getCodeOptimization'],
	editor_validation: ['list', 'status'],
	game_command: ['list', 'status'],
	session_monitor: ['status', 'events', 'timeline', 'compare', 'read', 'watch', 'unwatch'],
	profiler_snapshot: ['current', 'listSessions', 'readSession', 'readConsoleTranscript', 'discoverCounters'],
	unity_context: ['query', 'read', 'summary'],
	viewport_stream: ['status']
};

const DEFAULT_ACTIONS: Record<string, string> = {
	editor_lifecycle: 'status',
	editor_validation: 'sync_and_compile',
	game_command: 'list',
	profiler_snapshot: 'current',
	session_monitor: 'status',
	unity_context: 'summary',
	viewport_stream: 'status'
};

const DESTRUCTIVE_ACTIONS: Record<string, readonly string[]> = {
	manage_asset: ['delete'],
	manage_gameobject: ['destroy'],
	editor_lifecycle: ['saveAndQuit'],
	profiler_snapshot: ['clearSessions']
};

export function withDryRunProperty(properties: Record<string, unknown>): Record<string, unknown> {
	return {
		...properties,
		dryRun: {
			type: 'boolean',
			description: 'When true, return the Unity command that would run without sending it to Unity.'
		}
	};
}

export function isToolCallClassified(toolName: string, args: Record<string, unknown>): boolean {
	toolName = toolkitLocalName(toolName);
	if (toolName === 'batch_execute') {
		return Array.isArray(args.operations) && args.operations.every((operation: unknown) => {
			if (typeof operation !== 'object' || operation == null) { return false; }
			const op = operation as { tool?: unknown; args?: unknown };
			return typeof op.tool === 'string' && typeof op.args === 'object' && op.args != null
				&& !Array.isArray(op.args) && isToolCallClassified(op.tool, op.args as Record<string, unknown>);
		});
	}
	return Object.prototype.hasOwnProperty.call(MUTATING_TOOLS, toolName)
		|| Object.prototype.hasOwnProperty.call(READ_ONLY_TOOLS, toolName)
		|| Object.prototype.hasOwnProperty.call(READ_ONLY_ACTIONS, toolName);
}

// Only toolkit-qualified names share the legacy toolkit policy tables.
function toolkitLocalName(toolName: string): string {
	return toolName.startsWith('toolkit.') ? toolName.slice('toolkit.'.length) : toolName;
}

export function getToolAnnotations(toolName: string): ToolAnnotations {
	toolName = toolkitLocalName(toolName);
	return {
		title: toToolTitle(toolName),
		readOnlyHint: isAlwaysReadOnlyTool(toolName),
		destructiveHint: canBeDestructiveTool(toolName),
		idempotentHint: isUsuallyIdempotentTool(toolName),
		openWorldHint: false
	};
}

export function isDryRun(args: Record<string, unknown>): boolean {
	return args.dryRun === true;
}

export function isMutatingToolCall(toolName: string, args: Record<string, unknown>): boolean {
	toolName = toolkitLocalName(toolName);
	if (toolName === 'batch_execute') {
		const operations = args.operations;
		if (Array.isArray(operations)) {
			return operations.some((operation: unknown) => {
				if (typeof operation !== 'object' || operation == null) {
					return true;
				}
				const op = operation as { tool?: unknown; args?: unknown };
				return typeof op.tool !== 'string'
					|| typeof op.args !== 'object'
					|| op.args == null
					|| isMutatingToolCall(op.tool, op.args as Record<string, unknown>);
			});
		}
		return true;
	}

	if (isAlwaysReadOnlyTool(toolName)) {
		return false;
	}

	const readOnlyActions = READ_ONLY_ACTIONS[toolName];
	if (Array.isArray(readOnlyActions)) {
		const action = typeof args.action === 'string' ? args.action : DEFAULT_ACTIONS[toolName] ?? '';
		return readOnlyActions.includes(action) === false;
	}

	return !isToolCallClassified(toolName, args) || (MUTATING_TOOLS as Record<string, boolean>)[toolName] === true;
}

export function isDestructiveToolCall(toolName: string, args: Record<string, unknown>): boolean {
	toolName = toolkitLocalName(toolName);
	if (toolName === 'batch_execute') {
		const operations = args.operations;
		return Array.isArray(operations) && operations.some((operation: unknown) => {
			if (typeof operation !== 'object' || operation == null) {
				return false;
			}
			const op = operation as { tool?: unknown; args?: unknown };
			return typeof op.tool === 'string'
				&& typeof op.args === 'object'
				&& op.args != null
				&& isDestructiveToolCall(op.tool, op.args as Record<string, unknown>);
		});
	}

	const destructiveActions = DESTRUCTIVE_ACTIONS[toolName];
	if (!Array.isArray(destructiveActions)) {
		return false;
	}

	const action = typeof args.action === 'string' ? args.action : '';
	return destructiveActions.includes(action);
}

function isAlwaysReadOnlyTool(toolName: string): boolean {
	return (READ_ONLY_TOOLS as Record<string, boolean>)[toolName] === true;
}

function canBeDestructiveTool(toolName: string): boolean {
	return toolName === 'manage_asset'
		|| toolName === 'manage_gameobject'
		|| toolName === 'editor_lifecycle'
		|| toolName === 'batch_execute'
		|| toolName === 'clear_console'
		|| toolName === 'profiler_snapshot';
}

function isUsuallyIdempotentTool(toolName: string): boolean {
	return toolName === 'project_info'
		|| toolName === 'editor_validation'
		|| toolName === 'read_console'
		|| toolName === 'resolve_meta'
		|| toolName === 'unity_context';
}

function toToolTitle(toolName: string): string {
	return toolName
		.split('_')
		.map((part) => part.length === 0 ? part : part[0].toUpperCase() + part.slice(1))
		.join(' ');
}

export function isMcpReadOnlyMode(): boolean {
	const value = process.env[MCP_READ_ONLY_ENV];
	return value === '1' || value === 'true';
}

export function readOnlyRefusalMessage(tool: string, origin: string): string {
	return `Tool '${tool}' (origin ${origin}) is blocked because ${MCP_READ_ONLY_ENV}=1.`;
}
