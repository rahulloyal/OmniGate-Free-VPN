using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace OmniGateHelper
{
    class Program
    {
        private static readonly object LockObj = new object();
        private static readonly object LifecycleLock = new object();
        private static Process _child = null;
        private static int? _lastExitCode = null;
        private static readonly List<string> _logs = new List<string>();
        private static string _token = "";
        private static string _pidFile = "";
        private static string _binDir = "";
        private static int _parentPid = 0;
        private static bool _daemonMode = false;
        private static bool _shouldExit = false;

        static void PushLog(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            lock (LockObj)
            {
                _logs.Add(line.TrimEnd());
                if (_logs.Count > 500)
                {
                    _logs.RemoveRange(0, _logs.Count - 500);
                }
            }
        }

        static void KillPidTree(int pid)
        {
            if (pid <= 0) return;
            try
            {
                var p = Process.GetProcessById(pid);
                if (p.HasExited) return;

                try
                {
                    var psi = new ProcessStartInfo("taskkill", "/PID " + pid + " /T /F")
                    {
                        CreateNoWindow = true,
                        UseShellExecute = false
                    };
                    var tk = Process.Start(psi);
                    if (tk != null) tk.WaitForExit(3500);
                }
                catch { }

                try
                {
                    p.Refresh();
                    if (!p.HasExited)
                    {
                        p.Kill();
                        p.WaitForExit(2500);
                    }
                }
                catch { }
            }
            catch { }
        }

        static void SaveTrackedPid(int pid, string exePath)
        {
            if (string.IsNullOrEmpty(_pidFile)) return;
            try
            {
                File.WriteAllText(_pidFile, pid + "|" + (exePath ?? ""), new UTF8Encoding(false));
            }
            catch { }
        }

        static void ClearTrackedPid()
        {
            if (string.IsNullOrEmpty(_pidFile)) return;
            try
            {
                if (File.Exists(_pidFile)) File.Delete(_pidFile);
            }
            catch { }
        }

        static void CleanupOrphans(string expectedExePath)
        {
            // 1. Kill previously tracked PID even if helper restarted or child was orphaned
            if (!string.IsNullOrEmpty(_pidFile) && File.Exists(_pidFile))
            {
                try
                {
                    string raw = File.ReadAllText(_pidFile, Encoding.UTF8).Trim();
                    string[] parts = raw.Split('|');
                    int trackedPid = 0;
                    if (parts.Length >= 1 && int.TryParse(parts[0], out trackedPid) && trackedPid > 0)
                    {
                        KillPidTree(trackedPid);
                    }
                }
                catch { }
                ClearTrackedPid();
            }

            // 2. Sweep any orphaned sing-box.exe running from our managed bin directory or matching exePath
            try
            {
                string normExpected = string.IsNullOrEmpty(expectedExePath) ? "" : Path.GetFullPath(expectedExePath).ToLowerInvariant();
                string normBinDir = string.IsNullOrEmpty(_binDir) ? "" : Path.GetFullPath(_binDir).ToLowerInvariant();
                foreach (var p in Process.GetProcessesByName("sing-box"))
                {
                    try
                    {
                        string modPath = "";
                        try { modPath = Path.GetFullPath(p.MainModule.FileName).ToLowerInvariant(); } catch { }
                        bool isOurs = (!string.IsNullOrEmpty(normExpected) && modPath == normExpected)
                            || (!string.IsNullOrEmpty(normBinDir) && modPath.StartsWith(normBinDir))
                            || string.IsNullOrEmpty(modPath); // elevated child if query failed
                        if (isOurs)
                        {
                            KillPidTree(p.Id);
                        }
                    }
                    catch { }
                    finally
                    {
                        try { p.Dispose(); } catch { }
                    }
                }
            }
            catch { }
        }

        static void StopChild(string expectedExePath = null)
        {
            Process proc = null;
            lock (LockObj)
            {
                proc = _child;
                _child = null;
            }
            if (proc != null)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        KillPidTree(proc.Id);
                    }
                }
                catch { }
                try { proc.Dispose(); } catch { }
            }
            CleanupOrphans(expectedExePath);
        }

        static string JsonEscape(string s)
        {
            if (s == null) return "";
            var sb = new StringBuilder();
            foreach (char c in s)
            {
                switch (c)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 32) sb.AppendFormat("\\u{0:X4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        static string ReadBody(HttpListenerRequest req)
        {
            using (var sr = new StreamReader(req.InputStream, Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }

        static string UnescapeJsonString(string s)
        {
            var sb = new StringBuilder(s.Length);
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c != '\\' || i + 1 >= s.Length) { sb.Append(c); continue; }
                char n = s[++i];
                switch (n)
                {
                    case '"': sb.Append('"'); break;
                    case '\\': sb.Append('\\'); break;
                    case '/': sb.Append('/'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'u':
                        if (i + 4 < s.Length)
                        {
                            sb.Append((char)Convert.ToInt32(s.Substring(i + 1, 4), 16));
                            i += 4;
                        }
                        break;
                    default: sb.Append(n); break;
                }
            }
            return sb.ToString();
        }

        static string ExtractJsonString(string json, string key)
        {
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");
            if (!m.Success) return "";
            return UnescapeJsonString(m.Groups[1].Value);
        }

        static List<string> ExtractJsonStringArray(string json, string key)
        {
            var list = new List<string>();
            var m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*\\[(.*?)\\]", RegexOptions.Singleline);
            if (!m.Success) return list;
            foreach (Match item in Regex.Matches(m.Groups[1].Value, "\"((?:[^\"\\\\]|\\\\.)*)\""))
            {
                list.Add(UnescapeJsonString(item.Groups[1].Value));
            }
            return list;
        }

        static string QuoteArg(string arg)
        {
            if (string.IsNullOrEmpty(arg)) return "\"\"";
            if (arg.IndexOfAny(new[] { ' ', '\t', '"' }) == -1) return arg;
            return "\"" + arg.Replace("\"", "\\\"") + "\"";
        }

        static void WriteJson(HttpListenerResponse res, int status, string json)
        {
            byte[] buf = Encoding.UTF8.GetBytes(json);
            res.StatusCode = status;
            res.ContentType = "application/json";
            res.ContentLength64 = buf.Length;
            try
            {
                res.OutputStream.Write(buf, 0, buf.Length);
                res.OutputStream.Close();
            }
            catch { }
        }

        static void HandleRequest(HttpListenerContext ctx)
        {
            var req = ctx.Request;
            var res = ctx.Response;

            string auth = req.Headers["X-Auth-Token"] ?? "";
            if (auth != _token)
            {
                WriteJson(res, 403, "{\"ok\":false,\"error\":\"Forbidden\"}");
                return;
            }

            string path = req.Url.AbsolutePath;

            bool running = false;
            int? pid = null;
            int? exitCode = null;
            lock (LockObj)
            {
                if (_child != null)
                {
                    try
                    {
                        running = !_child.HasExited;
                        if (running) pid = _child.Id;
                        else _lastExitCode = _child.ExitCode;
                    }
                    catch { running = false; }
                }
                exitCode = _lastExitCode;
            }

            if (req.HttpMethod == "GET" && path == "/health")
            {
                WriteJson(res, 200, string.Format(
                    "{{\"ok\":true,\"version\":2,\"running\":{0},\"pid\":{1},\"exitCode\":{2}}}",
                    running ? "true" : "false",
                    pid.HasValue ? pid.Value.ToString() : "null",
                    exitCode.HasValue ? exitCode.Value.ToString() : "null"
                ));
                return;
            }

            if (req.HttpMethod == "GET" && path == "/logs")
            {
                int since = 0;
                int.TryParse(req.QueryString["since"] ?? "0", out since);
                var items = new List<string>();
                int nextIndex = 0;
                lock (LockObj)
                {
                    nextIndex = _logs.Count;
                    if (since < 0) since = 0;
                    if (since < _logs.Count)
                    {
                        items = _logs.GetRange(since, _logs.Count - since);
                    }
                }
                var sb = new StringBuilder();
                sb.Append("{\"nextIndex\":").Append(nextIndex);
                sb.Append(",\"running\":").Append(running ? "true" : "false");
                sb.Append(",\"exitCode\":").Append(exitCode.HasValue ? exitCode.Value.ToString() : "null");
                sb.Append(",\"items\":[");
                for (int i = 0; i < items.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append('"').Append(JsonEscape(items[i])).Append('"');
                }
                sb.Append("]}");
                WriteJson(res, 200, sb.ToString());
                return;
            }

            if (req.HttpMethod == "POST" && path == "/start")
            {
                lock (LifecycleLock)
                {
                    try
                    {
                        string body = ReadBody(req);
                        string exePath = ExtractJsonString(body, "exePath");
                        string cwd = ExtractJsonString(body, "cwd");
                        List<string> args = ExtractJsonStringArray(body, "args");

                        if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
                        {
                            WriteJson(res, 400, "{\"ok\":false,\"error\":\"Executable not found\"}");
                            return;
                        }

                        StopChild(exePath);
                        lock (LockObj)
                        {
                            _logs.Clear();
                            _lastExitCode = null;
                        }

                        var argLine = string.Join(" ", args.ConvertAll(QuoteArg));
                        var psi = new ProcessStartInfo(exePath, argLine)
                        {
                            WorkingDirectory = string.IsNullOrEmpty(cwd) ? Path.GetDirectoryName(exePath) : cwd,
                            CreateNoWindow = true,
                            UseShellExecute = false,
                            RedirectStandardOutput = true,
                            RedirectStandardError = true
                        };

                        var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                        proc.OutputDataReceived += (s, e) => { if (e.Data != null) PushLog(e.Data); };
                        proc.ErrorDataReceived += (s, e) => { if (e.Data != null) PushLog(e.Data); };
                        proc.Exited += (s, e) =>
                        {
                            lock (LockObj)
                            {
                                try { _lastExitCode = proc.ExitCode; } catch { }
                                if (_child == proc)
                                {
                                    _child = null;
                                    ClearTrackedPid();
                                }
                            }
                            PushLog("[engine exited]");
                        };

                        proc.Start();
                        proc.BeginOutputReadLine();
                        proc.BeginErrorReadLine();

                        lock (LockObj)
                        {
                            _child = proc;
                        }
                        SaveTrackedPid(proc.Id, exePath);

                        // Brief check to catch immediate startup crash (e.g. invalid config or locked port)
                        Thread.Sleep(200);
                        bool crashedEarly = false;
                        int earlyCode = 0;
                        try
                        {
                            if (proc.HasExited)
                            {
                                crashedEarly = true;
                                earlyCode = proc.ExitCode;
                            }
                        }
                        catch { }

                        if (crashedEarly)
                        {
                            string tail = "";
                            lock (LockObj)
                            {
                                if (_logs.Count > 0)
                                {
                                    int start = Math.Max(0, _logs.Count - 5);
                                    tail = string.Join(" | ", _logs.GetRange(start, _logs.Count - start));
                                }
                            }
                            WriteJson(res, 500, "{\"ok\":false,\"error\":\"" + JsonEscape("Engine exited immediately (code " + earlyCode + "): " + tail) + "\"}");
                            return;
                        }

                        WriteJson(res, 200, "{\"ok\":true,\"pid\":" + proc.Id + "}");
                    }
                    catch (Exception ex)
                    {
                        WriteJson(res, 500, "{\"ok\":false,\"error\":\"" + JsonEscape(ex.Message) + "\"}");
                    }
                }
                return;
            }

            if (req.HttpMethod == "POST" && path == "/stop")
            {
                lock (LifecycleLock)
                {
                    StopChild();
                    lock (LockObj)
                    {
                        _lastExitCode = null;
                    }
                }
                WriteJson(res, 200, "{\"ok\":true}");
                return;
            }

            if (req.HttpMethod == "POST" && path == "/shutdown")
            {
                lock (LifecycleLock)
                {
                    StopChild();
                }
                WriteJson(res, 200, "{\"ok\":true}");
                bool forceExit = req.QueryString["exit"] == "1";
                if (!_daemonMode || forceExit)
                {
                    _shouldExit = true;
                }
                return;
            }

            WriteJson(res, 404, "{\"ok\":false,\"error\":\"Not found\"}");
        }

        static void Main(string[] args)
        {
            // Args: <portFile> <tokenOrTokenFile> [parentPid] [--daemon]
            if (args.Length < 2) return;
            string portFile = args[0];
            string tokenArg = args[1];
            if (File.Exists(tokenArg))
            {
                _token = File.ReadAllText(tokenArg, Encoding.UTF8).Trim();
            }
            else
            {
                _token = tokenArg;
            }
            if (args.Length >= 3) int.TryParse(args[2], out _parentPid);
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--daemon") _daemonMode = true;
            }

            // Pick fixed daemon port 28491 or ephemeral fallback
            int port = 28491;
            var listener = new HttpListener();
            try
            {
                listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
                listener.Start();
            }
            catch
            {
                var tcp = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
                tcp.Start();
                port = ((IPEndPoint)tcp.LocalEndpoint).Port;
                tcp.Stop();
                listener = new HttpListener();
                listener.Prefixes.Add("http://127.0.0.1:" + port + "/");
                listener.Start();
            }

            string portDir = Path.GetDirectoryName(Path.GetFullPath(portFile));
            Directory.CreateDirectory(portDir);
            _pidFile = Path.Combine(portDir, "active-engine-pid.txt");
            try
            {
                _binDir = Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName);
            }
            catch { }
            // Clean up any leftover orphan engine from a previous crash on startup
            CleanupOrphans(null);

            File.WriteAllText(
                portFile,
                "{\"port\":" + port + ",\"pid\":" + Process.GetCurrentProcess().Id + "}",
                new UTF8Encoding(false)
            );

            if (_parentPid > 0 && !_daemonMode)
            {
                var watchdog = new Thread(() =>
                {
                    while (!_shouldExit)
                    {
                        Thread.Sleep(2500);
                        try
                        {
                            var p = Process.GetProcessById(_parentPid);
                            if (p.HasExited) break;
                        }
                        catch
                        {
                            break;
                        }
                    }
                    StopChild();
                    _shouldExit = true;
                    try { listener.Stop(); } catch { }
                });
                watchdog.IsBackground = true;
                watchdog.Start();
            }

            while (!_shouldExit)
            {
                try
                {
                    var ctx = listener.GetContext();
                    ThreadPool.QueueUserWorkItem(_ => HandleRequest(ctx));
                }
                catch
                {
                    if (_shouldExit) break;
                }
            }
        }
    }
}
