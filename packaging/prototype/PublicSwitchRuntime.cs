using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

internal static class PublicSwitchRuntime
{
    const uint Query = 0x1000, Stop = 0x1, Synchronize = 0x100000;
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeProcessHandle OpenProcess(uint rights, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(SafeProcessHandle process, int flags, StringBuilder name, ref int size);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(SafeProcessHandle process, int kind, IntPtr buffer, int bytes, out int needed);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CommandLineToArgvW(string commandLine, out int count);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(SafeProcessHandle process, uint code);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(SafeProcessHandle process, uint milliseconds);

    static bool SamePath(string first, string second)
    {
        return !String.IsNullOrWhiteSpace(first) && Path.IsPathRooted(first) &&
            String.Equals(Path.GetFullPath(first), Path.GetFullPath(second), StringComparison.OrdinalIgnoreCase);
    }

    static string Image(SafeProcessHandle process)
    {
        var result = new StringBuilder(32768);
        int size = result.Capacity;
        return QueryFullProcessImageName(process, 0, result, ref size) ? result.ToString() : null;
    }

    // Windows returns the process command line using a limited-query handle. Only inspect
    // arguments after the full executable path matches this installation's private Node.
    static string[] Arguments(SafeProcessHandle process)
    {
        int bytes;
        NtQueryInformationProcess(process, 60, IntPtr.Zero, 0, out bytes);
        if (bytes < IntPtr.Size * 2 || bytes > 131072) return null;
        var buffer = Marshal.AllocHGlobal(bytes);
        try
        {
            int needed;
            if (NtQueryInformationProcess(process, 60, buffer, bytes, out needed) != 0) return null;
            var length = (ushort)Marshal.ReadInt16(buffer);
            var chars = Marshal.ReadIntPtr(buffer, IntPtr.Size);
            long offset = chars.ToInt64() - buffer.ToInt64();
            if (length == 0 || length % 2 != 0 || offset < 0 || offset + length > bytes) return null;
            var command = Marshal.PtrToStringUni(chars, length / 2);
            int count;
            var argv = CommandLineToArgvW(command, out count);
            if (argv == IntPtr.Zero) return null;
            try
            {
                var values = new string[count];
                for (int i = 0; i < count; i++)
                    values[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(argv, i * IntPtr.Size));
                return values;
            }
            finally { LocalFree(argv); }
        }
        finally { Marshal.FreeHGlobal(buffer); }
    }

    static bool IsPanelServer(SafeProcessHandle process, string runtime, string dataHome)
    {
        var args = Arguments(process);
        if (args == null || args.Length != 2) return false;
        return SamePath(args[1], Path.Combine(runtime, "panel-server.mjs")) ||
            SamePath(args[1], Path.Combine(dataHome, "platform-trial", "trial-panel.mjs"));
    }

    static bool BusyRecord(string path)
    {
        var json = new JavaScriptSerializer {MaxJsonLength=32*1024*1024};
        var row = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(path));
        object state;
        if (row == null || !row.TryGetValue("status", out state) || !(state is string))
            throw new IOException("无法核对工作台任务状态。请先在面板的结果页确认所有任务已结束。");
        switch ((string)state)
        {
            case "ready": case "completed": case "failed": case "stopped": case "applied": case "partial": return false;
            default: return true;
        }
    }

    static void CheckIdle(string dataHome)
    {
        foreach (var data in new [] {Path.Combine(dataHome, "data"),Path.Combine(dataHome, "platform-trial")})
        {
            var jobs = Path.Combine(data,"jobs");
            if (Directory.Exists(jobs))
                foreach (var owner in Directory.EnumerateDirectories(jobs))
                    foreach (var job in Directory.EnumerateDirectories(owner))
                    {
                        var record = Path.Combine(job, "job.json");
                        // A just-created directory may be capturing the initial PS reference.
                        if (!File.Exists(record) && Directory.GetCreationTimeUtc(job) < DateTime.UtcNow.AddMinutes(-5)) continue;
                        if (!File.Exists(record) || BusyRecord(record)) throw new IOException("工作台有进行中的任务。请待其完成后重试。");
                    }
            var runs = Path.Combine(data, "agent-runs");
            if (Directory.Exists(runs))
                foreach (var owner in Directory.EnumerateDirectories(runs))
                    foreach (var record in Directory.EnumerateFiles(owner, "*.json"))
                        if (BusyRecord(record)) throw new IOException("设计 Agent 正在工作。请等待任务完成后重试。");
        }
        foreach (var bridge in new [] {Path.Combine(dataHome,"bridge"),Path.Combine(dataHome,"platform-trial","bridge")})
            if (Directory.Exists(bridge))
                foreach (var operation in Directory.EnumerateDirectories(bridge,"com-*"))
                    if (File.Exists(Path.Combine(operation,"bridge.vbs")) && !File.Exists(Path.Combine(operation,"result.txt")))
                        throw new IOException("工作台正在等待 Photoshop 的操作回执。请完成画布上的操作后重试。");
    }

    internal static void ReleaseIdle(string runtime, string dataHome)
    {
        var exe = Path.Combine(runtime, "node.exe");
        if (!File.Exists(exe)) return;
        int session;
        using (var self = Process.GetCurrentProcess()) session = self.SessionId;
        var candidates = new List<Process>();
        try
        {
            foreach (var other in Process.GetProcessesByName("node"))
            {
                bool retained = false;
                try
                {
                    using (var query = OpenProcess(Query, false, other.Id))
                    {
                        if (query.IsInvalid || !SamePath(Image(query), exe)) continue;
                        // This executable might be intentionally reused for other user scripts.
                        if (other.SessionId != session || !IsPanelServer(query, runtime, dataHome))
                            throw new IOException("插件的专用 Node 被另一个任务占用（PID " + other.Id +
                                "）。请先结束该任务，再点击重试。");
                        candidates.Add(other);
                        retained = true;
                    }
                }
                catch (InvalidOperationException) { /* Process exited during enumeration. */ }
                finally { if (!retained) other.Dispose(); }
            }
            if (candidates.Count != 0)
            {
                CheckIdle(dataHome);
                Thread.Sleep(500);
                CheckIdle(dataHome);
            }
            foreach (var service in candidates)
            {
                if (service.HasExited) continue;
                if (service.CloseMainWindow() && service.WaitForExit(2500)) continue;
                // The earlier headless panel service has no shutdown endpoint or main window.
                // Recheck the image and entry point on the exact handle used to terminate it.
                using (var handle = OpenProcess(Query | Stop | Synchronize, false, service.Id))
                {
                    if (handle.IsInvalid)
                    {
                        if (service.HasExited) continue;
                        throw new IOException("Windows 未允许退出工作台后台（PID " + service.Id +
                            "）。请用启动工作台的 Windows 用户退出该后台，再点击重试。");
                    }
                    if (!SamePath(Image(handle), exe) || !IsPanelServer(handle, runtime, dataHome))
                        throw new IOException("工作台后台进程已变化。请重试。");
                    CheckIdle(dataHome);
                    if (!TerminateProcess(handle, 0) || WaitForSingleObject(handle, 5000) != 0)
                        throw new IOException("专用工作台后台仍在退出，请稍后重试。");
                }
            }
        }
        finally { foreach (var service in candidates) service.Dispose(); }
        // The Windows image section may outlive its process, and a scanner may reopen the
        // file briefly. Allow a short stable window before handing it to Setup.
        var elapsed = Stopwatch.StartNew();
        int consecutive = 0;
        do
        {
            try
            {
                using (File.Open(exe, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {}
                if (++consecutive == 3) return;
            }
            catch (IOException) { consecutive = 0; }
            Thread.Sleep(200);
        } while (elapsed.ElapsedMilliseconds < 4000);
        throw new IOException("工作台运行时文件仍被占用。请退出占用它的程序后重试。");
    }
}
