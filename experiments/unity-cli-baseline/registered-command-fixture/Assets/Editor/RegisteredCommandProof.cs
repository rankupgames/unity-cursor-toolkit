using System;
using Unity.Pipeline;
using Unity.Pipeline.Commands;
using UnityEngine;

// Disposable proof only. Pure bounded input and output: no project, scene, asset or user data access,
// and no evaluation of caller-supplied code.
public static class RegisteredCommandProof
{
    [CliCommand("proof_echo", "Disposable proof only: return a deterministic result for a bounded integer.", MainThreadRequired = false)]
    public static object Echo([CliArg("value", "Integer input, bounded to 0-1000.")] int value = 0)
    {
        if (value < 0 || value > 1000) throw new ArgumentException("value must be 0-1000");
        Debug.Log("[RegisteredCommandProof] start|" + value);
        CliProgress.Report("Registered proof", current: 0, total: 1);
        CliProgress.Report("Registered proof", current: 1, total: 1);
        Debug.Log("[RegisteredCommandProof] finish|" + value);
        return new { completed = true, value, doubled = value * 2 };
    }
}
