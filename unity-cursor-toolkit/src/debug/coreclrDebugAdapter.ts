/**
 * `unity-coreclr` debug type: attach configuration resolution and the inline
 * adapter factory for CoreCLR Unity Editors and Development Players.
 *
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 */

import * as vscode from 'vscode';
import type { IConnectionManager } from '../core/interfaces';
import { RuntimeCapabilityError } from '../core/runtimeCapabilities';
import {
	CoreClrDebugSession,
	resolveCoreClrAttachArguments,
	type CoreClrAttachTarget,
	type CoreClrDebuggerResolver,
	type CoreClrDebugSessionOptions
} from './coreclrDebugSession';
import { CoreClrPlayerTargetError, resolveCoreClrPlayerTarget, verifyCoreClrPlayerTarget } from './coreclrPlayerTarget';

export const CORECLR_DEBUG_TYPE = 'unity-coreclr';

export type CoreClrConnection = Pick<IConnectionManager, 'getRuntimeCapabilities' | 'getVerifiedProjectPath' | 'getVerifiedEditorPid'>;

/**
 * Returns the Editor bound to the current connection. Never scans processes:
 * without a handshake-supplied editorPid the attach is refused.
 */
export function resolveCoreClrAttachTarget(connection: CoreClrConnection): CoreClrAttachTarget {
	const runtime = connection.getRuntimeCapabilities();
	if (!runtime.isCoreCLR) {
		throw new RuntimeCapabilityError('coreclrDebugger', 'Mono is active. The CoreCLR debugger is unavailable. Use the Unity Mono debugger.');
	}
	const projectPath = connection.getVerifiedProjectPath();
	if (!projectPath) {
		throw new RuntimeCapabilityError('projectPath', 'The Unity connection is not verified for the linked project. Use Start/Attach to connect to the linked Unity Editor first.');
	}
	const processId = connection.getVerifiedEditorPid();
	if (processId == null) {
		throw new RuntimeCapabilityError('editorPid', 'The Unity Editor did not report editorPid. The CoreCLR debugger cannot select the Editor. Update the Unity package and reconnect.');
	}
	return { processId, projectPath };
}

/** For a DebugConfigurationProvider: fills processId and projectPath from the bound Editor, refuses others. */
export function resolveCoreClrDebugConfiguration(
	config: vscode.DebugConfiguration,
	connection: CoreClrConnection
): vscode.DebugConfiguration {
	return resolveCoreClrAttachArguments(config, resolveCoreClrAttachTarget(connection));
}

async function resolvePlayerConfigurationTarget(config: vscode.DebugConfiguration) {
	if (typeof config.playerPath !== 'string' || config.playerPath.trim() === '') {
		throw new CoreClrPlayerTargetError('invalid_build', 'Select a Development Player or set playerPath to its executable or build directory.');
	}
	const target = await resolveCoreClrPlayerTarget([config.playerPath], { processId: config.processId });
	if (config.playerStartedAt != null && config.playerStartedAt !== target.startedAt) {
		throw new CoreClrPlayerTargetError('target_mismatch', 'The selected Development Player restarted. Attach to the new instance.');
	}
	return target;
}

export async function resolveCoreClrPlayerDebugConfiguration(config: vscode.DebugConfiguration): Promise<vscode.DebugConfiguration> {
	const target = await resolvePlayerConfigurationTarget(config);
	return {
		...resolveCoreClrAttachArguments(config, target),
		playerPath: target.executablePath,
		playerStartedAt: target.startedAt
	};
}

export class CoreClrDebugAdapterDescriptorFactory implements vscode.DebugAdapterDescriptorFactory {

	public constructor(
		private readonly connection: CoreClrConnection,
		private readonly resolveExecutable: CoreClrDebuggerResolver,
		private readonly sessionOptions: CoreClrDebugSessionOptions = {}
	) {}

	public createDebugAdapterDescriptor(session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
		const config = session.configuration;
		if (config.target === 'player') return this.createPlayerDescriptor(config);
		const target = resolveCoreClrAttachTarget(this.connection);
		resolveCoreClrAttachArguments(config, target);
		const adapter = new CoreClrDebugSession(target, this.resolveExecutable, this.sessionOptions);
		return new vscode.DebugAdapterInlineImplementation(adapter);
	}

	private async createPlayerDescriptor(config: vscode.DebugConfiguration): Promise<vscode.DebugAdapterDescriptor> {
		const target = await resolvePlayerConfigurationTarget(config);
		resolveCoreClrAttachArguments(config, target);
		const adapter = new CoreClrDebugSession({ processId: target.processId }, this.resolveExecutable, {
			...this.sessionOptions,
			verifyTarget: () => verifyCoreClrPlayerTarget(target)
		});
		return new vscode.DebugAdapterInlineImplementation(adapter);
	}
}
