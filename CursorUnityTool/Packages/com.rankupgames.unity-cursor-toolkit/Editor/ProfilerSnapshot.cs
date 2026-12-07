/*
 * Author: Miguel A. Lopez
 * Company: Rank Up Games LLC
 * Project: Unity Cursor Toolkit
 * Description: Editor profiler session snapshots for clipboard and MCP diagnostics.
 */

#if UNITY_EDITOR
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;

using UnityEditor;
using UnityEditor.Compilation;
using UnityEditorInternal;
using UnityEngine;

#if UNITY_2020_2_OR_NEWER
using Unity.Profiling;
using Unity.Profiling.LowLevel.Unsafe;
using UnityEditor.Profiling;
#endif

namespace UnityCursorToolkit
{
#if UNITY_2020_1_OR_NEWER
	// FilePathAttribute is internal before 2020.1, so 2019.4 keeps these settings for the session only.
	[FilePath("ProjectSettings/UnityCursorToolkitProfilerSnapshotSettings.asset", FilePathAttribute.Location.ProjectFolder)]
#endif
	internal sealed class ProfilerSnapshotSettings : ScriptableSingleton<ProfilerSnapshotSettings>
	{
		[SerializeField] private bool enabled = true;
		[SerializeField] private int frameBufferLength = 300;
		[SerializeField] private int tempSessionLimit = 15;
		[SerializeField] private bool captureHierarchy = true;
		[SerializeField] private int hierarchyDepth = 6;
		[SerializeField] private int maxHierarchyItems = 200;
		[SerializeField] private int topHotPathCount = 25;
		[SerializeField] private bool includeRawFrameArrays = true;
		[SerializeField] private bool deepProfiling = false;

		internal bool Enabled => enabled;
		internal int FrameBufferLength => Mathf.Clamp(frameBufferLength, 30, 5000);
		internal int TempSessionLimit => Mathf.Clamp(tempSessionLimit, 1, 100);
		internal bool CaptureHierarchy => captureHierarchy;
		internal int HierarchyDepth => Mathf.Clamp(hierarchyDepth, 1, 32);
		internal int MaxHierarchyItems => Mathf.Clamp(maxHierarchyItems, 25, 5000);
		internal int TopHotPathCount => Mathf.Clamp(topHotPathCount, 5, 200);
		internal bool IncludeRawFrameArrays => includeRawFrameArrays;
		internal bool DeepProfiling => deepProfiling;

		internal void SaveSettings()
		{
#if UNITY_2020_1_OR_NEWER
			Save(true);
#endif
			ProfilerSessionRecorder.ApplySettings();
		}

		internal static ProfilerSnapshotSettings Current => instance;
	}

	internal static class ProfilerSnapshotSettingsProvider
	{
		[SettingsProvider]
		public static SettingsProvider CreateProvider()
		{
			var provider = new SettingsProvider("Project/Unity Cursor Toolkit/Profiler Snapshot", SettingsScope.Project)
			{
				label = "Profiler Snapshot",
				guiHandler = _ => DrawSettings(),
				keywords = new HashSet<string>(new[] { "Unity Cursor Toolkit", "Profiler", "Snapshot", "Console", "MCP", "Frame Timing" })
			};
			return provider;
		}

		private static void DrawSettings()
		{
			ProfilerSnapshotSettings settings = ProfilerSnapshotSettings.Current;
			SerializedObject serialized = new SerializedObject(settings);

			EditorGUI.BeginChangeCheck();
			EditorGUILayout.PropertyField(serialized.FindProperty("enabled"), new GUIContent("Enable profiler snapshots"));
			EditorGUILayout.PropertyField(serialized.FindProperty("frameBufferLength"), new GUIContent("Frame buffer length"));
			EditorGUILayout.PropertyField(serialized.FindProperty("tempSessionLimit"), new GUIContent("Temporary session limit"));
			EditorGUILayout.Space();
			EditorGUILayout.PropertyField(serialized.FindProperty("captureHierarchy"), new GUIContent("Capture hierarchy data"));
			EditorGUILayout.PropertyField(serialized.FindProperty("hierarchyDepth"), new GUIContent("Hierarchy depth"));
			EditorGUILayout.PropertyField(serialized.FindProperty("maxHierarchyItems"), new GUIContent("Max hierarchy items"));
			EditorGUILayout.PropertyField(serialized.FindProperty("topHotPathCount"), new GUIContent("Top hot path count"));
			EditorGUILayout.PropertyField(serialized.FindProperty("includeRawFrameArrays"), new GUIContent("Include raw arrays in session JSON"));
			EditorGUILayout.PropertyField(serialized.FindProperty("deepProfiling"), new GUIContent("Deep profiling"));
			serialized.ApplyModifiedProperties();

			EditorGUILayout.Space();
			bool frameTimingStats = PlayerSettings.enableFrameTimingStats;
			bool nextFrameTimingStats = EditorGUILayout.Toggle(new GUIContent("Player Frame Timing Stats"), frameTimingStats);
			if (nextFrameTimingStats != frameTimingStats)
			{
				PlayerSettings.enableFrameTimingStats = nextFrameTimingStats;
			}

			if (EditorGUI.EndChangeCheck())
			{
				settings.SaveSettings();
			}

			EditorGUILayout.HelpBox("Profiler recording runs only in Play Mode. Outside Play Mode, profiler_snapshot still captures the bounded editor console transcript.", MessageType.Info);
		}
	}

	[InitializeOnLoad]
	internal static partial class ProfilerSessionRecorder
	{
		private const string SessionRootFolder = "Library/UnityCursorToolkit/ProfilerSessions";
		private const string TempFolderName = "temp";
		private const string SavedFolderName = "saved";
		private const int MaxHierarchyFramesToAnalyze = 60;
		private const int MaxHierarchyItemsPerCapture = 20000;
		private const long MaxTempSessionBytes = 64L * 1024L * 1024L;

		private static readonly List<RecorderSlot> recorders = new List<RecorderSlot>();
		private static readonly Queue<FrameTimingSnapshot> frameTimings = new Queue<FrameTimingSnapshot>();
		private static readonly FrameTiming[] latestTiming = new FrameTiming[1];
		private static readonly object syncRoot = new object();

		private static string sessionId;
		private static string sessionStartedUtc;
		private static DateTime sessionStartedAtUtc;
		private static int activeCapacity;
		private static bool activeEnabled;
		private static bool recordingSuspended;
		private static bool initialized;
		private static bool isQuitting;
		private static bool profilerDriverManaged;
		private static bool profilerDriverOriginalEnabled;
		private static bool profilerDriverOriginalProfileEditor;
		private static bool profilerDriverOriginalDeepProfiling;
		private static int profilerDriverOriginalMaxHistoryLength;
		private static bool profilerDriverHasProfileEditor;
		private static bool profilerDriverHasDeepProfiling;
		private static bool profilerDriverHasMaxHistoryLength;
#if UNITY_2020_2_OR_NEWER
		private static bool hierarchyColumnWarningLogged;
#endif
		private static bool profilerDriverWarningLogged;

		static ProfilerSessionRecorder()
		{
			#if !UNITY_7000_0_OR_NEWER
			Initialize();
			AssemblyReloadEvents.afterAssemblyReload += Initialize;
			#endif
		}

		#if UNITY_7000_0_OR_NEWER
		[Unity.Scripting.LifecycleManagement.OnCodeInitializing]
		#endif
		private static void Initialize()
		{
			if (isQuitting || initialized) return;
			initialized = true;
			EditorApplication.quitting -= OnEditorQuitting;
			EditorApplication.quitting += OnEditorQuitting;
			recordingSuspended = false;
			ResetSession();
			EditorApplication.update -= Tick;
			EditorApplication.update += Tick;
			EditorApplication.playModeStateChanged -= OnPlayModeStateChanged;
			EditorApplication.playModeStateChanged += OnPlayModeStateChanged;
			CompilationPipeline.compilationStarted -= OnCompilationStarted;
			CompilationPipeline.compilationStarted += OnCompilationStarted;
			CompilationPipeline.compilationFinished -= OnCompilationFinished;
			CompilationPipeline.compilationFinished += OnCompilationFinished;
			#if !UNITY_7000_0_OR_NEWER
			AssemblyReloadEvents.beforeAssemblyReload -= Shutdown;
			AssemblyReloadEvents.beforeAssemblyReload += Shutdown;
			#endif
			ApplySettings();
		}

		internal static void EnsureInitialized()
		{
		}

		internal static void ApplySettings()
		{
			lock (syncRoot)
			{
				ProfilerSnapshotSettings settings = ProfilerSnapshotSettings.Current;
				if (settings.Enabled == false || recordingSuspended || EditorApplication.isPlaying == false)
				{
					StopRecorders();
					RestoreProfilerDriverState();
					activeEnabled = false;
					return;
				}

				if (activeEnabled == false || activeCapacity != settings.FrameBufferLength)
				{
					StartRecorders(settings.FrameBufferLength);
				}

				activeEnabled = true;
				ConfigureProfilerDriver(settings);
				TrimFrameTimings(settings.FrameBufferLength);
			}
		}

		internal static ProfilerSnapshotSession CaptureCurrentSession(bool includeRaw, bool includeConsole = true)
		{
			lock (syncRoot)
			{
				ProfilerSnapshotSettings settings = ProfilerSnapshotSettings.Current;
				if (settings.Enabled && EditorApplication.isPlaying && recordingSuspended == false && (activeEnabled == false || activeCapacity != settings.FrameBufferLength))
				{
					StartRecorders(settings.FrameBufferLength);
				}

				string capturedActiveScene;
				List<LoadedSceneSnapshot> capturedScenes = LoadedSceneCapture.Capture(out capturedActiveScene);
				var session = new ProfilerSnapshotSession
				{
					id = sessionId,
					mode = EditorApplication.isPlaying ? "play" : "editor",
					startedUtc = sessionStartedUtc,
					capturedUtc = DateTime.UtcNow.ToString("O", CultureInfo.InvariantCulture),
					unityVersion = Application.unityVersion,
					activeScene = capturedActiveScene,
					loadedScenes = capturedScenes,
					isPlaying = EditorApplication.isPlaying,
					isPaused = EditorApplication.isPaused,
					isCompiling = EditorApplication.isCompiling,
					frameBufferLength = settings.FrameBufferLength,
					hierarchyEnabled = settings.CaptureHierarchy,
					deepProfiling = settings.DeepProfiling,
					frameTimingStatsEnabled = PlayerSettings.enableFrameTimingStats,
					metrics = CaptureMetrics(includeRaw),
					frameTimings = includeRaw ? new List<FrameTimingSnapshot>(frameTimings) : new List<FrameTimingSnapshot>(),
					warnings = new List<string>()
				};

				CaptureHierarchy(settings, session);
				AnalyzeBottleneck(session);
				if (includeConsole)
				{
					StoreConsoleTranscript(session);
				}
				session.sessionPath = StoreTempSession(session, includeRaw);
				return session;
			}
		}

		internal static string BuildClipboardSnapshot(bool includeRaw)
		{
			ProfilerSnapshotSession session = CaptureCurrentSession(includeRaw);
			return ProfilerSnapshotFormatter.FormatClipboard(session);
		}

		internal static string ListSessionsJson(bool includeSaved)
		{
			var sb = new StringBuilder();
			sb.Append("{\"success\":true,\"sessions\":[");
			bool first = true;
			AppendSessionFiles(sb, TempFolder, "temp", ref first);
			if (includeSaved)
			{
				AppendSessionFiles(sb, SavedFolder, "saved", ref first);
			}
			sb.Append("]}");
			return sb.ToString();
		}

		internal static string ReadSessionJson(string id)
		{
			string path = ResolveSessionPath(id, true);
			if (string.IsNullOrEmpty(path) || File.Exists(path) == false)
			{
				return ProfilerSnapshotJson.Error("Session not found: " + id);
			}

			return "{\"success\":true,\"session\":" + File.ReadAllText(path) + "}";
		}

		internal static string ReadConsoleTranscriptJson(string id)
		{
			string path = ResolveSessionPath(id, true);
			if (string.IsNullOrEmpty(path) || File.Exists(path) == false)
			{
				return ProfilerSnapshotJson.Error("Session not found: " + id);
			}

			string consolePath = GetConsoleTranscriptPath(path);
			if (File.Exists(consolePath) == false)
			{
				return ProfilerSnapshotJson.Error("Console transcript not found for session: " + id);
			}

			return "{\"success\":true,\"id\":\"" + ProfilerSnapshotJson.Escape(id) + "\",\"path\":\"" + ProfilerSnapshotJson.Escape(consolePath) + "\",\"consoleTranscript\":" + File.ReadAllText(consolePath) + "}";
		}

		internal static string SaveSessionJson(string id)
		{
			string source = ResolveSessionPath(id, false);
			if (string.IsNullOrEmpty(source) || File.Exists(source) == false)
			{
				return ProfilerSnapshotJson.Error("Temporary session not found: " + id);
			}

			Directory.CreateDirectory(SavedFolder);
			string dest = Path.Combine(SavedFolder, Path.GetFileName(source));
			File.Copy(source, dest, true);

			string consoleSource = GetConsoleTranscriptPath(source);
			string consoleDest = GetConsoleTranscriptPath(dest);
			if (File.Exists(consoleSource))
			{
				File.Copy(consoleSource, consoleDest, true);
			}
			else if (File.Exists(consoleDest))
			{
				File.Delete(consoleDest);
			}

			return "{\"success\":true,\"id\":\"" + ProfilerSnapshotJson.Escape(id) + "\",\"path\":\"" + ProfilerSnapshotJson.Escape(dest) + "\",\"consolePath\":\"" + ProfilerSnapshotJson.Escape(File.Exists(consoleDest) ? consoleDest : string.Empty) + "\"}";
		}

		internal static string ClearSessionsJson(bool includeSaved)
		{
			DeleteFiles(TempFolder, "*.json");
			if (includeSaved)
			{
				DeleteFiles(SavedFolder, "*.json");
			}
			return "{\"success\":true}";
		}

		internal static string DiscoverCountersJson(int limit)
		{
#if UNITY_2020_2_OR_NEWER
			int cappedLimit = Mathf.Clamp(limit <= 0 ? 200 : limit, 1, 2000);
			var handles = new List<ProfilerRecorderHandle>();
			ProfilerRecorderHandle.GetAvailable(handles);
			var sb = new StringBuilder();
			sb.Append("{\"success\":true,\"count\":").Append(handles.Count.ToString(CultureInfo.InvariantCulture)).Append(",\"counters\":[");
			int count = Math.Min(cappedLimit, handles.Count);
			for (int i = 0; i < count; i++)
			{
				if (i > 0) sb.Append(",");
				ProfilerRecorderDescription description = ProfilerRecorderHandle.GetDescription(handles[i]);
				sb.Append("{\"name\":\"").Append(ProfilerSnapshotJson.Escape(description.Name)).Append("\",");
				sb.Append("\"category\":\"").Append(ProfilerSnapshotJson.Escape(description.Category.ToString())).Append("\",");
				sb.Append("\"unit\":\"").Append(ProfilerSnapshotJson.Escape(description.UnitType.ToString())).Append("\"}");
			}
			sb.Append("]}");
			return sb.ToString();
#else
			return ProfilerSnapshotJson.Error("ProfilerRecorder counter discovery requires Unity 2020.2 or newer.");
#endif
		}

		private static void Tick()
		{
			ProfilerSnapshotSettings settings = ProfilerSnapshotSettings.Current;
			if (settings.Enabled == false || recordingSuspended || EditorApplication.isPlaying == false)
			{
				return;
			}

			if (activeEnabled == false || activeCapacity != settings.FrameBufferLength)
			{
				ApplySettings();
			}

			CaptureFrameTiming(settings.FrameBufferLength);
		}

		private static void OnPlayModeStateChanged(PlayModeStateChange state)
		{
			// Preserve the final profiler buffers before their Play-mode shutdown callback disposes them.
			if (state == PlayModeStateChange.ExitingPlayMode) PlaySessionMonitor.CaptureBeforeProfilerShutdown();
			if (state == PlayModeStateChange.ExitingPlayMode || state == PlayModeStateChange.ExitingEditMode)
			{
				lock (syncRoot)
				{
					StopRecorders();
					RestoreProfilerDriverState();
				}
			}

			if (state == PlayModeStateChange.EnteredPlayMode || state == PlayModeStateChange.EnteredEditMode)
			{
				ResetSession();
				ApplySettings();
			}
		}

		private static void OnCompilationStarted(object context)
		{
			lock (syncRoot)
			{
				recordingSuspended = true;
				StopRecorders();
				RestoreProfilerDriverState();
			}
		}

		private static void OnCompilationFinished(object context)
		{
			lock (syncRoot)
			{
				recordingSuspended = false;
			}
			ApplySettings();
		}

		private static void OnEditorQuitting()
		{
			isQuitting = true;
			Shutdown();
		}

		#if UNITY_7000_0_OR_NEWER
		[Unity.Scripting.LifecycleManagement.OnCodeUnloading]
		#endif
		private static void Shutdown()
		{
			if (!initialized) return;
			initialized = false;
			EditorApplication.update -= Tick;
			EditorApplication.playModeStateChanged -= OnPlayModeStateChanged;
			CompilationPipeline.compilationStarted -= OnCompilationStarted;
			CompilationPipeline.compilationFinished -= OnCompilationFinished;
			#if !UNITY_7000_0_OR_NEWER
			AssemblyReloadEvents.beforeAssemblyReload -= Shutdown;
			#endif

			lock (syncRoot)
			{
				recordingSuspended = true;
				StopRecorders();
				RestoreProfilerDriverState();
				activeCapacity = 0;
				ResetSession();
			}
		}

		private static void ResetSession()
		{
			lock (syncRoot)
			{
				sessionStartedAtUtc = DateTime.UtcNow;
				sessionStartedUtc = FormatUtc(sessionStartedAtUtc);
				sessionId = CreateSessionId();
				frameTimings.Clear();
				Array.Clear(latestTiming, 0, latestTiming.Length);
				ConsoleTranscriptRecorder.Reset(sessionStartedAtUtc);
				foreach (RecorderSlot recorder in recorders)
				{
					recorder.Reset();
				}
			}
		}

		private static void StartRecorders(int capacity)
		{
			StopRecorders();
			activeCapacity = capacity;
#if UNITY_2020_2_OR_NEWER
			AddRecorder(ProfilerCategory.Internal, "Main Thread", capacity, true);
			AddRecorder(ProfilerCategory.Internal, "Render Thread", capacity, true);
			AddRecorder(ProfilerCategory.Memory, "GC Allocated In Frame", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "GC Allocation In Frame Count", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "GC Reserved Memory", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "GC Used Memory", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "System Used Memory", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "Total Reserved Memory", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "Texture Memory", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "Mesh Memory", capacity, false);
			AddRecorder(ProfilerCategory.Memory, "GC.Alloc", capacity, false, ProfilerRecorderOptions.SumAllSamplesInFrame);
#endif
			activeEnabled = true;
		}

#if UNITY_2020_2_OR_NEWER
		private static void AddRecorder(ProfilerCategory category, string name, int capacity, bool timingNanoseconds, ProfilerRecorderOptions extraOptions = ProfilerRecorderOptions.Default)
		{
			var slot = new RecorderSlot(category, name, capacity, timingNanoseconds, extraOptions);
			recorders.Add(slot);
		}
#endif

		private static void StopRecorders()
		{
			foreach (RecorderSlot recorder in recorders)
			{
				recorder.Dispose();
			}
			recorders.Clear();
			activeEnabled = false;
		}

		private static List<MetricSnapshot> CaptureMetrics(bool includeRaw)
		{
			var result = new List<MetricSnapshot>();
			foreach (RecorderSlot slot in recorders)
			{
				result.Add(slot.Capture(includeRaw));
			}
			return result;
		}

		private static void CaptureFrameTiming(int capacity)
		{
			FrameTimingManager.CaptureFrameTimings();
			uint count = FrameTimingManager.GetLatestTimings(1, latestTiming);
			if (count == 0)
			{
				return;
			}

			FrameTiming timing = latestTiming[0];
			frameTimings.Enqueue(new FrameTimingSnapshot
			{
				cpuFrameTimeMs = timing.cpuFrameTime,
				gpuFrameTimeMs = timing.gpuFrameTime,
#if UNITY_2022_1_OR_NEWER
				cpuMainThreadFrameTimeMs = timing.cpuMainThreadFrameTime,
				cpuRenderThreadFrameTimeMs = timing.cpuRenderThreadFrameTime,
				cpuMainThreadPresentWaitTimeMs = timing.cpuMainThreadPresentWaitTime,
#endif
			});
			TrimFrameTimings(capacity);
		}

		private static void TrimFrameTimings(int capacity)
		{
			while (frameTimings.Count > capacity)
			{
				frameTimings.Dequeue();
			}
		}

		private static void CaptureHierarchy(ProfilerSnapshotSettings settings, ProfilerSnapshotSession session)
		{
			session.hotFrames = new List<ProfilerHotFrame>();
			session.hotPaths = new List<ProfilerHotPath>();

			if (settings.CaptureHierarchy == false)
			{
				session.warnings.Add("Hierarchy capture is disabled in Project Settings.");
				return;
			}
			if (EditorApplication.isPlaying == false)
			{
				session.warnings.Add("Hierarchy capture is available only while the Editor is in Play Mode.");
				return;
			}

#if UNITY_2020_2_OR_NEWER
			int firstFrame = GetProfilerDriverInt("firstFrameIndex", -1);
			int lastFrame = GetProfilerDriverInt("lastFrameIndex", -1);
			if (firstFrame < 0 || lastFrame < firstFrame)
			{
				session.warnings.Add("No hierarchy profiler frames are available yet.");
				return;
			}

			int frameLimit = Math.Min(settings.FrameBufferLength, MaxHierarchyFramesToAnalyze);
			int startFrame = Math.Max(firstFrame, lastFrame - frameLimit + 1);
			var aggregates = new Dictionary<string, ProfilerHotPath>(StringComparer.Ordinal);
			var children = new List<int>();
			int remainingTraversalItems = Math.Min(
				MaxHierarchyItemsPerCapture,
				Math.Max(settings.MaxHierarchyItems, settings.TopHotPathCount) * frameLimit);

			for (int frame = startFrame; frame <= lastFrame && remainingTraversalItems > 0; frame++)
			{
				using (HierarchyFrameDataView frameData = ProfilerDriver.GetHierarchyFrameDataView(frame, 0, HierarchyFrameDataView.ViewModes.Default, HierarchyFrameDataView.columnTotalTime, false))
				{
					if (frameData == null || frameData.valid == false)
					{
						continue;
					}

					session.hotFrames.Add(new ProfilerHotFrame
					{
						frameIndex = frame,
						threadName = frameData.threadName,
						cpuFrameTimeMs = frameData.frameTimeMs,
						gpuFrameTimeMs = frameData.frameGpuTimeMs
					});

					children.Clear();
					frameData.GetItemChildren(frameData.GetRootItemID(), children);
					for (int i = 0; i < children.Count && remainingTraversalItems > 0; i++)
					{
						CollectHierarchyItem(frameData, children[i], "", 1, settings.HierarchyDepth, aggregates, ref remainingTraversalItems);
					}
				}
			}

			session.hotFrames = session.hotFrames
				.OrderByDescending(f => f.cpuFrameTimeMs)
				.Take(Math.Min(10, session.hotFrames.Count))
				.ToList();

			session.hotPaths = aggregates.Values
				.OrderByDescending(p => p.totalTimeMs)
				.ThenByDescending(p => p.gcBytes)
				.Take(settings.TopHotPathCount)
				.ToList();
#else
			session.warnings.Add("Hierarchy profiler capture requires Unity 2020.2 or newer.");
#endif
		}

#if UNITY_2020_2_OR_NEWER
		private static void CollectHierarchyItem(
			HierarchyFrameDataView frameData,
			int itemId,
			string parentPath,
			int depth,
			int maxDepth,
			Dictionary<string, ProfilerHotPath> aggregates,
			ref int remainingTraversalItems)
		{
			if (remainingTraversalItems <= 0)
			{
				return;
			}
			remainingTraversalItems--;

			string name = frameData.GetItemColumnData(itemId, HierarchyFrameDataView.columnName);
			if (string.IsNullOrEmpty(name))
			{
				name = "(unnamed)";
			}

			string path = string.IsNullOrEmpty(parentPath) ? name : parentPath + " > " + name;
			float totalMs = GetColumnFloat(frameData, itemId, HierarchyFrameDataView.columnTotalTime);
			float selfMs = GetColumnFloat(frameData, itemId, HierarchyFrameDataView.columnSelfTime);
			float gcBytes = GetColumnFloat(frameData, itemId, HierarchyFrameDataView.columnGcMemory);
			float calls = GetColumnFloat(frameData, itemId, HierarchyFrameDataView.columnCalls);

			ProfilerHotPath aggregate;
			if (aggregates.TryGetValue(path, out aggregate) == false)
			{
				aggregate = new ProfilerHotPath { name = name, path = path };
				aggregates[path] = aggregate;
			}

			aggregate.totalTimeMs += totalMs;
			aggregate.selfTimeMs += selfMs;
			aggregate.gcBytes += Math.Max(0f, gcBytes);
			aggregate.calls += Math.Max(0f, calls);
			aggregate.framesSeen++;
			if (totalMs > aggregate.maxTimeMs)
			{
				aggregate.maxTimeMs = totalMs;
			}

			if (depth >= maxDepth)
			{
				return;
			}

			var children = new List<int>();
			frameData.GetItemChildren(itemId, children);
			for (int i = 0; i < children.Count && remainingTraversalItems > 0; i++)
			{
				CollectHierarchyItem(frameData, children[i], path, depth + 1, maxDepth, aggregates, ref remainingTraversalItems);
			}
		}

		private static float GetColumnFloat(HierarchyFrameDataView frameData, int itemId, int column)
		{
			try
			{
				return frameData.GetItemColumnDataAsFloat(itemId, column);
			}
			catch (Exception ex)
			{
				LogHierarchyColumnWarning(ex);
				return 0f;
			}
		}
#endif

		private static void AnalyzeBottleneck(ProfilerSnapshotSession session)
		{
			double cpuAvg = AverageFrameTiming(session.frameTimings, t => t.cpuFrameTimeMs);
			double gpuAvg = AverageFrameTiming(session.frameTimings, t => t.gpuFrameTimeMs);
			double presentAvg = AverageFrameTiming(session.frameTimings, t => t.cpuMainThreadPresentWaitTimeMs);
			double gcMax = 0d;
			for (int i = 0; i < session.metrics.Count; i++)
			{
				if (session.metrics[i].name == "GC Allocated In Frame")
				{
					gcMax = session.metrics[i].max;
					break;
				}
			}

			if (gpuAvg > 0.01d && gpuAvg > cpuAvg * 1.15d)
			{
				session.bottleneck = "GPU-bound";
			}
			else if (presentAvg > 0.01d && cpuAvg > 0.01d && presentAvg > cpuAvg * 0.25d)
			{
				session.bottleneck = "Present/vsync-limited";
			}
			else if (gcMax >= 1024d)
			{
				session.bottleneck = "GC allocation pressure";
			}
			else if (cpuAvg > 0.01d)
			{
				session.bottleneck = "CPU-bound or main-thread limited";
			}
			else
			{
				session.bottleneck = "Insufficient frame timing data";
				session.warnings.Add("FrameTimingManager returned no usable CPU/GPU samples yet.");
			}
		}

		private static double AverageFrameTiming(List<FrameTimingSnapshot> timings, Func<FrameTimingSnapshot, double> selector)
		{
			if (timings == null || timings.Count == 0)
			{
				return 0d;
			}

			double sum = 0d;
			for (int i = 0; i < timings.Count; i++)
			{
				sum += selector(timings[i]);
			}
			return sum / timings.Count;
		}

		private static void StoreConsoleTranscript(ProfilerSnapshotSession session)
		{
			Directory.CreateDirectory(TempFolder);
			string path = Path.Combine(TempFolder, session.id + ".console.json");
			ConsoleTranscript transcript = BuildConsoleTranscript(session, path);

			session.consoleTranscript = transcript;
			session.consoleTranscriptPath = path;
			session.consoleEntryCount = transcript.EntryCount;
			session.consoleErrorGroupCount = transcript.ErrorGroupCount;
			session.consoleTrimmed = transcript.trimmed;

			File.WriteAllText(path, transcript.ToJson());
		}

		private static ConsoleTranscript BuildConsoleTranscript(ProfilerSnapshotSession session, string path)
		{
			return ConsoleTranscriptRecorder.Capture(session.id, session.startedUtc, session.capturedUtc, path);
		}

		private static void ConfigureProfilerDriver(ProfilerSnapshotSettings settings)
		{
			if (settings.CaptureHierarchy == false || EditorApplication.isPlaying == false || recordingSuspended)
			{
				RestoreProfilerDriverState();
				return;
			}

			try
			{
				CaptureProfilerDriverState();
				ProfilerDriver.enabled = true;
				SetProfilerDriverBool("profileEditor", false);
				SetProfilerDriverBool("deepProfiling", settings.DeepProfiling);
				SetProfilerDriverInt("maxHistoryLength", Math.Min(settings.FrameBufferLength, MaxHierarchyFramesToAnalyze));
			}
			catch (Exception ex)
			{
				RestoreProfilerDriverState();
				LogProfilerDriverWarning(ex);
			}
		}

		private static void CaptureProfilerDriverState()
		{
			if (profilerDriverManaged)
			{
				return;
			}

			profilerDriverOriginalEnabled = ProfilerDriver.enabled;
			object value;
			profilerDriverHasProfileEditor = TryGetProfilerDriverValue("profileEditor", out value) && value is bool;
			if (profilerDriverHasProfileEditor)
			{
				profilerDriverOriginalProfileEditor = (bool)value;
			}
			profilerDriverHasDeepProfiling = TryGetProfilerDriverValue("deepProfiling", out value) && value is bool;
			if (profilerDriverHasDeepProfiling)
			{
				profilerDriverOriginalDeepProfiling = (bool)value;
			}
			profilerDriverHasMaxHistoryLength = TryGetProfilerDriverValue("maxHistoryLength", out value) && value is int;
			if (profilerDriverHasMaxHistoryLength)
			{
				profilerDriverOriginalMaxHistoryLength = (int)value;
			}
			profilerDriverManaged = true;
		}

		private static void RestoreProfilerDriverState()
		{
			if (profilerDriverManaged == false)
			{
				return;
			}

			try
			{
				if (profilerDriverOriginalEnabled == false)
				{
					ProfilerDriver.enabled = false;
				}
				if (profilerDriverHasProfileEditor)
				{
					SetProfilerDriverBool("profileEditor", profilerDriverOriginalProfileEditor);
				}
				if (profilerDriverHasDeepProfiling)
				{
					SetProfilerDriverBool("deepProfiling", profilerDriverOriginalDeepProfiling);
				}
				if (profilerDriverHasMaxHistoryLength)
				{
					SetProfilerDriverInt("maxHistoryLength", profilerDriverOriginalMaxHistoryLength);
				}
				ProfilerDriver.enabled = profilerDriverOriginalEnabled;
			}
			catch (Exception ex)
			{
				LogProfilerDriverWarning(ex);
			}
			finally
			{
				profilerDriverManaged = false;
				profilerDriverHasProfileEditor = false;
				profilerDriverHasDeepProfiling = false;
				profilerDriverHasMaxHistoryLength = false;
			}
		}

		private static void LogProfilerDriverWarning(Exception ex)
		{
			if (profilerDriverWarningLogged)
			{
				return;
			}

			profilerDriverWarningLogged = true;
			Debug.LogWarning("Unity Cursor Toolkit could not change ProfilerDriver state for profiler snapshots. Hierarchy capture may be unavailable. " + ex.Message);
		}

#if UNITY_2020_2_OR_NEWER
		private static void LogHierarchyColumnWarning(Exception ex)
		{
			if (hierarchyColumnWarningLogged)
			{
				return;
			}

			hierarchyColumnWarningLogged = true;
			Debug.LogWarning("Unity Cursor Toolkit could not read a profiler hierarchy column. Some hot path values may be omitted. " + ex.Message);
		}
#endif

		private static void SetProfilerDriverBool(string name, bool value)
		{
			Type type = typeof(ProfilerDriver);
			PropertyInfo property = type.GetProperty(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (property != null && property.CanWrite)
			{
				property.SetValue(null, value, null);
				return;
			}

			FieldInfo field = type.GetField(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (field != null)
			{
				field.SetValue(null, value);
			}
		}

		private static bool TryGetProfilerDriverValue(string name, out object value)
		{
			Type type = typeof(ProfilerDriver);
			PropertyInfo property = type.GetProperty(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (property != null && property.CanRead)
			{
				value = property.GetValue(null, null);
				return true;
			}

			FieldInfo field = type.GetField(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (field != null)
			{
				value = field.GetValue(null);
				return true;
			}

			value = null;
			return false;
		}

		private static int GetProfilerDriverInt(string name, int fallback)
		{
			Type type = typeof(ProfilerDriver);
			PropertyInfo property = type.GetProperty(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (property != null)
			{
				object value = property.GetValue(null, null);
				return value is int ? (int)value : fallback;
			}

			FieldInfo field = type.GetField(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (field != null)
			{
				object value = field.GetValue(null);
				return value is int ? (int)value : fallback;
			}

			return fallback;
		}

		private static void SetProfilerDriverInt(string name, int value)
		{
			Type type = typeof(ProfilerDriver);
			PropertyInfo property = type.GetProperty(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (property != null && property.CanWrite)
			{
				property.SetValue(null, value, null);
				return;
			}

			FieldInfo field = type.GetField(name, BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic);
			if (field != null)
			{
				field.SetValue(null, value);
			}
		}

		private static string StoreTempSession(ProfilerSnapshotSession session, bool includeRaw)
		{
			Directory.CreateDirectory(TempFolder);
			string path = Path.Combine(TempFolder, session.id + ".json");
			session.sessionPath = path;
			File.WriteAllText(path, session.ToJson(includeRaw));
			TrimTempSessions();
			return path;
		}

		private static void TrimTempSessions()
		{
			Directory.CreateDirectory(TempFolder);
			DirectoryInfo directory = new DirectoryInfo(TempFolder);
			FileInfo[] allFiles = directory.GetFiles("*.json");
			for (int i = 0; i < allFiles.Length; i++)
			{
				if (IsConsoleTranscriptFile(allFiles[i].Name) == false)
				{
					continue;
				}

				string sessionName = allFiles[i].Name.Substring(0, allFiles[i].Name.Length - ".console.json".Length) + ".json";
				if (File.Exists(Path.Combine(TempFolder, sessionName)) == false)
				{
					allFiles[i].Delete();
				}
			}

			allFiles = directory.GetFiles("*.json");
			long totalBytes = 0L;
			for (int i = 0; i < allFiles.Length; i++)
			{
				totalBytes += allFiles[i].Length;
			}

			FileInfo[] files = allFiles
				.Where(f => IsConsoleTranscriptFile(f.Name) == false)
				.OrderByDescending(f => f.LastWriteTimeUtc)
				.ToArray();
			int limit = ProfilerSnapshotSettings.Current.TempSessionLimit;
			for (int i = files.Length - 1; i >= 0; i--)
			{
				bool exceedsCount = i >= limit;
				if (exceedsCount == false && totalBytes <= MaxTempSessionBytes)
				{
					break;
				}

				string consolePath = GetConsoleTranscriptPath(files[i].FullName);
				totalBytes -= files[i].Length;
				files[i].Delete();
				if (File.Exists(consolePath))
				{
					totalBytes -= new FileInfo(consolePath).Length;
					File.Delete(consolePath);
				}
			}
		}

		private static void AppendSessionFiles(StringBuilder sb, string folder, string kind, ref bool first)
		{
			if (Directory.Exists(folder) == false)
			{
				return;
			}

			FileInfo[] files = new DirectoryInfo(folder).GetFiles("*.json")
				.Where(f => IsConsoleTranscriptFile(f.Name) == false)
				.OrderByDescending(f => f.LastWriteTimeUtc)
				.ToArray();
			for (int i = 0; i < files.Length; i++)
			{
				if (first == false) sb.Append(",");
				first = false;
				string id = Path.GetFileNameWithoutExtension(files[i].Name);
				sb.Append("{\"id\":\"").Append(ProfilerSnapshotJson.Escape(id)).Append("\",");
				sb.Append("\"kind\":\"").Append(kind).Append("\",");
				sb.Append("\"path\":\"").Append(ProfilerSnapshotJson.Escape(files[i].FullName)).Append("\",");
				sb.Append("\"lastWriteUtc\":\"").Append(files[i].LastWriteTimeUtc.ToString("O", CultureInfo.InvariantCulture)).Append("\",");
				sb.Append("\"bytes\":").Append(files[i].Length.ToString(CultureInfo.InvariantCulture)).Append("}");
			}
		}

		private static string ResolveSessionPath(string id, bool includeSaved)
		{
			if (string.IsNullOrEmpty(id))
			{
				return null;
			}

			string safeId = Path.GetFileNameWithoutExtension(id);
			string temp = Path.Combine(TempFolder, safeId + ".json");
			if (File.Exists(temp))
			{
				return temp;
			}

			if (includeSaved)
			{
				string saved = Path.Combine(SavedFolder, safeId + ".json");
				if (File.Exists(saved))
				{
					return saved;
				}
			}

			return null;
		}

		private static bool IsConsoleTranscriptFile(string fileName)
		{
			return fileName.EndsWith(".console.json", StringComparison.OrdinalIgnoreCase);
		}

		private static string GetConsoleTranscriptPath(string sessionPath)
		{
			string folder = Path.GetDirectoryName(sessionPath);
			string id = Path.GetFileNameWithoutExtension(sessionPath);
			return Path.Combine(folder ?? string.Empty, id + ".console.json");
		}

		private static void DeleteFiles(string folder, string pattern)
		{
			if (Directory.Exists(folder) == false)
			{
				return;
			}

			string[] files = Directory.GetFiles(folder, pattern);
			for (int i = 0; i < files.Length; i++)
			{
				File.Delete(files[i]);
			}
		}

		private static string CreateSessionId()
		{
			string mode = EditorApplication.isPlaying ? "play" : "editor";
			return mode + "_" + DateTime.UtcNow.ToString("yyyyMMdd_HHmmss_fff", CultureInfo.InvariantCulture);
		}

		private static string FormatUtc(DateTime value)
		{
			return value.ToString("O", CultureInfo.InvariantCulture);
		}

		private static string ProjectRoot
		{
			get
			{
				string dataPath = Application.dataPath.Replace("\\", "/");
				return dataPath.EndsWith("/Assets", StringComparison.Ordinal)
					? dataPath.Substring(0, dataPath.Length - "/Assets".Length)
					: Directory.GetCurrentDirectory();
			}
		}

		private static string TempFolder => Path.Combine(ProjectRoot, SessionRootFolder, TempFolderName);
		private static string SavedFolder => Path.Combine(ProjectRoot, SessionRootFolder, SavedFolderName);
	}
}

#endif
