using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

// build.ps1 generates the release version and trusted hashes from the same
// staged payload that it embeds as the "public-setup" manifest resource.
public static partial class SwitchPublic
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool MoveFileEx(string source, string destination, uint flags);
    static void ReplaceFile(string source, string destination)
    {
        if (!MoveFileEx(source, destination, 9)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static string Hash(string file)
    {
        using (var algorithm = SHA256.Create())
        using (var input = File.OpenRead(file))
            return BitConverter.ToString(algorithm.ComputeHash(input)).Replace("-", "");
    }

    // The public build starts its own local account service when no distribution file
    // exists. Preserve the complete original if no separate team account was configured.
    public static string ChangeChannel(string config, Action installAndCheck)
    {
        string backup = null, expectedHash = null;
        if (File.Exists(config))
        {
            var original = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(config));
            if (original == null) throw new IOException("工作台配置无效，无法继续。");
            object endpoint, accounts;
            bool hasPlatform = original.TryGetValue("platformUrl", out endpoint) &&
                !String.IsNullOrWhiteSpace(endpoint as string);
            bool hasTeam = original.TryGetValue("accountUrl", out accounts) &&
                !String.IsNullOrWhiteSpace(accounts as string);
            if (hasPlatform || !hasTeam)
            {
                backup = config + ".before-public-" + Guid.NewGuid().ToString("N") + ".bak";
                if (!hasTeam) File.Move(config, backup);
                else
                {
                    original.Remove("platformUrl");
                    var temp = backup + ".tmp";
                    try
                    {
                        File.WriteAllText(temp, Json.Serialize(original), new UTF8Encoding(false));
                        expectedHash = Hash(temp);
                        File.Copy(config, backup, false);
                        ReplaceFile(temp, config);
                    }
                    finally { if (File.Exists(temp)) File.Delete(temp); }
                }
            }
        }
        try { installAndCheck(); }
        catch
        {
            if (backup != null)
            {
                if (!File.Exists(config)) File.Move(backup, config);
                else if (expectedHash != null && Hash(config) == expectedHash) ReplaceFile(backup, config);
                else throw new IOException("安装期间配置被其他程序修改。原始配置备份在 " + backup);
            }
            throw;
        }
        return backup;
    }

    static bool MatchesFiles(string directory, Dictionary<string, string> expected)
    {
        foreach (var file in expected)
        {
            var installed = Path.Combine(directory, file.Key);
            if (!File.Exists(installed) || Hash(installed) != file.Value) return false;
        }
        return true;
    }

    static bool IsPublic(string runtime, string extension)
    {
        return !File.Exists(Path.Combine(runtime, "lib", "platform-panel.mjs")) &&
            !File.Exists(Path.Combine(runtime, "lib", "external-photoshop-mcp.mjs")) &&
            MatchesFiles(Path.GetDirectoryName(runtime), ServiceFiles) && MatchesFiles(extension, ExtensionFiles) &&
            MatchesFiles(Path.Combine(Path.GetDirectoryName(extension), "com.pswb.imagepanel.ps27ime"), Ps27ExtensionFiles);
    }

    static bool CanReuseInstalled(string local, string roaming, string runtime, string extension)
    {
        var locator = Path.Combine(roaming, "PSWB-ImagePanel", "launch-paths.txt");
        if (!File.Exists(locator)) return false;
        var paths = File.ReadAllLines(locator);
        if (paths.Length != 2 || !String.Equals(paths[0], Environment.GetFolderPath(Environment.SpecialFolder.Windows), StringComparison.OrdinalIgnoreCase)
            || !String.Equals(paths[1], local, StringComparison.OrdinalIgnoreCase)) return false;
        var uninstall = Path.Combine(Path.GetDirectoryName(runtime), "Uninstall");
        if (!Directory.Exists(uninstall) || !Array.Exists(Directory.GetFiles(uninstall, "unins*.exe"),
            exe => File.Exists(Path.ChangeExtension(exe, ".dat")))) return false;
        var config = Path.Combine(local, "PSWB-ImagePanel", "distribution.json");
        if (File.Exists(config))
        {
            var data = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(config));
            object endpoint, accounts;
            if (data == null || (data.TryGetValue("platformUrl", out endpoint) && !String.IsNullOrWhiteSpace(endpoint as string)) ||
                !data.TryGetValue("accountUrl", out accounts) || String.IsNullOrWhiteSpace(accounts as string)) return false;
        }
        return IsPublic(runtime, extension);
    }

    static void Install(string local)
    {
        var runtime = Path.Combine(local, "Programs", "PSWB ImagePanel", "runtime");
        var roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var extension = Path.Combine(roaming,
            "Adobe", "CEP", "extensions", "com.pswb.imagepanel");
        try { if (CanReuseInstalled(local, roaming, runtime, extension)) return; }
        catch (IOException) { /* Recheck after releasing the installed service's file locks. */ }
        var temp = Path.Combine(Path.GetTempPath(), "pswb-public-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        var setup = Path.Combine(temp, "PSWB-ImagePanel-" + Release + "-Setup.exe");
        var log = Path.Combine(temp, "setup.log");
        try
        {
            using (var source = typeof(SwitchPublic).Assembly.GetManifestResourceStream("public-setup"))
            using (var destination = new FileStream(setup, FileMode.CreateNew, FileAccess.Write))
                source.CopyTo(destination);
            if (Hash(setup) != InstallerHash) throw new IOException("通用安装包校验失败。");
            var dataHome = Path.Combine(local, "PSWB-ImagePanel");
            while (true)
            {
                try { PublicSwitchRuntime.ReleaseIdle(runtime, dataHome); break; }
                catch (Exception error)
                {
                    if (MessageBox.Show(error.Message + Environment.NewLine + "请暂停向工作台提交新任务，再点击“重试”。",
                        "等待工作台释放运行时", MessageBoxButtons.RetryCancel, MessageBoxIcon.Information) != DialogResult.Retry)
                        throw new OperationCanceledException();
                }
            }
            ChangeChannel(Path.Combine(dataHome, "distribution.json"), delegate
            {
                // Only the explicitly identified, idle service was stopped. Setup must not
                // close an unrelated process if another application subsequently takes a lock.
                using (var process = Process.Start(new ProcessStartInfo(setup,
                    "/SILENT /NOCLOSEAPPLICATIONS /NORESTARTAPPLICATIONS /NORESTART /LOG=\"" + log + "\"") { UseShellExecute = true }))
                {
                    process.WaitForExit();
                    if (process.ExitCode != 0) throw new IOException("安装未完成（代码 " + process.ExitCode +
                        "）。如果安装文件刚被重新占用，请待工作台空闲后再打开升级程序。日志在 " + log);
                }
                if (!IsPublic(runtime, extension)) throw new IOException("通用版安装结果未通过校验。日志在 " + log);
            });
        }
        finally { if (File.Exists(setup)) File.Delete(setup); }
    }

    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int action);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder value, int length);

    static void ConsiderPhotoshop(string path, bool foreground, ref string chosen, ref int best)
    {
        if (!File.Exists(path)) return;
        var major = FileVersionInfo.GetVersionInfo(path).ProductMajorPart;
        if (major < 20 || major > 28) return;
        var score = foreground ? 200 : major == 27 ? 100 : major;
        if (score <= best) return;
        chosen = path;
        best = score;
    }

    public static string FindPhotoshop()
    {
        string chosen = null;
        int best = 0, session;
        uint foreground;
        GetWindowThreadProcessId(GetForegroundWindow(), out foreground);
        using (var own = Process.GetCurrentProcess()) session = own.SessionId;
        bool sawRunning = false;
        foreach (var process in Process.GetProcessesByName("Photoshop"))
            using (process)
            {
                try
                {
                    if (process.SessionId != session) continue;
                    sawRunning = true;
                    ConsiderPhotoshop(process.MainModule.FileName, process.Id == foreground, ref chosen, ref best);
                }
                catch (InvalidOperationException) {}
                catch (Win32Exception) {}
            }
        // Do not start a second installation during an existing editor's startup.
        if (sawRunning) return chosen;
        ConsiderPhotoshop(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            "Adobe", "Adobe Photoshop 2026", "Photoshop.exe"), false, ref chosen, ref best);
        using (var photoshop = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Adobe\Photoshop"))
        {
            if (photoshop != null)
                foreach (var name in photoshop.GetSubKeyNames())
                    using (var version = photoshop.OpenSubKey(name))
                    {
                        var folder = version == null ? null : version.GetValue("ApplicationPath") as string;
                        if (String.IsNullOrWhiteSpace(folder)) continue;
                        ConsiderPhotoshop(Path.Combine(folder, "Photoshop.exe"), false, ref chosen, ref best);
                    }
        }
        return chosen;
    }

    internal static IntPtr ReadyWindow(string photoshop, out bool running)
    {
        running = false;
        int session;
        using (var own = Process.GetCurrentProcess()) session = own.SessionId;
        foreach (var existing in Process.GetProcessesByName("Photoshop"))
            using (existing)
            {
                try
                {
                    if (existing.SessionId != session ||
                        !String.Equals(existing.MainModule.FileName, photoshop, StringComparison.OrdinalIgnoreCase))
                        continue;
                    running = true;
                    var window = existing.MainWindowHandle;
                    if (window == IntPtr.Zero || !IsWindowVisible(window) || !IsWindowEnabled(window)) continue;
                    var name = new StringBuilder(256);
                    GetClassName(window, name, name.Capacity);
                    if (String.Equals(name.ToString(), "Photoshop", StringComparison.OrdinalIgnoreCase)) return window;
                }
                catch (Win32Exception) {}
                catch (InvalidOperationException) {}
            }
        return IntPtr.Zero;
    }

    static bool OpenPhotoshop(string photoshop)
    {
        bool running;
        var window = ReadyWindow(photoshop, out running);
        if (!running)
            using (Process.Start(new ProcessStartInfo(photoshop) { UseShellExecute = true })) {}
        var elapsed = Stopwatch.StartNew();
        // A shell launch may forward to another instance or exit on an Adobe startup prompt.
        // Confirm a stable, enabled editor window belonging to the intended installation.
        do
        {
            Thread.Sleep(650);
            var current = ReadyWindow(photoshop, out running);
            if (current != IntPtr.Zero && current == window)
            {
                if (IsIconic(current)) ShowWindowAsync(current, 9);
                SetForegroundWindow(current);
                return true;
            }
            window = current;
        } while (elapsed.ElapsedMilliseconds < 35000);
        return false;
    }

    [STAThread]
    public static int Main(string[] args)
    {
        bool ownsMutex;
        using (var once = new Mutex(true, @"Local\PSWB-PublicUpgrade", out ownsMutex))
        {
            if (!ownsMutex)
            {
                MessageBox.Show("升级程序已经打开。请处理现有的安装或重试窗口。", "升级自定义 API 通用版",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 2;
            }
            bool skipOpen = Array.Exists(args, arg => String.Equals(arg, "/NoLaunch", StringComparison.OrdinalIgnoreCase));
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            try
            {
                Install(local);
            }
            catch (OperationCanceledException) { return 2; }
            catch (Exception error)
            {
                MessageBox.Show(error.Message, "自研图像工作台 · 切换通用版", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            string serviceNotice = null;
            try { PublicSwitchStart.StartVerified(local); }
            catch (Exception error) { serviceNotice = "通用版文件已安装，工作台服务尚未就绪。" + error.Message; }
            if (skipOpen)
            {
                if (serviceNotice == null) return 0;
                MessageBox.Show(serviceNotice, "通用版服务", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 4;
            }
            string product = "Photoshop";
            string detail = "";
            try
            {
                var path = FindPhotoshop();
                if (path != null)
                {
                    product = new DirectoryInfo(Path.GetDirectoryName(path)).Name;
                    if (OpenPhotoshop(path))
                    {
                        if (serviceNotice == null) return 0;
                        MessageBox.Show(serviceNotice, "通用版服务", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return 4;
                    }
                }
            }
            catch (Exception error) { detail = Environment.NewLine + error.Message; }
            MessageBox.Show("自定义 API 通用版 " + Release + " 已安装成功。尚未检测到 " + product +
                " 的编辑窗口。若屏幕上有 Adobe 启动提示，请先处理或关闭该提示，再从 Windows 开始菜单打开 " +
                product + "。无需再次安装。" + detail + (serviceNotice == null ? "" : Environment.NewLine + serviceNotice),
                "插件已安装 · 等待 Photoshop",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 3;
        }
    }
}
