import { StandaloneUnityConnection, parsePorts } from '../mcp/standaloneConnection';
import type { UnityEditorLaunchResult } from './unityEditorLauncher';
import { setTimeout as delay } from 'node:timers/promises';

export class UnityEditorStopError extends Error {
	constructor(public readonly code: 'bridge-unavailable' | 'shutdown-blocked' | 'exit-unconfirmed', message: string) {
		super(message);
		this.name = 'UnityEditorStopError';
	}
}

export function shouldStopEditorAfterPanelClose(
	launch: UnityEditorLaunchResult | undefined,
	linkedProjectPath: string | undefined,
	viewportLaunchPending: boolean
): boolean {
	return viewportLaunchPending || (launch?.sessionOwned === true && launch.processError == null && launch.projectPath === linkedProjectPath);
}

export async function stopOwnedUnityEditor(
	launch: UnityEditorLaunchResult,
	version: string,
	{ port, startupDeadline = 0, exitTimeoutMs = 15_000 }: { port?: number; startupDeadline?: number; exitTimeoutMs?: number } = {}
): Promise<boolean> {
	if (!launch.sessionOwned || launch.pid == null || launch.exit == null || launch.processError != null) return false;

	const ports = port == null ? parsePorts(undefined) : [port];
	const bridge = new StandaloneUnityConnection(ports, launch.projectPath, {
		pid: launch.pid,
		version,
		isAlive: () => launch.processError == null
	});
	try {
		let status = await editorLifecycle(bridge, 'status');
		while (status == null && launch.processError == null && Date.now() < startupDeadline) {
			await delay(Math.min(1000, Math.max(0, startupDeadline - Date.now())));
			status = await editorLifecycle(bridge, 'status');
		}
		if (status == null) {
			if (launch.processError != null) return false;
			throw new UnityEditorStopError('bridge-unavailable', 'The owned Unity Editor did not answer. Retry Stop Owned Editor when the bridge is ready.');
		}
		if (status.success !== true || status.isPlaying !== false || status.isCompiling !== false ||
			status.isUpdating !== false || status.prefabStageOpen !== false || status.hasUntitledDirtyScene !== false) {
			throw new UnityEditorStopError('shutdown-blocked', 'Unity must be idle in Edit Mode, with Prefab Mode closed and every dirty scene named. Resolve the Editor state and retry.');
		}
		const save = await editorLifecycle(bridge, 'saveAndQuit');
		if (save?.success !== true || save.quitScheduled !== true) {
			throw new UnityEditorStopError('shutdown-blocked', typeof save?.error === 'string' ? save.error : 'Unity did not confirm a safe save and quit.');
		}

		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const exit = await Promise.race([
				launch.exit,
				new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), exitTimeoutMs); })
			]);
			if (exit?.code !== 0 || exit.signal !== null) {
				throw new UnityEditorStopError('exit-unconfirmed', 'Unity confirmed the save, but a normal Editor exit could not be verified.');
			}
		} finally {
			clearTimeout(timer);
		}
		return true;
	} finally {
		bridge.dispose();
	}
}

async function editorLifecycle(bridge: StandaloneUnityConnection, action: 'status' | 'saveAndQuit'): Promise<Record<string, unknown> | null> {
	const response = await bridge.request('mcpToolCall', { toolName: 'editor_lifecycle', args: { action } });
	if (response?.error === true) return null;
	let result: unknown = response?.result;
	if (typeof result === 'string') {
		try { result = JSON.parse(result); } catch { return null; }
	}
	return typeof result === 'object' && result != null && !Array.isArray(result) ? result as Record<string, unknown> : null;
}
