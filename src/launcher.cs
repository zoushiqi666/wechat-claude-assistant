// 扶摇只能启动 exe，这里用它拉起同目录的 bot.js。
// 本进程被结束时，node 的标准输入断开，bot.js 会自己退出。
using System;
using System.Diagnostics;
using System.IO;

class Launcher
{
    static int Main()
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        var info = new ProcessStartInfo("node.exe", "\"" + Path.Combine(dir, "bot.js") + "\"");
        info.UseShellExecute = false;
        info.RedirectStandardInput = true;
        info.CreateNoWindow = true;
        using (var node = Process.Start(info))
        {
            node.WaitForExit();
            return node.ExitCode;
        }
    }
}
