using System;
using System.Collections;
using System.IO;
using System.Reflection;
using System.Threading;
using UnityCursorToolkit.AgentCommands;
using UnityEditor;
using UnityEngine;

[InitializeOnLoad]
internal static class HeadlessStaticInventoryCommand
{
    public static int InvestigationSentinel = 42;

    static HeadlessStaticInventoryCommand()
    {
        if (Application.isBatchMode)
            AgentCommandRegistry.Register("editor.investigate.static_inventory", "Inspect loaded static field metadata.", Inspect);
    }

    private static IEnumerator Inspect(AgentCommandContext context)
    {
        string marker = Environment.GetEnvironmentVariable("UCT_INVESTIGATION_MARKER");
        if (string.IsNullOrEmpty(marker))
        {
            context.Fail("The investigation marker path is required.");
            yield break;
        }

        File.WriteAllText(marker + ".pending", Application.unityVersion);
        File.Move(marker + ".pending", marker);
        Inputs inputs = context.ReadArgs<Inputs>();
        switch (inputs?.mode)
        {
            case "hold":
                Thread.Sleep(180000);
                context.Fail("The runner did not stop the fixture in time.");
                yield break;
            case "oversized":
                context.Succeed("Oversized fixture output.", "{\"padding\":\"" + new string('x', 8 * 1024 * 1024) + "\"}");
                yield break;
            case "scan":
                Type inventory = Type.GetType("UnityCursorToolkit.MCP.StaticInventoryTool, UnityCursorToolkit.Editor", true);
                object result = inventory.GetMethod("Collect", BindingFlags.Static | BindingFlags.NonPublic).Invoke(null, null);
                context.Succeed("Collected static field metadata.", JsonUtility.ToJson(result));
                yield break;
            default:
                context.Fail("Choose the scan or hold mode.");
                yield break;
        }
    }

    [Serializable]
    private sealed class Inputs
    {
        public string mode;
    }
}
