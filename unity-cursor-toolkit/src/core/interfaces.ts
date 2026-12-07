/**
 * Core interfaces -- contracts that every module codes against.
 * Core imports nothing from any feature module.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import type { ConnectionInfo, IncomingMessage } from './types';
import type { RuntimeCapabilities } from './runtimeCapabilities';

export interface IModule {
	readonly id: string;
	activate(ctx: ModuleContext): Promise<void>;
	deactivate(): Promise<void>;
}

export interface ModuleContext {
	readonly commandSender: ICommandSender;
	readonly extensionContext: vscode.ExtensionContext;
	readonly connectionManager: IConnectionManager;
	registerMessageHandler(handler: IMessageHandler): void;
	registerToolProvider(provider: IToolProvider): void;
	registerStatusBarContributor(contributor: IStatusBarContributor): void;
	registerCommand(id: string, callback: (...args: unknown[]) => unknown): void;
}

export interface IConnectionManager {
	readonly onStateChanged: vscode.Event<ConnectionInfo>;
	readonly onMessage: vscode.Event<IncomingMessage>;
	readonly info: ConnectionInfo;
	readonly onRuntimeCapabilitiesChanged: vscode.Event<void>;
	getRuntimeCapabilities(): RuntimeCapabilities;
	getVerifiedProjectPath(): string | undefined;
	getVerifiedEditorPid(): number | undefined;
	connect(): Promise<number | null>;
	disconnect(): void;
	send(command: string, payload?: Record<string, unknown>): void;
	pauseHeartbeat(): void;
	resumeHeartbeat(): void;
}

export interface ICommandSender {
	send(command: string, payload?: Record<string, unknown>): void;
	request(command: string, payload?: Record<string, unknown>): Promise<Record<string, unknown> | null>;
}

export interface IMessageHandler {
	readonly commandFilter: string;
	handle(payload: Record<string, unknown>): void;
}

export interface ToolCallContext {
	readonly signal?: AbortSignal;
	readonly reportProgress?: (progress: number, total: number, message?: string) => void;
}

export interface IToolProvider {
	readonly toolGroupName: string;
	getTools(): ToolDefinition[];
	handleToolCall(name: string, args: Record<string, unknown>, context?: ToolCallContext): Promise<ToolResult>;
}

export interface ToolDefinition {
	name: string;
	title?: string;
	description: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	annotations?: ToolAnnotations;
	_meta?: Record<string, unknown>;
}

export interface ToolAnnotations {
	title?: string;
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

export interface ToolResultContent {
	readonly type: string;
	readonly text: string;
}

export interface ToolResult {
	_meta?: Record<string, unknown>;
	content: ToolResultContent[];
	isError?: boolean;
}

export interface IStatusBarContributor {
	readonly group: string;
	getActions(): QuickAccessAction[];
}

export interface QuickAccessAction {
	label: string;
	description?: string;
	command: string;
	args?: unknown[];
}
