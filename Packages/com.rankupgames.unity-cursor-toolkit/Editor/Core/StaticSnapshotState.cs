#if UNITY_EDITOR
using System;
using UnityEditor;
using UnityEngine;

namespace UnityCursorToolkit.Core
{
	// No FilePathAttribute and no Save(): Unity retains only serialized native-memory state across reload.
	internal sealed class StaticSnapshotState : ScriptableSingleton<StaticSnapshotState>
	{
		private void OnEnable() { StaticSnapshotter.InitializeLifecycle(); }
		private void OnDisable() { StaticSnapshotter.DetachHooks(); }

		[SerializeField] internal bool enabled;
		[SerializeField] internal AssemblySelection[] assemblies = Array.Empty<AssemblySelection>();
		[SerializeField] internal int maxFields = 1000;
		[SerializeField] internal int maxScanMilliseconds = 10;
		[SerializeField] internal StaticSnapshotter.Snapshot latestSnapshot;
		[SerializeField] internal string previousTransition = "";
		[SerializeField] internal StaticSnapshotter.Diff latestDiff;

		[Serializable]
		internal struct AssemblySelection
		{
			public string name;
			public string outputPath;
			public string moduleVersion;
		}
	}
}
#endif
