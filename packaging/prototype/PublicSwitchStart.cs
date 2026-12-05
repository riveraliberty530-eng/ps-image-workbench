using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

internal static class PublicSwitchStart
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    static Dictionary<string, object> ReadObject(string text)
    {
        return Json.Deserialize<Dictionary<string, object>>(text) ?? new Dictionary<string, object>();
    }

    static string StringValue(Dictionary<string, object> row, string name)
    {
        object value;
        return row.TryGetValue(name, out value) ? value as string : null;
    }

    static HttpWebRequest LocalRequest(int port, string route)
    {
        var request = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + route);
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = request.ReadWriteTimeout = 4000;
        return request;
    }

    static string CheckReceipt(string ticket, string receiptFile, string keyFile, out int port)
    {
        var receipt = ReadObject(File.ReadAllText(receiptFile));
        object ok;
        if (StringValue(receipt, "ticket") != ticket || !receipt.TryGetValue("ok", out ok) || !true.Equals(ok))
            throw new IOException("工作台启动未就绪。请重新从 Photoshop 打开面板。");
        object selectedPort;
        if (!receipt.TryGetValue("port", out selectedPort) || !(selectedPort is int) ||
            (int)selectedPort < 1024 || (int)selectedPort > 65535)
            throw new IOException("工作台启动回执中的本机服务端口无效。");
        port = (int)selectedPort;

        var signedProof = StringValue(receipt, "proof") ?? "";
        var proof = signedProof.Split('.');
        long issued;
        if (proof.Length != 4 || proof[0] != "v1" || proof[2] != ticket ||
            !Int64.TryParse(proof[1], out issued) || proof[1].Length != 13 ||
            Math.Abs((DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds - issued) > 60000)
            throw new IOException("工作台启动回执无效。");
        var key = File.ReadAllBytes(keyFile);
        try
        {
            if (key.Length != 32) throw new IOException("工作台安装身份无效。");
            using (var hmac = new HMACSHA256(key))
            {
                var hash = hmac.ComputeHash(Encoding.UTF8.GetBytes("pswb-cep-v1\n" + proof[1] + "\n" + ticket));
                if (BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant() != proof[3])
                    throw new IOException("工作台启动回执未通过本机身份校验。");
                // Recheck the listener before handing it a reusable launch proof.
                var nonce = Guid.NewGuid().ToString("N");
                var check = LocalRequest(port, "/health?nonce=" + nonce);
                using (var response = (HttpWebResponse)check.GetResponse())
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    var health = ReadObject(reader.ReadToEnd());
                    var expected = BitConverter.ToString(hmac.ComputeHash(Encoding.UTF8.GetBytes(nonce))).Replace("-", "").ToLowerInvariant();
                    if (response.StatusCode != HttpStatusCode.OK || StringValue(health, "product") != "pswb-imagepanel" ||
                        StringValue(health, "proof") != expected) throw new IOException("本机监听服务未通过当前用户的身份校验。");
                }
            }
        }
        finally { Array.Clear(key, 0, key.Length); }
        return signedProof;
    }

    internal static void StartVerified(string local)
    {
        StartVerified(local, 0);
    }

    internal static void StartVerified(string local, int preferredPort)
    {
        var app = Path.Combine(local, "Programs", "PSWB ImagePanel");
        var home = Path.Combine(local, "PSWB-ImagePanel");
        var ticket = Guid.NewGuid().ToString("N");
        var receipt = Path.Combine(home, "launch", ticket + ".json");
        var info = new ProcessStartInfo(Path.Combine(app, "runtime", "node.exe"), "\"" +
            Path.Combine(app, "start-service.mjs") + "\" " + ticket) {
            UseShellExecute = false, CreateNoWindow = true, WindowStyle = ProcessWindowStyle.Hidden,
            WorkingDirectory = app
        };
        info.EnvironmentVariables["LOCALAPPDATA"] = local;
        if (preferredPort != 0)
        {
            if (preferredPort < 1024 || preferredPort > 65535) throw new ArgumentOutOfRangeException("preferredPort");
            info.EnvironmentVariables["PSWB_LAUNCH_PORT"] = preferredPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        }
        try
        {
            using (var helper = Process.Start(info))
            {
                if (!helper.WaitForExit(25000))
                {
                    try { helper.Kill(); helper.WaitForExit(2000); } catch (InvalidOperationException) {}
                    throw new IOException("等待工作台启动回执超时。");
                }
                if (helper.ExitCode != 0 || !File.Exists(receipt))
                    throw new IOException("工作台启动程序未生成回执。请从 Photoshop 重新打开工作台。");
            }
            // The installed launcher issues this proof only after verifying its own port,
            // version, installation-directory fingerprint and a fresh nonce from /health.
            int port;
            var launchProof = CheckReceipt(ticket, receipt, Path.Combine(home, "data", "panel-instance.key"), out port);
            var request = LocalRequest(port, "/api/state");
            request.Headers["X-PSWB-CEP-Proof"] = launchProof;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var stream = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                object account;
                var state = ReadObject(stream.ReadToEnd());
                var channel = state.TryGetValue("account", out account) && account is Dictionary<string, object> ?
                    StringValue((Dictionary<string, object>)account, "serviceChannel") : null;
                if (response.StatusCode != HttpStatusCode.OK || channel != "public")
                    throw new IOException("正在运行的工作台没有返回通用版账号通道。");
            }
        }
        finally
        {
            if (File.Exists(receipt)) File.Delete(receipt);
            if (File.Exists(receipt + ".tmp")) File.Delete(receipt + ".tmp");
        }
    }
}
