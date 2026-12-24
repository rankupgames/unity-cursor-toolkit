// =============================================================================
// Author: Miguel A. Lopez
// Company: Rank Up Games LLC
// Project: Unity Cursor Toolkit
// Description: MCP tool registry and dispatch.
// Created: 2026-03-12
// Last Modified: 2026-03-12
// =============================================================================

#if UNITY_EDITOR

using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using UnityEngine;
using UnityEditor;
using UnityCursorToolkit;
using UnityCursorToolkit.Core;

namespace UnityCursorToolkit.MCP
{
	/// <summary>
	/// Registry and dispatcher for MCP tool handlers. Discovers [MCPTool] types via reflection
	/// and routes HandleToolCall invocations to the correct handler.
	/// </summary>
	[InitializeOnLoad]
	public static partial class MCPBridge
	{
		private static Dictionary<string, IToolHandler> _handlers;
		private static bool _initialized;
		private static bool isQuitting;

		static MCPBridge()
		{
			#if !UNITY_7000_0_OR_NEWER
			AssemblyReloadEvents.beforeAssemblyReload += Reset;
			AssemblyReloadEvents.afterAssemblyReload += Initialize;
			EditorApplication.quitting += OnEditorQuitting;
			EditorApplication.playModeStateChanged += OnPlayModeStateChanged;
			#endif
		}

		#if UNITY_7000_0_OR_NEWER
		[Unity.Scripting.LifecycleManagement.OnCodeUnloading]
		#endif
		private static void Reset()
		{
			_handlers = null;
			_initialized = false;
		}

		private static void OnEditorQuitting()
		{
			isQuitting = true;
			Reset();
		}

		private static void OnPlayModeStateChanged(PlayModeStateChange state)
		{
			if (state == PlayModeStateChange.EnteredPlayMode || state == PlayModeStateChange.EnteredEditMode)
			{
				Reset();
				Initialize();
			}
		}

		/// <summary>
		/// Discovers and registers all [MCPTool] handlers from loaded assemblies.
		/// </summary>
		#if UNITY_7000_0_OR_NEWER
		[Unity.Scripting.LifecycleManagement.OnCodeInitializing]
		#endif
		public static void Initialize()
		{
			if (isQuitting || _initialized)
			{
				return;
			}

			EditorApplication.quitting -= OnEditorQuitting;
			EditorApplication.quitting += OnEditorQuitting;
			EditorApplication.playModeStateChanged -= OnPlayModeStateChanged;
			EditorApplication.playModeStateChanged += OnPlayModeStateChanged;
			_handlers = new Dictionary<string, IToolHandler>();

			foreach (Assembly asm in AssemblyEnumerator.GetLoaded())
			{
				try
				{
					foreach (Type type in asm.GetTypes())
					{
						var attr = type.GetCustomAttribute<MCPToolAttribute>();
						if (attr == null)
						{
							continue;
						}

						if (typeof(IToolHandler).IsAssignableFrom(type) == false)
						{
							Debug.LogWarning($"[MCPBridge] Type {type.FullName} has [MCPTool] but does not implement IToolHandler.");
							continue;
						}

						try
						{
							var instance = (IToolHandler) Activator.CreateInstance(type);
							string name = attr.Name;
							if (_handlers.ContainsKey(name) == true)
							{
								Debug.LogWarning($"[MCPBridge] Duplicate tool name: {name}. Overwriting.");
							}
							_handlers[name] = instance;
						}
						catch (Exception ex)
						{
							Debug.LogError($"[MCPBridge] Failed to instantiate {type.FullName}: {ex.Message}");
						}
					}
				}
				catch (ReflectionTypeLoadException ex)
				{
					Debug.LogWarning($"[MCPBridge] Skipping assembly (ReflectionTypeLoadException): {ex.Message}");
				}
			}

			_initialized = true;
			Debug.Log($"[MCPBridge] Registered {_handlers.Count} tool(s): {string.Join(", ", _handlers.Keys)}");
		}

		/// <summary>
		/// Dispatches a tool call to the registered handler and sends the result via BroadcastToClients.
		/// </summary>
		/// <param name="toolName">Name of the tool.</param>
		/// <param name="argsJson">JSON arguments for the tool.</param>
		public static void HandleToolCall(string toolName, string argsJson, string requestId = null)
		{
			HandleToolCall(toolName, argsJson, requestId, null);
		}

		internal static void HandleToolCall(string toolName, string argsJson, string requestId, TcpClient client)
		{
			string result = null;
			try
			{
				if (_initialized == false)
				{
					Initialize();
				}

				if (_handlers.TryGetValue(toolName, out IToolHandler handler) == false)
				{
					result = BuildErrorJson($"Unknown tool: {toolName}");
				}
				else
				{
					string args = argsJson ?? "{}";
					result = handler is ViewportStreamTool viewport ? viewport.HandleCommand(args, client) : handler.HandleCommand(args);
					if (result != null) result = CompactTransportJson(result);
				}
			}
			catch (Exception ex)
			{
				result = BuildErrorJson(ex.Message);
			}

			if (result != null)
			{
				string requestPart = string.IsNullOrEmpty(requestId) ? "" : ",\"_requestId\":\"" + EscapeJson(requestId) + "\"";
				string payload = "{\"command\":\"mcpToolResult\",\"tool\":\"" + EscapeJson(toolName) + "\"" + requestPart + ",\"result\":" + result + "}";
				HotReloadHandler.BroadcastToClients(payload);
			}
		}

		// TCP consumers use one JSON value per line. Handler-owned raw result JSON may be pretty printed.
		private static string CompactTransportJson(string json)
		{
			var compact = new StringBuilder(json.Length);
			bool quoted = false;
			bool escaped = false;
			for (int i = 0; i < json.Length; i++)
			{
				char character = json[i];
				if (quoted)
				{
					if (character < 0x20) throw new FormatException("transport_json_invalid: an unescaped control character occurs inside a JSON string.");
					compact.Append(character);
					if (escaped) escaped = false;
					else if (character == '\\') escaped = true;
					else if (character == '"') quoted = false;
				}
				else
				{
					if (character == ' ' || character == '\t' || character == '\r' || character == '\n')
					{
						// Keep a token separator: deleting it could turn malformed `1 2` into accepted `12`.
						if (compact.Length > 0 && compact[compact.Length - 1] != ' ') compact.Append(' ');
						continue;
					}
					if (character < 0x20) throw new FormatException("transport_json_invalid: an invalid JSON control character occurs outside a string.");
					compact.Append(character);
					if (character == '"') quoted = true;
				}
			}
			if (quoted || compact.Length == 0) throw new FormatException("transport_json_invalid: empty JSON or an unterminated string.");
			return compact.ToString();
		}

		private static string BuildErrorJson(string message)
		{
			return "{\"success\":false,\"error\":\"" + EscapeJson(message) + "\"}";
		}

		private static string EscapeJson(string s)
		{
			if (string.IsNullOrEmpty(s) == true) return "";
			return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r").Replace("\t", "\\t");
		}
	}
}

#endif
