using System;
using System.Reflection;
using System.Collections.Generic;
using UnityEditor;

namespace Unterm.Editor
{
    internal static class UntermRuntimeCapabilities
    {
        private static readonly bool IsMono = typeof(object).Assembly.GetType("Mono.Runtime") != null;
        internal static bool IsCoreCLR => !IsMono && string.Equals(
            typeof(object).Assembly.GetName().Name, "System.Private.CoreLib", StringComparison.Ordinal);
        internal static bool CanExecuteDynamicCode => IsMono;

        internal static IReadOnlyList<Assembly> GetLoadedAssemblies()
        {
#if UNITY_6000_8_OR_NEWER || UNITY_7000_0_OR_NEWER
            if (IsCoreCLR) return UnityEngine.Assemblies.CurrentAssemblies.GetLoadedAssemblies();
#endif
            return IsMono ? AppDomain.CurrentDomain.GetAssemblies() : Array.Empty<Assembly>();
        }
    }

    internal static partial class UntermWindowLifecycle
    {
        internal static bool IsReloading { get; private set; }

#if UNITY_7000_0_OR_NEWER
        [Unity.Scripting.LifecycleManagement.OnCodeInitializing]
#else
        [InitializeOnLoadMethod]
#endif
        private static void Initialize()
        {
            IsReloading = false;
            Unsubscribe();
            // CoreCLR disables EditorWindows before the code teardown callbacks.
            AssemblyReloadEvents.beforeAssemblyReload += MarkReloading;
            EditorApplication.quitting += MarkQuitting;
        }

#if UNITY_7000_0_OR_NEWER
        [Unity.Scripting.LifecycleManagement.OnCodeUnloading]
#endif
        private static void Unsubscribe()
        {
            AssemblyReloadEvents.beforeAssemblyReload -= MarkReloading;
            EditorApplication.quitting -= MarkQuitting;
        }

        private static void MarkReloading() => IsReloading = true;

        private static void MarkQuitting() => IsReloading = false;
    }
}
