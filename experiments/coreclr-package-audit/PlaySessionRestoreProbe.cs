using System;
using System.IO;
using System.Reflection;
using UnityCursorToolkit;
using UnityEditor;
using UnityEngine;

/// <summary>Exercises error accounting across the early-callback and restore boundary in a disposable project.</summary>
internal static class PlaySessionRestoreProbe
{
	private const string StateKey = "UnityCursorToolkit.PlaySessions.";
	private const BindingFlags Static = BindingFlags.Static | BindingFlags.NonPublic;

	public static void Run()
	{
		string project = Directory.GetParent(Application.dataPath).FullName;
		if (!Application.isBatchMode || !string.Equals(project, Environment.GetEnvironmentVariable("UCT_SESSION_RESTORE_PROJECT"), StringComparison.OrdinalIgnoreCase))
			throw new InvalidOperationException("Run this probe only in the explicitly selected disposable batch project.");
		Type monitor = typeof(HotReloadHandler).Assembly.GetType("UnityCursorToolkit.PlaySessionMonitor", true);
		string root = (string)monitor.GetProperty("Root", Static).GetValue(null);
		if (Directory.Exists(root) || !string.IsNullOrEmpty(SessionState.GetString(StateKey + "ActiveSession", string.Empty)))
			throw new InvalidOperationException("The probe requires fresh Play Session storage.");

		if (!VerifyDisableBeforeRestore(monitor, root)) { EditorApplication.Exit(1); return; }
		monitor.GetField("session", Static).SetValue(null, null);

		const string id = "play_20000101_000000_1234abcd";
		string directory = Path.Combine(root, id);
		Directory.CreateDirectory(directory);
		string summary = Path.Combine(directory, "session.json");
		File.WriteAllText(summary, "{\"version\":1,\"id\":\"" + id + "\",\"snapshotCount\":0,\"droppedErrors\":3,\"errors\":[{\"key\":\"0000000000000001\",\"count\":1,\"announced\":true}]}");

		// Deliver the same callbacks the new domain attaches before Restore.
		monitor.GetField("enabled", Static).SetValue(null, true);
		monitor.GetField("acceptingErrors", Static).SetValue(null, true);
		SessionState.SetString(StateKey + "ActiveSession", id);
		MethodInfo onError = monitor.GetMethod("OnError", Static);
		for (int i = 0; i < 66; i++)
			onError.Invoke(null, new object[] { "Early fixture error " + i, string.Empty, LogType.Error });
		long earlyDrops = (long)monitor.GetField("droppedErrors", Static).GetValue(null);
		if (earlyDrops != 2) throw new InvalidOperationException("The early buffer did not drop two overflow errors.");

		monitor.GetMethod("Restore", Static).Invoke(null, null);
		var saved = JsonUtility.FromJson<Summary>(File.ReadAllText(summary));
		// Three saved drops, two early drops, and one early group displaced by the saved group.
		if (saved.droppedErrors != 6 || saved.endReason != "reload_interrupted")
			throw new InvalidOperationException("Expected 6 drops on restored finish, observed " + saved.droppedErrors + ".");
		Debug.Log("UCT_PLAY_SESSION_RESTORE_PROOF_PASS " + Application.unityVersion + " droppedErrors=" + saved.droppedErrors);
	}

	private static bool VerifyDisableBeforeRestore(Type monitor, string root)
	{
		const string id = "play_20000101_000001_1234abcd";
		string directory = Path.Combine(root, id);
		Directory.CreateDirectory(directory);
		string summary = Path.Combine(directory, "session.json");
		File.WriteAllText(summary, "{\"version\":1,\"id\":\"" + id + "\",\"snapshotCount\":0,\"droppedErrors\":0,\"errors\":[]}");
		monitor.GetField("enabled", Static).SetValue(null, true);
		var accepting = monitor.GetField("acceptingErrors", Static);
		accepting.SetValue(null, true);
		SessionState.SetString(StateKey + "ActiveSession", id);
		monitor.GetMethod("Configure", Static).Invoke(null, new object[] { false, false });
		if ((bool)accepting.GetValue(null) || !string.IsNullOrEmpty(SessionState.GetString(StateKey + "ActiveSession", string.Empty)))
		{
			Debug.LogError("UCT_DISABLE_DURING_RESTORE_FAILED");
			return false;
		}
		var saved = JsonUtility.FromJson<Summary>(File.ReadAllText(summary));
		if (saved.endReason != "reload_interrupted")
			throw new InvalidOperationException("The interrupted session was not saved before disabling capture.");
		Debug.Log("UCT_DISABLE_DURING_RESTORE_PASS");
		return true;
	}

	[Serializable]
	private sealed class Summary
	{
		public long droppedErrors = 0;
		public string endReason = string.Empty;
	}
}
