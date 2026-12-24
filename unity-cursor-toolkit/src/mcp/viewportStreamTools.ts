/**
 * Viewport stream MCP tools backed by Unity frame notifications and local MJPEG.
 */

import * as fs from 'fs/promises';
import * as http from 'http';
import { randomBytes } from 'crypto';
import type { AddressInfo, Socket } from 'net';
import type { ICommandSender, IToolProvider, ToolDefinition, ToolResult } from '../core/interfaces';
import { getToolAnnotations, isDryRun, withDryRunProperty } from './toolMetadata';
import type { StandaloneUnityMessage } from './standaloneConnection';
import {
	createEditorWindowRenderBackend,
	createLocalEditorComputeBackend,
	createPlayerCameraRenderBackend,
	createUnityEditorShellSurface,
	createUnityHostSession,
	createUnityMcpInputRouter,
	type UnityHostSessionSnapshot
} from '../remote-shell/session';

const DEFAULT_BOUNDARY = 'unity-cursor-toolkit-frame';

interface ViewportFrame {
	readonly sessionId: string;
	readonly path?: string;
	readonly data?: string;
	readonly sequence: number;
	readonly width: number;
	readonly height: number;
	readonly timestamp: string;
}

interface ViewportSession {
	readonly sessionId: string;
	readonly startedAt: string;
	readonly host: string;
	readonly fps: number;
	readonly width: number;
	readonly height: number;
	readonly quality: number;
	readonly hostSession: UnityHostSessionSnapshot;
	readonly streamUrl: string;
	latestFrame?: ViewportFrame;
	latestBytes?: Buffer;
	stopRequest?: Promise<boolean>;
}

interface ViewportListener {
	readonly server: http.Server;
	readonly sockets: Set<Socket>;
	readonly port: number;
}

export class ViewportStreamMcpTools implements IToolProvider {

	public readonly toolGroupName = 'viewport';

	private listener: ViewportListener | undefined;
	private serverReady: Promise<ViewportListener> | undefined;
	private readonly clients = new Set<http.ServerResponse>();
	private session: ViewportSession | undefined;
	private disposal: Promise<void> | undefined;
	private readonly pendingStops = new Set<ViewportSession>();

	constructor(private readonly commandSender: ICommandSender) {}

	public getTools(): ToolDefinition[] {
		return [{
			name: 'viewport_stream',
			title: 'Viewport Stream',
			description: 'Start, stop, inspect, or send input to a Unity viewport MJPEG stream.',
			inputSchema: {
				type: 'object',
				properties: withDryRunProperty({
					action: { type: 'string', enum: ['start', 'stop', 'status', 'input'], description: 'Defaults to status.' },
					host: { type: 'string', enum: ['editor', 'player', 'auto'], description: 'Capture host. Defaults to auto.' },
					width: { type: 'number', description: 'Requested capture width. Defaults to 640.' },
					height: { type: 'number', description: 'Requested capture height. Defaults to 360.' },
					fps: { type: 'number', description: 'Requested frame rate. Defaults to 10.' },
					quality: { type: 'number', description: 'JPEG quality 1-100. Defaults to 70.' },
					view: { type: 'string', description: 'Unity viewport surface. Defaults to scene. Built-in editor-window targets: scene, game, inspector, packageManager. Custom EditorWindows may use window:<full-type-name>.' },
					captureMode: { type: 'string', enum: ['editorWindow', 'camera', 'auto'], description: 'editorWindow captures real Unity editor UI; camera keeps the legacy render fallback.' },
					port: { type: 'number', description: 'Local HTTP port. Defaults to an ephemeral port.' },
					inputType: { type: 'string', enum: ['tap', 'swipe', 'pointerDown', 'pointerMove', 'pointerUp', 'sceneDrag', 'sceneZoom', 'wheel', 'mouseDelta', 'key', 'text'], description: 'Input event type for action input.' },
					x: { type: 'number' },
					y: { type: 'number' },
					x2: { type: 'number' },
					y2: { type: 'number' },
					key: { type: 'string' },
					text: { type: 'string' },
					durationMs: { type: 'number' }
				})
			},
			annotations: getToolAnnotations('viewport_stream')
		}];
	}

	public handleUnityMessage(message: StandaloneUnityMessage): void {
		if (message.command !== 'viewportFrame') {
			return;
		}

		const frame = parseFrame(message.payload);
		if (frame == null || this.session == null || frame.sessionId !== this.session.sessionId) {
			return;
		}

		void this.publishFrame(frame);
	}

	public async handleToolCall(name: string, args: Record<string, unknown>): Promise<ToolResult> {
		if (name !== 'viewport_stream') {
			return jsonResult({ success: false, error: `Unknown tool: ${name}` }, true);
		}

		const action = getString(args, 'action', 'status');
		switch (action) {
			case 'start':
				return this.start(args);
			case 'stop':
				return this.stop(args);
			case 'status':
				return jsonResult({ success: true, status: this.getStatus() });
			case 'input':
				return this.input(args);
			default:
				return jsonResult({ success: false, error: `Unknown viewport_stream action: ${action}` }, true);
		}
	}

	public dispose(): Promise<void> {
		return this.disposal ??= this.closeStream().then(stopped => {
			if (!stopped) { throw new Error('Unity did not confirm the viewport stream stopped.'); }
		}).catch(error => {
			this.disposal = undefined;
			throw error;
		});
	}

	private async start(args: Record<string, unknown>): Promise<ToolResult> {
		const sessionId = 'viewport_' + randomBytes(16).toString('hex');
		const width = getPositiveNumber(args, 'width', 640);
		const height = getPositiveNumber(args, 'height', 360);
		const fps = getPositiveNumber(args, 'fps', 10);
		const quality = Math.min(100, Math.max(1, getPositiveNumber(args, 'quality', 70)));
		const host = getString(args, 'host', 'auto');
		const view = getString(args, 'view', 'scene');
		const captureMode = getString(args, 'captureMode', host === 'player' ? 'camera' : 'editorWindow');
		const requestedPort = getPort(args, 'port', 0);

		if (isDryRun(args)) {
			const streamUrl = requestedPort > 0 ? `http://127.0.0.1:${requestedPort}/viewport.mjpg` : undefined;
			return jsonResult({
				success: true,
				dryRun: true,
				command: 'mcpToolCall',
				toolName: 'viewport_stream',
				args: { action: 'start', sessionId, width, height, fps, quality, host, view, captureMode },
				hostSession: buildViewportHostSessionSnapshot({ sessionId, host, view, captureMode, width, height, fps, quality, streamUrl }),
				localServer: { host: '127.0.0.1', port: requestedPort }
			});
		}

		if (this.disposal) {
			return jsonResult({ success: false, error: 'Viewport tools are shutting down.' }, true);
		}
		for (const pending of this.pendingStops) {
			if (!await this.stopUnitySession(pending)) {
				return jsonResult({ success: false, error: 'Unity did not confirm the previous viewport stream stopped.' }, true);
			}
		}
		const listener = await this.ensureServer(requestedPort).catch((error: Error) => error);
		if (listener instanceof Error || this.listener !== listener) {
			return jsonResult({ success: false, error: listener instanceof Error ? listener.message : 'Viewport stream stopped while starting.' }, true);
		}
		const streamUrl = `http://127.0.0.1:${listener.port}/viewport.mjpg`;
		const session: ViewportSession = {
			sessionId,
			startedAt: new Date().toISOString(),
			host,
			fps,
			width,
			height,
			quality,
			streamUrl,
			hostSession: buildViewportHostSessionSnapshot({ sessionId, host, view, captureMode, width, height, fps, quality, streamUrl })
		};
		const previous = this.session;
		this.session = session;
		const superseded = () => jsonResult({ success: false, error: 'Viewport stream start was superseded.' }, true);
		if (previous) {
			const stopped = await this.stopUnitySession(previous);
			if (this.session !== session) {
				return superseded();
			}
			if (!stopped) {
				await this.closeServer();
				return jsonResult({ success: false, error: 'Unity did not confirm the previous viewport stream stopped.' }, true);
			}
		}

		const unity = await this.commandSender.request('mcpToolCall', {
			toolName: 'viewport_stream',
			args: { action: 'start', sessionId, width, height, fps, quality, host, view, captureMode }
		}).catch(() => null);

		if (this.session !== session) {
			await this.stopUnitySession(session);
			return superseded();
		}
		if (unity == null || isUnityFailure(unity.result)) {
			await this.closeStream();
			return jsonResult({
				success: false,
				error: unity == null ? 'Unity did not respond to viewport_stream start.' : 'Unity rejected viewport_stream start.',
				unity: unity?.result
			}, true);
		}

		return jsonResult({
			success: true,
			status: this.getStatus(),
			unity: unity.result
		});
	}

	private async stop(args: Record<string, unknown>): Promise<ToolResult> {
		if (isDryRun(args)) {
			return jsonResult({ success: true, dryRun: true, command: 'mcpToolCall', toolName: 'viewport_stream',
				args: { action: 'stop', sessionId: this.session?.sessionId } });
		}

		const previous = this.getStatus();
		if (!await this.closeStream()) {
			return jsonResult({ success: false, error: 'Unity did not confirm the viewport stream stopped.' }, true);
		}
		return jsonResult({ success: true, stopped: previous });
	}

	private async closeStream(): Promise<boolean> {
		const sessions = new Set(this.pendingStops);
		if (this.session) { sessions.add(this.session); }
		const [, ...stopped] = await Promise.all([this.closeServer(), ...[...sessions].map(session => this.stopUnitySession(session))]);
		return stopped.every(Boolean);
	}

	private stopUnitySession(session: ViewportSession | undefined): Promise<boolean> {
		if (!session) {
			return Promise.resolve(true);
		}
		this.pendingStops.add(session);
		return session.stopRequest ??= this.commandSender.request('mcpToolCall', {
			toolName: 'viewport_stream',
			args: { action: 'stop', sessionId: session.sessionId }
		}).then(response => (response?.result as { success?: unknown } | undefined)?.success === true, () => false).then(stopped => {
			if (stopped) { this.pendingStops.delete(session); }
			else { session.stopRequest = undefined; }
			return stopped;
		});
	}

	private async input(args: Record<string, unknown>): Promise<ToolResult> {
		const unityArgs: Record<string, unknown> = { ...args, action: 'input', sessionId: this.session?.sessionId ?? getString(args, 'sessionId', '') };
		delete unityArgs.dryRun;

		if (isDryRun(args)) {
			return jsonResult({ success: true, dryRun: true, command: 'mcpToolCall', toolName: 'viewport_stream', args: unityArgs });
		}

		const unity = await this.commandSender.request('mcpToolCall', { toolName: 'viewport_stream', args: unityArgs });
		if (unity == null || isUnityFailure(unity.result)) {
			return jsonResult({
				success: false,
				error: unity == null ? 'Unity did not respond to viewport_stream input.' : 'Unity rejected viewport_stream input.',
				unity: unity?.result
			}, true);
		}

		return jsonResult({ success: true, unity: unity.result });
	}

	/** Shares one pending listen across concurrent starts; a listener that a stop superseded closes itself. */
	private ensureServer(requestedPort: number): Promise<ViewportListener> {
		if (this.serverReady) {
			return this.serverReady;
		}

		const server = http.createServer((request, response) => this.handleHttpRequest(request, response));
		const sockets = new Set<Socket>();
		server.on('connection', (socket) => {
			sockets.add(socket);
			socket.once('close', () => sockets.delete(socket));
		});
		const ready: Promise<ViewportListener> = new Promise<ViewportListener>((resolve, reject) => {
			server.once('error', reject);
			server.listen(requestedPort, '127.0.0.1', () => {
				server.removeListener('error', reject);
				resolve({ server, sockets, port: (server.address() as AddressInfo).port });
			});
		}).then(async listener => {
			if (this.serverReady !== ready) {
				await closeHttpListener(listener);
				throw new Error('Viewport stream stopped while starting.');
			}
			this.listener = listener;
			return listener;
		}, (error: Error) => {
			if (this.serverReady === ready) {
				this.serverReady = undefined;
			}
			throw error;
		});
		this.serverReady = ready;
		return ready;
	}

	private handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse): void {
		const url = request.url ?? '/';
		if (url === '/status.json') {
			writeJson(response, { success: true, status: this.getStatus() });
			return;
		}

		if (url === '/latest.jpg') {
			if (this.session?.latestBytes == null) {
				response.writeHead(404);
				response.end('No frame available.');
				return;
			}
			response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
			response.end(this.session.latestBytes);
			return;
		}

		if (url !== '/viewport.mjpg') {
			response.writeHead(200, { 'Content-Type': 'text/plain' });
			response.end('Unity Cursor Toolkit viewport stream. Use /viewport.mjpg, /latest.jpg, or /status.json.');
			return;
		}

		response.writeHead(200, {
			'Content-Type': `multipart/x-mixed-replace; boundary=${DEFAULT_BOUNDARY}`,
			'Cache-Control': 'no-cache, no-store, must-revalidate',
			'Connection': 'close',
			'Pragma': 'no-cache'
		});
		this.clients.add(response);
		response.once('close', () => this.clients.delete(response));
		if (this.session?.latestBytes) {
			writeMjpegFrame(response, this.session.latestBytes);
		}
	}

	private async publishFrame(frame: ViewportFrame): Promise<void> {
		const session = this.session;
		if (!session) {
			return;
		}

		try {
			const bytes = frame.data != null ? decodeFrameData(frame.data) : await fs.readFile(frame.path ?? '');
			if (this.session !== session) {
				return;
			}
			session.latestFrame = frame;
			session.latestBytes = bytes;
			for (const client of this.clients) {
				writeMjpegFrame(client, bytes);
			}
		} catch {
			// Dropped frames are expected when Unity rotates temp files quickly.
		}
	}

	private async closeServer(): Promise<void> {
		this.clients.clear();

		const listener = this.listener;
		const pending = this.serverReady;
		this.listener = undefined;
		this.serverReady = undefined;
		this.session = undefined;

		if (listener) {
			await closeHttpListener(listener);
		} else if (pending) {
			await pending.catch(() => undefined);
		}
	}

	private getStatus(): Record<string, unknown> {
		return {
			running: this.listener != null && this.session != null,
			port: this.listener?.port ?? null,
			streamUrl: this.session?.streamUrl,
			sessionId: this.session?.sessionId,
			startedAt: this.session?.startedAt,
			host: this.session?.host,
			width: this.session?.width,
			height: this.session?.height,
			fps: this.session?.fps,
			quality: this.session?.quality,
			hostSession: this.session?.hostSession,
			clients: this.clients.size,
			lastFrame: this.session?.latestFrame
		};
	}
}

function closeHttpListener(listener: ViewportListener): Promise<void> {
	const closed = new Promise<void>(resolve => listener.server.close(() => resolve()));
	// Incomplete requests can keep server.close() pending after MJPEG clients disconnect.
	for (const socket of listener.sockets) {
		socket.destroy();
	}
	return closed;
}

export function buildViewportHostSessionSnapshot(options: {
	readonly sessionId: string;
	readonly host: string;
	readonly view: string;
	readonly captureMode: string;
	readonly width: number;
	readonly height: number;
	readonly fps: number;
	readonly quality: number;
	readonly streamUrl?: string;
}): UnityHostSessionSnapshot {
	const usePlayerCamera = options.host === 'player' || options.captureMode === 'camera';
	return createUnityHostSession({
		sessionId: options.sessionId,
		local: {
			kind: 'localUnityEditor',
			label: 'Unity Editor bridge',
			address: '127.0.0.1'
		},
		remote: usePlayerCamera ? {
			kind: 'remoteUnityPlayer',
			label: 'Unity player capture target'
		} : undefined,
		surface: createUnityEditorShellSurface(options.view, options.streamUrl),
		render: usePlayerCamera
			? createPlayerCameraRenderBackend({
				width: options.width,
				height: options.height,
				fps: options.fps,
				quality: options.quality,
				streamUrl: options.streamUrl
			})
			: createEditorWindowRenderBackend({
				width: options.width,
				height: options.height,
				fps: options.fps,
				quality: options.quality,
				view: options.view,
				streamUrl: options.streamUrl,
				captureMode: options.captureMode
			}),
		compute: createLocalEditorComputeBackend(),
		input: createUnityMcpInputRouter('viewport_stream')
	}).snapshot();
}

function parseFrame(payload: Record<string, unknown>): ViewportFrame | null {
	const sessionId = getString(payload, 'sessionId', '');
	const framePath = getString(payload, 'path', '');
	const data = getString(payload, 'data', '');
	if (sessionId.length === 0 || (framePath.length === 0 && data.length === 0)) {
		return null;
	}
	return {
		sessionId,
		path: framePath.length === 0 ? undefined : framePath,
		data: data.length === 0 ? undefined : data,
		sequence: getNumber(payload, 'sequence', 0),
		width: getNumber(payload, 'width', 0),
		height: getNumber(payload, 'height', 0),
		timestamp: getString(payload, 'timestamp', new Date().toISOString())
	};
}

function decodeFrameData(data: string): Buffer {
	const marker = 'base64,';
	const index = data.indexOf(marker);
	return Buffer.from(index >= 0 ? data.slice(index + marker.length) : data, 'base64');
}

function writeMjpegFrame(response: http.ServerResponse, bytes: Buffer): void {
	response.write(`--${DEFAULT_BOUNDARY}\r\n`);
	response.write('Content-Type: image/jpeg\r\n');
	response.write(`Content-Length: ${bytes.length}\r\n\r\n`);
	response.write(bytes);
	response.write('\r\n');
}

function writeJson(response: http.ServerResponse, payload: Record<string, unknown>): void {
	response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify(payload, null, 2));
}

function isUnityFailure(result: unknown): boolean {
	return typeof result === 'object'
		&& result != null
		&& (result as { success?: unknown }).success === false;
}

function getString(args: Record<string, unknown>, key: string, fallback: string): string {
	const value = args[key];
	return typeof value === 'string' ? value : fallback;
}

function getNumber(args: Record<string, unknown>, key: string, fallback: number): number {
	const value = args[key];
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function getPositiveNumber(args: Record<string, unknown>, key: string, fallback: number): number {
	const value = getNumber(args, key, fallback);
	return value > 0 ? Math.floor(value) : fallback;
}

function getPort(args: Record<string, unknown>, key: string, fallback: number): number {
	const value = getNumber(args, key, fallback);
	return Number.isInteger(value) && value >= 0 && value < 65536 ? value : fallback;
}

function jsonResult(payload: Record<string, unknown>, isError = false): ToolResult {
	return {
		content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
		isError: isError || payload.success === false || false
	};
}
