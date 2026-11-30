// Executes only in an owned disposable project. Drives session_monitor through the real MCP handler across a Mono domain reload.
using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using UnityCursorToolkit.Core;
using UnityCursorToolkit.MCP;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

[InitializeOnLoad]
public static class PlaySessionMonitorProbe
{
	private const string Marker = "UCT_PlaySessionProof_Marker";
	private const string ErrorText = "UCT_PLAY_SESSION_PROOF_ERROR";
	private const string SavedScenePath = "Assets/UCTProofSaved.unity", RuntimeSceneA = "UCT Proof Runtime A", RuntimeSceneB = "UCT Proof \"Runtime\" B";
	private static readonly string Evidence = Environment.GetEnvironmentVariable("UCT_LIFECYCLE_EVIDENCE_PATH");
	private static readonly int Pid = System.Diagnostics.Process.GetCurrentProcess().Id;
	private static readonly bool Enabled = Environment.GetEnvironmentVariable("UCT_PLAY_SESSION_PROOF") == "1";
	private static string FailedCheck = "start";
	private static int waitFrames;

	static PlaySessionMonitorProbe()
	{
		if (!Enabled) return;
		EditorApplication.update += Pump;
		if (Phase() >= 0) Record("domainLoaded", "\"phase\":" + Phase() + ",\"playing\":" + Bool(EditorApplication.isPlayingOrWillChangePlaymode));
	}

	public static void Run()
	{
		try
		{
			Require(Enabled && File.Exists(Evidence + ".owner") && File.ReadAllText(Evidence + ".owner") == Pid.ToString(), "owner");
			string root = Path.Combine(Directory.GetParent(Application.dataPath).FullName, "Library/UnityCursorToolkit/PlaySessions");
			Require(!Directory.Exists(root) && !Directory.Exists(Path.Combine(root, "../ProfilerSessions/saved")), "fresh_storage");
			Record("start", "\"originalOptionsEnabled\":" + Bool(EditorSettings.enterPlayModeOptionsEnabled) + ",\"originalOptions\":" + (int)EditorSettings.enterPlayModeOptions);
			EditorSettings.enterPlayModeOptionsEnabled = false;
			Require(EditorSceneManager.SaveScene(EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single), SavedScenePath), "scene_fixture_saved");
			var status = Status();
			Require(status.success && !status.enabled && !status.active, "opt_in_default_disabled");
			string refused = Call("{\"action\":\"capture\",\"reason\":\"before_play\"}");
			Require(refused.Contains("\"success\":false") && refused.Contains("play_session_required"), "capture_requires_play");
			Require(Call("{\"action\":\"configure\",\"enabled\":true,\"captureOnError\":true}").Contains("\"success\":true"), "configure_enabled");
			Require(Status().enabled, "status_enabled");
			SetPhase(1); EditorApplication.isPlaying = true;
		}
		catch (Exception error) { Finish(false, error); }
	}

	private static void Pump()
	{
		int phase = Phase();
		if (phase < 1 || phase > 4) return;
		try
		{
			if (File.Exists(Evidence + ".stop")) { FailedCheck = "stop_requested"; throw new TimeoutException("Runner budget expired."); }
			if (EditorApplication.isCompiling || EditorApplication.isUpdating) return;
			if (phase == 1 && EditorApplication.isPlaying)
			{
				var status = Status();
				if (!status.active || status.snapshotCount < 1) return;
				var marker = new GameObject(Marker);
				Debug.LogError(ErrorText, marker);
				waitFrames = 0; SetPhase(2); return;
			}
			if (phase == 2 && EditorApplication.isPlaying)
			{
				// Drain takes one error group per tick, so wait for the marker's own group instead of any error snapshot.
				var status = Status();
				var group = MarkerGroup(Summary(status.sessionId));
				if (group == null || string.IsNullOrEmpty(group.snapshotId)) { Require(++waitFrames < 600, "marker_snapshot_wait"); return; }
				string id = status.sessionId;
				var manual = JsonUtility.FromJson<CaptureResult>(Call("{\"action\":\"capture\",\"reason\":\"proof_manual\"}"));
				Require(manual.success && manual.sessionId == id && !string.IsNullOrEmpty(manual.snapshotId), "manual_capture");
				var snapshot = JsonUtility.FromJson<ReadResult>(Call("{\"action\":\"read\",\"sessionId\":\"" + id + "\",\"snapshotId\":\"" + group.snapshotId + "\",\"limit\":200}")).snapshot;
				Require(snapshot != null && snapshot.reason == "error" && snapshot.error != null && snapshot.error.key == group.key && snapshot.error.message.Contains(ErrorText), "error_snapshot_message");
				Require(snapshot.objects.Exists(item => item.name == Marker), "error_snapshot_marker_object");
				Record("errorSnapshot", "\"snapshotId\":" + Quote(group.snapshotId) + ",\"manualSnapshotId\":" + Quote(manual.snapshotId) + ",\"contextEvidence\":" + Quote(snapshot.contextEvidence)
					+ ",\"contextInstanceId\":" + snapshot.contextInstanceId + ",\"contextObjectInstanceId\":" + snapshot.contextObjectInstanceId + ",\"candidateObjectIds\":" + snapshot.candidateObjectIds.Count
					+ ",\"consoleMessageMatchCount\":" + snapshot.consoleMessageMatchCount + ",\"matchedConsoleIndex\":" + snapshot.matchedConsoleIndex + ",\"objects\":" + snapshot.objects.Count);
				var added = Compare(id, "snapshot-0001", group.snapshotId);
				Require(added.success && added.identityComparison == "captured_session_local_ids" && added.objectComparisonAvailable, "compare_same_session");
				Require(added.changes.Exists(change => change.kind == "added" && snapshot.objects.Exists(item => item.name == Marker && item.instanceId == change.instanceId && item.entityId == change.entityId)), "compare_marker_added");
				var steady = Compare(id, group.snapshotId, manual.snapshotId);
				Require(steady.success && !steady.changes.Exists(change => change.kind == "added"), "compare_steady");
				Record("compare", "\"addedChanges\":" + added.capturedChangeCount + ",\"steadyChanges\":" + steady.capturedChangeCount + ",\"steadyUnchanged\":" + steady.unchangedObjectCount);
					waitFrames = 0; SetPhase(3); return;
			}
			if (phase == 3 && EditorApplication.isPlaying)
			{
				// Let the frame-bounded recorders collect Play frames before the capture.
				if (++waitFrames < 120) return;
				// Saved scene first, then two unsaved runtime scenes; activate the last so the active flag is not the default first scene.
				Scene savedScene = SceneManager.GetSceneByPath(SavedScenePath);
				Require(savedScene.isLoaded && SceneManager.sceneCount == 1, "scene_fixture_loaded");
				SceneManager.CreateScene(RuntimeSceneA);
				Require(SceneManager.SetActiveScene(SceneManager.CreateScene(RuntimeSceneB)), "scene_fixture_active");
				string[] capturedScenes = { SceneLine("UCTProofSaved", SavedScenePath, false), SceneLine(RuntimeSceneA, "", false), SceneLine(RuntimeSceneB, "", true) };
				string currentJson = Call("profiler_snapshot", "{\"action\":\"current\",\"includeRaw\":true,\"includeConsole\":true}");
				var session = JsonUtility.FromJson<ProfilerCurrent>(currentJson).session;
				Require(currentJson.Contains("\"success\":true") && session != null && session.mode == "play" && session.isPlaying && session.id.StartsWith("play_"), "profiler_current");
				Require(session.metrics.Exists(item => item.valid && item.count > 0 && item.max > 0), "profiler_metric_signal");
				Require(session.consoleEntryCount > 0 && session.consoleErrorGroupCount > 0, "profiler_console_counts");
				Require(ScenesMatch(session, "", capturedScenes), "profiler_loaded_scenes");
				var saved = JsonUtility.FromJson<ProfilerSaved>(Call("profiler_snapshot", "{\"action\":\"saveSession\",\"id\":" + Quote(session.id) + "}"));
				Require(saved.success && saved.id == session.id && File.Exists(saved.path) && File.Exists(saved.consolePath) && Path.GetFileName(Path.GetDirectoryName(saved.path)) == "saved", "profiler_save");
				var read = JsonUtility.FromJson<ProfilerCurrent>(Call("profiler_snapshot", "{\"action\":\"readSession\",\"sessionId\":" + Quote(session.id) + "}")).session;
				Require(read != null && read.id == session.id && read.capturedUtc == session.capturedUtc && read.metrics.Count == session.metrics.Count && read.frameTimings.Count == session.frameTimings.Count, "profiler_read_matches");
				string transcriptJson = Call("profiler_snapshot", "{\"action\":\"readConsoleTranscript\",\"id\":" + Quote(session.id) + "}");
				var transcript = JsonUtility.FromJson<ProfilerTranscriptResult>(transcriptJson).consoleTranscript;
				Require(transcript != null && transcript.sessionId == session.id && transcript.capturedUtc == session.capturedUtc && transcript.entryCount == session.consoleEntryCount && transcriptJson.Contains(ErrorText), "profiler_transcript_marker");
				var listed = JsonUtility.FromJson<ProfilerList>(Call("profiler_snapshot", "{\"action\":\"listSessions\",\"includeSaved\":true}"));
				Require(listed.sessions.Exists(item => item.id == session.id && item.kind == "saved"), "profiler_list_saved");
				Require(MarkdownScenes().Contains(SceneBlock("", capturedScenes)), "profiler_markdown_scenes");
				Require(SceneManager.SetActiveScene(savedScene), "scene_fixture_reactivated");
				Require(MarkdownScenes().Contains(SceneBlock(SavedScenePath, SceneLine("UCTProofSaved", SavedScenePath, true), SceneLine(RuntimeSceneA, "", false), SceneLine(RuntimeSceneB, "", false))), "profiler_markdown_active_changed");
				var savedRead = JsonUtility.FromJson<ProfilerSessionRow>(File.ReadAllText(saved.path));
				Require(savedRead.capturedUtc == session.capturedUtc && ScenesMatch(savedRead, "", capturedScenes), "profiler_saved_scenes_preserved");
				var metrics = new List<string>();
				foreach (var item in session.metrics)
					metrics.Add("{\"name\":" + Quote(item.name) + ",\"unit\":" + Quote(item.unit) + ",\"valid\":" + Bool(item.valid) + ",\"count\":" + item.count + ",\"avg\":" + item.avg.ToString("R", System.Globalization.CultureInfo.InvariantCulture) + ",\"error\":" + Quote(item.error) + "}");
				var sceneRows = session.loadedScenes.ConvertAll(item => "{\"name\":" + Quote(item.name) + ",\"path\":" + Quote(item.path) + ",\"isActive\":" + Bool(item.isActive) + "}");
				Record("profilerCapture", "\"sessionId\":" + Quote(session.id) + ",\"capturedUtc\":" + Quote(session.capturedUtc) + ",\"activeScene\":" + Quote(session.activeScene) + ",\"loadedScenes\":[" + string.Join(",", sceneRows) + "]"
					+ ",\"bottleneck\":" + Quote(session.bottleneck)
					+ ",\"frameTimingStatsEnabled\":" + Bool(session.frameTimingStatsEnabled) + ",\"frameTimings\":" + session.frameTimings.Count + ",\"hotFrames\":" + session.hotFrames.Count + ",\"hotPaths\":" + session.hotPaths.Count
					+ ",\"consoleEntryCount\":" + session.consoleEntryCount + ",\"consoleErrorGroupCount\":" + session.consoleErrorGroupCount + ",\"warnings\":" + Quote(string.Join(" | ", session.warnings))
					+ ",\"metrics\":[" + string.Join(",", metrics) + "]");
				SetPhase(4); EditorApplication.isPlaying = false; return;
			}
			if (phase == 4 && !EditorApplication.isPlaying && !EditorApplication.isPlayingOrWillChangePlaymode)
			{
				var status = Status();
				Require(!status.active && !string.IsNullOrEmpty(status.sessionId), "session_closed");
				var summary = Summary(status.sessionId);
				Require(summary != null && summary.endReason == "exiting_play" && !string.IsNullOrEmpty(summary.endedUtc), "summary_ended");
				Require(summary.reloadObserved && !summary.interrupted, "summary_reload_observed");
				var group = MarkerGroup(summary);
				Require(summary.snapshotCount >= 4 && group != null && !string.IsNullOrEmpty(group.snapshotId), "summary_marker_group");
				var kinds = new List<string>();
				foreach (var item in JsonUtility.FromJson<TimelineResult>(Call("{\"action\":\"timeline\",\"limit\":100}")).events) kinds.Add(item.kind);
				foreach (var kind in new[] { "session_started", "session_reloading", "session_resumed", "error_observed", "snapshot_captured", "session_ended" })
					Require(kinds.Contains(kind), "timeline_" + kind);
				Require(kinds.IndexOf("session_reloading") < kinds.IndexOf("session_resumed") && kinds.IndexOf("session_resumed") < kinds.IndexOf("error_observed"), "timeline_order");
				string directory = Path.Combine(Directory.GetParent(Application.dataPath).FullName, "Library/UnityCursorToolkit/PlaySessions", status.sessionId);
				Require(File.Exists(Path.Combine(directory, "session.json")), "persisted_summary");
				for (int index = 1; index <= summary.snapshotCount; index++)
					Require(File.Exists(Path.Combine(directory, "snapshot-" + index.ToString("D4") + ".json")), "persisted_snapshots");
				Record("sessionClosed", "\"endReason\":" + Quote(summary.endReason) + ",\"snapshotCount\":" + summary.snapshotCount + ",\"observedErrors\":" + summary.observedErrors
					+ ",\"errorGroups\":" + summary.errors.Count + ",\"reloadObserved\":" + Bool(summary.reloadObserved) + ",\"timelineKinds\":" + Quote(string.Join(",", kinds)) + ",\"lastFailure\":" + Quote(summary.lastFailure)
					+ ",\"profilerPath\":" + Quote(summary.profilerPath) + ",\"consolePath\":" + Quote(summary.consolePath));
				Finish(true, null);
			}
		}
		catch (Exception error) { Finish(false, error); }
	}

	private static void Finish(bool passed, Exception error)
	{
		EditorApplication.update -= Pump;
		SetPhase(9);
		if (EditorApplication.isPlaying) { EditorApplication.isPlaying = false; EditorApplication.delayCall += () => Finish(false, error); return; }
		var start = Find("start");
		if (start != null) { EditorSettings.enterPlayModeOptionsEnabled = start.originalOptionsEnabled; EditorSettings.enterPlayModeOptions = (EnterPlayModeOptions)start.originalOptions; }
		try { Call("{\"action\":\"configure\",\"enabled\":false}"); } catch { }
		Record("complete", "\"passed\":" + Bool(passed) + ",\"check\":" + Quote(passed ? "all" : FailedCheck) + (error == null ? string.Empty : ",\"error\":" + Quote(error.Message)));
		EditorApplication.Exit(passed ? 0 : 1);
	}

	private static string Call(string json) { return Call("session_monitor", json); }
	private static string Call(string tool, string json)
	{
		MCPBridge.Initialize();
		var handlers = (Dictionary<string, IToolHandler>)typeof(MCPBridge).GetField("_handlers", BindingFlags.Static | BindingFlags.NonPublic).GetValue(null);
		IToolHandler handler = null;
		Require(handlers != null && handlers.TryGetValue(tool, out handler), "handler_registered");
		return handler.HandleCommand(json);
	}
	private static SummaryRow Summary(string id) { return JsonUtility.FromJson<SummaryResult>(Call("{\"action\":\"read\",\"sessionId\":\"" + id + "\"}")).session; }
	private static ErrorRow MarkerGroup(SummaryRow summary) { return summary == null ? null : summary.errors.Find(item => item.message != null && item.message.Contains(ErrorText)); }
	private static StatusResult Status() { return JsonUtility.FromJson<StatusResult>(Call("{\"action\":\"status\"}")); }
	private static CompareResult Compare(string id, string first, string second)
	{ return JsonUtility.FromJson<CompareResult>(Call("{\"action\":\"compare\",\"sessionId\":\"" + id + "\",\"snapshotId\":\"" + first + "\",\"otherSessionId\":\"" + id + "\",\"otherSnapshotId\":\"" + second + "\",\"limit\":200}")); }

	// Mirrors the ProfilerSnapshotFormatter scene line so JSON and markdown assert one ordered contract.
	private static string SceneLine(string name, string path, bool active) { return "  - " + name + " | " + path + " | active:" + Bool(active); }
	private static string SceneBlock(string active, params string[] lines) { return "activeScene: " + active + "\nloadedScenes:\n" + string.Join("\n", lines) + "\nstoredPath: "; }
	private static bool ScenesMatch(ProfilerSessionRow session, string active, string[] lines)
	{ return session.activeScene == active && string.Join("\n", session.loadedScenes.ConvertAll(item => SceneLine(item.name, item.path, item.isActive))) == string.Join("\n", lines); }
	private static string MarkdownScenes()
	{
		var result = JsonUtility.FromJson<MarkdownResult>(Call("profiler_snapshot", "{\"action\":\"current\",\"format\":\"markdown\",\"includeConsole\":false}"));
		Require(result.success && result.format == "markdown" && result.content.StartsWith("## Profiler Session"), "profiler_markdown");
		return result.content.Replace("\r\n", "\n");
	}

	private static void Require(bool condition, string id) { if (!condition) { FailedCheck = id; throw new InvalidOperationException(id); } }
	private static void Record(string callback, string fields) { File.AppendAllText(Evidence, "{\"callback\":\"" + callback + "\",\"pid\":" + Pid + (fields.Length > 0 ? "," + fields : string.Empty) + "}\n"); }
	private static void SetPhase(int phase) { Record("phase", "\"phase\":" + phase); }
	private static int Phase() { int phase = -1; foreach (var item in Events()) if (item.callback == "phase") phase = item.phase; return phase; }
	private static ProofEvent Find(string callback) { return Events().Find(item => item.callback == callback); }
	private static List<ProofEvent> Events()
	{
		var result = new List<ProofEvent>();
		if (string.IsNullOrEmpty(Evidence) || !File.Exists(Evidence)) return result;
		foreach (var line in File.ReadAllLines(Evidence)) { var item = JsonUtility.FromJson<ProofEvent>(line); if (item != null && item.pid == Pid) result.Add(item); }
		return result;
	}
	private static string Bool(bool value) { return value ? "true" : "false"; }
	private static string Quote(string value) { return "\"" + (value ?? string.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r") + "\""; }

	[Serializable] private sealed class ProofEvent { public string callback; public int pid, phase, originalOptions; public bool originalOptionsEnabled; }
	[Serializable] private sealed class StatusResult { public bool success, enabled, active; public string sessionId, lastFailure; public int snapshotCount, observedErrors; }
	[Serializable] private sealed class ErrorRow { public string key, message, snapshotId; }
	[Serializable] private sealed class ObjectRow { public int instanceId; public string entityId, name; }
	[Serializable] private sealed class SnapshotRow { public string reason, contextEvidence; public int contextInstanceId, contextObjectInstanceId, consoleMessageMatchCount, matchedConsoleIndex; public ErrorRow error; public List<int> candidateObjectIds = new List<int>(); public List<ObjectRow> objects = new List<ObjectRow>(); }
	[Serializable] private sealed class CaptureResult { public bool success; public string sessionId, snapshotId; }
	[Serializable] private sealed class ReadResult { public SnapshotRow snapshot; }
	[Serializable] private sealed class SummaryRow { public string endedUtc, endReason, lastFailure, profilerPath, consolePath; public int snapshotCount, observedErrors; public bool interrupted, reloadObserved; public List<ErrorRow> errors = new List<ErrorRow>(); }
	[Serializable] private sealed class SummaryResult { public SummaryRow session; }
	[Serializable] private sealed class EventRow { public string kind; }
	[Serializable] private sealed class TimelineResult { public List<EventRow> events = new List<EventRow>(); }
	[Serializable] private sealed class ChangeRow { public int instanceId; public string entityId, kind; }
	[Serializable] private sealed class MetricRow { public string name, unit, error; public bool valid; public int count; public double max, avg; }
	[Serializable] private sealed class SceneRow { public string name, path; public bool isActive; }
	[Serializable] private sealed class MarkdownResult { public bool success; public string format, content; }
	[Serializable] private sealed class ProfilerSessionRow { public string id, mode, capturedUtc, bottleneck, activeScene; public List<SceneRow> loadedScenes = new List<SceneRow>(); public bool isPlaying, frameTimingStatsEnabled; public int consoleEntryCount, consoleErrorGroupCount;
		public List<MetricRow> metrics = new List<MetricRow>(); public List<ObjectRow> frameTimings = new List<ObjectRow>(), hotFrames = new List<ObjectRow>(), hotPaths = new List<ObjectRow>(); public List<string> warnings = new List<string>(); }
	[Serializable] private sealed class ProfilerCurrent { public ProfilerSessionRow session; }
	[Serializable] private sealed class ProfilerSaved { public bool success; public string id, path, consolePath; }
	[Serializable] private sealed class TranscriptRow { public string sessionId, capturedUtc; public int entryCount; }
	[Serializable] private sealed class ProfilerTranscriptResult { public TranscriptRow consoleTranscript; }
	[Serializable] private sealed class SessionFileRow { public string id, kind; }
	[Serializable] private sealed class ProfilerList { public List<SessionFileRow> sessions = new List<SessionFileRow>(); }
	[Serializable] private sealed class CompareResult { public bool success, objectComparisonAvailable; public string identityComparison; public int capturedChangeCount, unchangedObjectCount; public List<ChangeRow> changes = new List<ChangeRow>(); }
}
