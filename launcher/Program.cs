using System;
using System.Collections;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Shell;
using System.Windows.Threading;
using Controls = System.Windows.Controls;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;
using Microsoft.Win32;
using Forms = System.Windows.Forms;

namespace ImageViewerApp
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_FRAMECHANGED = 0x0020;
        private const uint SWP_SHOWWINDOW = 0x0040;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO lpgui);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("shell32.dll")]
        private static extern void SHChangeNotify(uint wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr hObject);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        private const int DWMWA_TRANSITIONS_FORCEDISABLED = 3;
        private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        private const int DWMWA_BORDER_COLOR = 34;
        private const int DWMWCP_DONOTROUND = 1;
        private const int DWMWCP_ROUND = 2;

        private const uint SWP_NOACTIVATE = 0x0010;

        [StructLayout(LayoutKind.Sequential)]
        private struct GUITHREADINFO
        {
            public int cbSize;
            public uint flags;
            public IntPtr hwndActive;
            public IntPtr hwndFocus;
            public IntPtr hwndCapture;
            public IntPtr hwndMenuOwner;
            public IntPtr hwndMoveSize;
            public IntPtr hwndCaret;
            public RECT rcCaret;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left, Top, Right, Bottom;
        }

        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int VK_SPACE = 0x20;
        private const int VK_SHIFT = 0x10;
        private const int VK_CONTROL = 0x11;
        private const int VK_MENU = 0x12;

        private const int WM_NCLBUTTONDOWN = 0x00A1;
        private const int HTCAPTION = 2;

        private static LowLevelKeyboardProc _kbHookProc;
        private static IntPtr _kbHookId = IntPtr.Zero;

        private static readonly HashSet<string> SupportedImageExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico", ".svg", ".avif",
            ".tga", ".dds", ".tif", ".tiff", ".hdr", ".psd"
        };

        private const string RegSettingsPath = @"Software\ImageViewer";
        private const string RegRunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RegRunName = "ImageViewer";
        private const string ThumbProviderClsid = "{6C9D8B4E-42A1-4F7E-9B2E-1A0C7E934101}";
        private const string ThumbProviderIid = "{e357fccd-a995-4576-b01f-234630154e96}";
        private static readonly string[] ThumbExts = new[] { ".tga", ".dds", ".psd", ".hdr" };

        private sealed class ServerStartResult
        {
            public Process Process;
            public string Url;
            public string Error;
        }

        [STAThread]
        private static void Main(string[] args)
        {
            try
            {
                string appDir = AppDomain.CurrentDomain.BaseDirectory;
                string serverScript = Path.Combine(appDir, "server.mjs");
                if (!File.Exists(serverScript))
                {
                    MessageBox.Show("找不到 server.mjs:\n" + serverScript, "Image I", MessageBoxButton.OK, MessageBoxImage.Error);
                    return;
                }

                bool startHidden = false;
                string targetPath = "";
                foreach (string arg in args)
                {
                    if (string.Equals(arg, "--background", StringComparison.OrdinalIgnoreCase))
                    {
                        startHidden = true;
                    }
                    else if (string.IsNullOrEmpty(targetPath) && !arg.StartsWith("--"))
                    {
                        targetPath = arg;
                    }
                }

                string lockFile = Path.Combine(Path.GetTempPath(), "image_viewer.lock");

                // Reuse existing instance (whether opening a file or waking resident window)
                if (File.Exists(lockFile))
                {
                    try
                    {
                        string lockText = File.ReadAllText(lockFile, Encoding.UTF8);
                        Match mPort = Regex.Match(lockText, "\"port\"\\s*:\\s*(\\d+)");
                        Match mSrvPid = Regex.Match(lockText, "\"pid\"\\s*:\\s*(\\d+)");
                        Match mUiPid = Regex.Match(lockText, "\"uiPid\"\\s*:\\s*(\\d+)");
                        int srvPid = mSrvPid.Success ? int.Parse(mSrvPid.Groups[1].Value) : 0;
                        int uiPid = mUiPid.Success ? int.Parse(mUiPid.Groups[1].Value) : 0;
                        bool uiAlive = IsUiProcessAlive(uiPid);

                        if (mPort.Success && uiAlive)
                        {
                            int existingPort = int.Parse(mPort.Groups[1].Value);
                            string baseUrl = "http://127.0.0.1:" + existingPort;
                            if (IsServerAlive(baseUrl))
                            {
                                if (!string.IsNullOrEmpty(targetPath))
                                {
                                    PostJson(baseUrl + "/api/open", "{\"path\":\"" + EscapeJson(targetPath) + "\",\"focus\":true}");
                                }
                                else if (!startHidden)
                                {
                                    PostJson(baseUrl + "/api/open", "{\"path\":\"\",\"focus\":true}");
                                }
                                return;
                            }
                        }

                        // Orphaned server without live UI process: kill it and clear stale lockfile
                        if (srvPid > 0 && !uiAlive)
                        {
                            try
                            {
                                using (Process sp = Process.GetProcessById(srvPid))
                                {
                                    if (!sp.HasExited) sp.Kill();
                                }
                            }
                            catch { }
                        }
                        try { File.Delete(lockFile); } catch { }
                    }
                    catch
                    {
                        // Stale lockfile, start fresh
                    }
                }

                string nodePath = FindExecutable("node.exe", new[] {
                    Path.Combine(appDir, "runtime", "node.exe"),
                    Path.Combine(appDir, "node.exe"),
                    @"C:\Program Files\nodejs\node.exe",
                    @"C:\Program Files (x86)\nodejs\node.exe"
                });

                if (string.IsNullOrEmpty(nodePath))
                {
                    MessageBox.Show("未检测到 Node.js，请先安装 Node.js。", "Image I", MessageBoxButton.OK, MessageBoxImage.Error);
                    return;
                }

                Task.Run(() => EnsureThumbnailProviderRegistered(appDir));

                Task<ServerStartResult> serverTask = Task.Run(() =>
                    StartNodeServer(nodePath, appDir, serverScript, lockFile, targetPath));

                RunWpfWindow(appDir, serverTask, targetPath, lockFile, startHidden);
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动出错:\n" + ex.Message, "Image I", MessageBoxButton.OK, MessageBoxImage.Error);
            }
        }

        private static BitmapSource CaptureScreenRect(int x, int y, int width, int height)
        {
            if (width <= 0 || height <= 0) return null;
            try
            {
                using (Bitmap bmp = new Bitmap(width, height, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(bmp))
                    {
                        g.CopyFromScreen(x, y, 0, 0, new System.Drawing.Size(width, height), CopyPixelOperation.SourceCopy);
                    }
                    IntPtr hbmp = bmp.GetHbitmap();
                    try
                    {
                        BitmapSource src = Imaging.CreateBitmapSourceFromHBitmap(
                            hbmp, IntPtr.Zero, Int32Rect.Empty, BitmapSizeOptions.FromEmptyOptions());
                        src.Freeze();
                        return src;
                    }
                    finally
                    {
                        DeleteObject(hbmp);
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private static bool IsUiProcessAlive(int uiPid)
        {
            if (uiPid <= 0) return false;
            try
            {
                using (Process p = Process.GetProcessById(uiPid))
                {
                    if (p.HasExited) return false;
                    return p.ProcessName.IndexOf("Image", StringComparison.OrdinalIgnoreCase) >= 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void EnsureThumbnailProviderRegistered(string appDir)
        {
            try
            {
                string dllPath = Path.Combine(appDir, "ImageIThumbnailer.dll");
                if (!File.Exists(dllPath)) return;

                string codeBase = new Uri(dllPath).AbsoluteUri;
                bool changed = false;

                string clsidPath = @"Software\Classes\CLSID\" + ThumbProviderClsid;
                string inprocPath = clsidPath + @"\InprocServer32";

                using (RegistryKey rk = Registry.CurrentUser.CreateSubKey(clsidPath))
                {
                    if (rk != null && !string.Equals(Convert.ToString(rk.GetValue("")), "ImageI.TgaThumbnailProvider", StringComparison.Ordinal))
                    {
                        rk.SetValue("", "ImageI.TgaThumbnailProvider", RegistryValueKind.String);
                        changed = true;
                    }
                }
                using (RegistryKey rk = Registry.CurrentUser.CreateSubKey(inprocPath))
                {
                    if (rk != null)
                    {
                        if (!string.Equals(Convert.ToString(rk.GetValue("CodeBase")), codeBase, StringComparison.OrdinalIgnoreCase))
                        {
                            changed = true;
                        }
                        rk.SetValue("", "mscoree.dll", RegistryValueKind.String);
                        rk.SetValue("ThreadingModel", "Both", RegistryValueKind.String);
                        rk.SetValue("Assembly", "ImageIThumbnailer, Version=1.0.0.0, Culture=neutral, PublicKeyToken=null", RegistryValueKind.String);
                        rk.SetValue("Class", "ImageIThumbnailer.TgaThumbnailProvider", RegistryValueKind.String);
                        rk.SetValue("RuntimeVersion", "v4.0.30319", RegistryValueKind.String);
                        rk.SetValue("CodeBase", codeBase, RegistryValueKind.String);
                    }
                }

                foreach (string ext in ThumbExts)
                {
                    string exPath = @"Software\Classes\" + ext + @"\ShellEx\" + ThumbProviderIid;
                    using (RegistryKey rk = Registry.CurrentUser.CreateSubKey(exPath))
                    {
                        if (rk != null && !string.Equals(Convert.ToString(rk.GetValue("")), ThumbProviderClsid, StringComparison.OrdinalIgnoreCase))
                        {
                            rk.SetValue("", ThumbProviderClsid, RegistryValueKind.String);
                            changed = true;
                        }
                    }
                }

                string assocExPath = @"Software\Classes\ImageViewer.AssocFile\ShellEx\" + ThumbProviderIid;
                using (RegistryKey rk = Registry.CurrentUser.CreateSubKey(assocExPath))
                {
                    if (rk != null && !string.Equals(Convert.ToString(rk.GetValue("")), ThumbProviderClsid, StringComparison.OrdinalIgnoreCase))
                    {
                        rk.SetValue("", ThumbProviderClsid, RegistryValueKind.String);
                        changed = true;
                    }
                }

                if (changed)
                {
                    SHChangeNotify(0x08000000, 0x0000, IntPtr.Zero, IntPtr.Zero);
                }
            }
            catch { }
        }

        private static bool GetAutoStartEnabled()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RegRunPath, false))
                {
                    return k != null && k.GetValue(RegRunName) != null;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void SetAutoStartEnabled(bool enable)
        {
            string exePath = Assembly.GetExecutingAssembly().Location;
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RegRunPath))
            {
                if (k == null) return;
                if (enable)
                    k.SetValue(RegRunName, "\"" + exePath + "\" --background", RegistryValueKind.String);
                else
                    k.DeleteValue(RegRunName, false);
            }
            using (RegistryKey s = Registry.CurrentUser.CreateSubKey(RegSettingsPath))
            {
                if (s != null) s.SetValue("AutoStart", enable ? 1 : 0, RegistryValueKind.DWord);
            }
        }

        private static bool GetResidentEnabled()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RegSettingsPath, false))
                {
                    if (k == null) return false;
                    object val = k.GetValue("Resident");
                    return val != null && Convert.ToInt32(val) != 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void SetResidentEnabled(bool enable)
        {
            using (RegistryKey s = Registry.CurrentUser.CreateSubKey(RegSettingsPath))
            {
                if (s != null) s.SetValue("Resident", enable ? 1 : 0, RegistryValueKind.DWord);
            }
        }

        private static ServerStartResult StartNodeServer(
            string nodePath, string appDir, string serverScript, string lockFile, string targetPath)
        {
            StringBuilder argBuilder = new StringBuilder();
            argBuilder.Append("\"").Append(serverScript).Append("\"");
            argBuilder.Append(" --lockfile=\"").Append(lockFile).Append("\"");
            argBuilder.Append(" --parent-pid=").Append(Process.GetCurrentProcess().Id);
            if (!string.IsNullOrEmpty(targetPath))
            {
                argBuilder.Append(" --target=\"").Append(targetPath).Append("\"");
            }

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = nodePath,
                Arguments = argBuilder.ToString(),
                WorkingDirectory = appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };

            Process nodeProc = Process.Start(psi);
            if (nodeProc == null)
            {
                return new ServerStartResult { Error = "无法启动后台服务进程。" };
            }

            string url = null;
            DateTime deadline = DateTime.UtcNow.AddSeconds(8);
            while (DateTime.UtcNow < deadline && !nodeProc.HasExited)
            {
                string line = nodeProc.StandardOutput.ReadLine();
                if (line == null) break;
                if (line.StartsWith("LISTENING "))
                {
                    url = line.Substring("LISTENING ".Length).Trim();
                    break;
                }
            }

            if (string.IsNullOrEmpty(url))
            {
                string err = nodeProc.StandardError.ReadToEnd();
                try { if (!nodeProc.HasExited) nodeProc.Kill(); } catch { }
                return new ServerStartResult { Error = "启动服务失败:\n" + err };
            }

            return new ServerStartResult { Process = nodeProc, Url = url };
        }

        private static void RunWpfWindow(
            string appDir, Task<ServerStartResult> serverTask, string targetPath, string lockFile, bool startHidden)
        {
            Application app = new Application();
            app.ShutdownMode = ShutdownMode.OnExplicitShutdown;

            bool autoStart = GetAutoStartEnabled();
            bool resident = GetResidentEnabled() || startHidden;
            if (startHidden && !GetResidentEnabled()) SetResidentEnabled(true);
            bool forceExit = false;

            double initW = 1360;
            double initH = 860;
            try
            {
                using (RegistryKey rk = Registry.CurrentUser.OpenSubKey(RegSettingsPath, false))
                {
                    if (rk != null)
                    {
                        object wv = rk.GetValue("WinWidth");
                        object hv = rk.GetValue("WinHeight");
                        if (wv != null && hv != null)
                        {
                            initW = Math.Max(360, Convert.ToDouble(wv));
                            initH = Math.Max(260, Convert.ToDouble(hv));
                        }
                    }
                }
            }
            catch { }

            Window window = new Window
            {
                Title = "Image I",
                Width = initW,
                Height = initH,
                MinWidth = 360,
                MinHeight = 260,
                ResizeMode = ResizeMode.CanResize,
                WindowStartupLocation = startHidden ? WindowStartupLocation.Manual : WindowStartupLocation.CenterScreen,
                WindowStyle = WindowStyle.SingleBorderWindow,
                Background = new SolidColorBrush(System.Windows.Media.Color.FromRgb(12, 14, 19)),
                BorderBrush = new SolidColorBrush(System.Windows.Media.Color.FromRgb(12, 14, 19))
            };

            if (startHidden)
            {
                window.ShowInTaskbar = false;
                window.ShowActivated = false;
                window.Opacity = 0;
                window.Left = -32000;
                window.Top = -32000;
            }

            string iconPngPath = Path.Combine(appDir, "public", "icon.png");
            if (File.Exists(iconPngPath))
            {
                try
                {
                    using (MemoryStream iconMs = new MemoryStream(File.ReadAllBytes(iconPngPath)))
                    {
                        window.Icon = BitmapFrame.Create(iconMs, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
                    }
                }
                catch { }
            }

            WindowChrome chrome = new WindowChrome
            {
                CaptionHeight = 0,
                ResizeBorderThickness = new Thickness(8),
                GlassFrameThickness = new Thickness(0),
                CornerRadius = new CornerRadius(0),
                UseAeroCaptionButtons = false
            };
            WindowChrome.SetWindowChrome(window, chrome);

            Action<IntPtr, bool> applyDwmDarkChrome = (hwnd, square) =>
            {
                if (hwnd == IntPtr.Zero) return;
                try
                {
                    int dark = 1;
                    DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, 4);
                    int noAnim = 1;
                    DwmSetWindowAttribute(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED, ref noAnim, 4);
                    int borderCol = 0x00130E0C;
                    DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, ref borderCol, 4);
                    int corner = square ? DWMWCP_DONOTROUND : DWMWCP_ROUND;
                    DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, 4);
                }
                catch { }
            };

            window.SourceInitialized += (s, e) =>
            {
                IntPtr h = new WindowInteropHelper(window).Handle;
                applyDwmDarkChrome(h, window.WindowState == WindowState.Maximized);
            };

            WebView2 webView = new WebView2
            {
                DefaultBackgroundColor = System.Drawing.Color.FromArgb(255, 12, 14, 19),
                Margin = new Thickness(6)
            };
            window.Content = webView;

            bool isFullscreen = false;
            Window activeMorphWin = null;
            DispatcherTimer activeMorphTimer = null;
            Rect preFullscreenBounds = new Rect(
                (SystemParameters.WorkArea.Width - initW) / 2 + SystemParameters.WorkArea.Left,
                (SystemParameters.WorkArea.Height - initH) / 2 + SystemParameters.WorkArea.Top,
                initW, initH);

            Action cleanupMorph = () =>
            {
                if (activeMorphTimer != null)
                {
                    activeMorphTimer.Stop();
                    activeMorphTimer = null;
                }
                if (activeMorphWin != null)
                {
                    try { activeMorphWin.Close(); } catch { }
                    activeMorphWin = null;
                }
            };

            Action<bool> setFullscreen = (enter) =>
            {
                if (enter == isFullscreen) return;
                IntPtr hwnd = new WindowInteropHelper(window).Handle;
                bool wasAnimating = activeMorphWin != null;
                cleanupMorph();

                RECT rStart;
                if (!GetWindowRect(hwnd, out rStart))
                {
                    rStart = new RECT
                    {
                        Left = (int)Math.Round(window.Left),
                        Top = (int)Math.Round(window.Top),
                        Right = (int)Math.Round(window.Left + window.Width),
                        Bottom = (int)Math.Round(window.Top + window.Height)
                    };
                }
                int startPxL = rStart.Left;
                int startPxT = rStart.Top;
                int startPxW = Math.Max(100, rStart.Right - rStart.Left);
                int startPxH = Math.Max(100, rStart.Bottom - rStart.Top);

                Forms.Screen scr = Forms.Screen.FromHandle(hwnd);
                PresentationSource src = PresentationSource.FromVisual(window);
                double sx = 1.0, sy = 1.0, dx = 1.0, dy = 1.0;
                if (src != null && src.CompositionTarget != null)
                {
                    sx = src.CompositionTarget.TransformFromDevice.M11;
                    sy = src.CompositionTarget.TransformFromDevice.M22;
                    dx = src.CompositionTarget.TransformToDevice.M11;
                    dy = src.CompositionTarget.TransformToDevice.M22;
                }

                if (enter && !wasAnimating)
                {
                    Rect saved = window.WindowState == WindowState.Normal
                        ? new Rect(window.Left, window.Top, window.Width, window.Height)
                        : window.RestoreBounds;
                    if (saved.Width >= 360 && saved.Height >= 260 &&
                        !double.IsNaN(saved.Left) && !double.IsInfinity(saved.Left))
                    {
                        preFullscreenBounds = saved;
                    }
                }

                // Capture live window before switching bounds (skip if mid-animation or hidden)
                BitmapSource snap = window.IsVisible && window.Opacity > 0.5
                    ? CaptureScreenRect(startPxL, startPxT, startPxW, startPxH)
                    : null;

                isFullscreen = enter;

                double endDipL, endDipT, endDipW, endDipH;
                if (enter)
                {
                    endDipL = scr.Bounds.Left * sx;
                    endDipT = scr.Bounds.Top * sy;
                    endDipW = scr.Bounds.Width * sx;
                    endDipH = scr.Bounds.Height * sy;
                }
                else
                {
                    endDipL = preFullscreenBounds.Left;
                    endDipT = preFullscreenBounds.Top;
                    endDipW = Math.Max(360, preFullscreenBounds.Width);
                    endDipH = Math.Max(260, preFullscreenBounds.Height);
                }

                double scrDipL = scr.Bounds.Left * sx;
                double scrDipT = scr.Bounds.Top * sy;
                double scrDipW = scr.Bounds.Width * sx;
                double scrDipH = scr.Bounds.Height * sy;

                double sL = startPxL * sx - scrDipL;
                double sT = startPxT * sy - scrDipT;
                double sW = startPxW * sx;
                double sH = startPxH * sy;
                double eL = endDipL - scrDipL;
                double eT = endDipT - scrDipT;
                double eW = endDipW;
                double eH = endDipH;

                Window morphWin = null;
                Controls.Border morphPlate = null;
                Controls.Image morphImg = null;
                ScaleTransform morphScale = null;
                TranslateTransform morphTrans = null;
                bool useUniformScale = false;

                if (snap != null)
                {
                    morphPlate = new Controls.Border
                    {
                        Width = sW,
                        Height = sH,
                        Background = new SolidColorBrush(System.Windows.Media.Color.FromRgb(12, 14, 19)),
                        ClipToBounds = true
                    };
                    morphScale = new ScaleTransform(1.0, 1.0);
                    morphTrans = new TranslateTransform(0.0, 0.0);
                    TransformGroup tg = new TransformGroup();
                    tg.Children.Add(morphScale);
                    tg.Children.Add(morphTrans);

                    morphImg = new Controls.Image
                    {
                        Source = snap,
                        Width = sW,
                        Height = sH,
                        Stretch = Stretch.Uniform,
                        RenderTransform = tg,
                        RenderTransformOrigin = new System.Windows.Point(0, 0)
                    };
                    RenderOptions.SetBitmapScalingMode(morphImg, BitmapScalingMode.HighQuality);
                    useUniformScale = Math.Abs((sW / Math.Max(1.0, sH)) - (eW / Math.Max(1.0, eH))) > 0.01;

                    Controls.Canvas canvas = new Controls.Canvas
                    {
                        Width = scrDipW,
                        Height = scrDipH,
                        Background = System.Windows.Media.Brushes.Transparent,
                        ClipToBounds = true
                    };
                    Controls.Canvas.SetLeft(morphPlate, sL);
                    Controls.Canvas.SetTop(morphPlate, sT);
                    Controls.Canvas.SetLeft(morphImg, sL);
                    Controls.Canvas.SetTop(morphImg, sT);
                    canvas.Children.Add(morphPlate);
                    canvas.Children.Add(morphImg);

                    morphWin = new Window
                    {
                        Left = scrDipL,
                        Top = scrDipT,
                        Width = scrDipW,
                        Height = scrDipH,
                        WindowStyle = WindowStyle.None,
                        AllowsTransparency = true,
                        Background = System.Windows.Media.Brushes.Transparent,
                        ShowInTaskbar = false,
                        ShowActivated = false,
                        IsHitTestVisible = false,
                        Topmost = true,
                        Content = canvas
                    };
                    activeMorphWin = morphWin;
                    morphWin.Show();
                }

                Action applyWindowBounds = () =>
                {
                    if (enter)
                    {
                        WindowChrome.SetWindowChrome(window, null);
                        window.WindowStyle = WindowStyle.None;
                        window.ResizeMode = ResizeMode.NoResize;
                        window.BorderThickness = new Thickness(0);
                        webView.Margin = new Thickness(0);
                        window.WindowState = WindowState.Normal;
                        window.Left = endDipL;
                        window.Top = endDipT;
                        window.Width = endDipW;
                        window.Height = endDipH;
                        applyDwmDarkChrome(hwnd, true);
                        SetWindowPos(hwnd, IntPtr.Zero, scr.Bounds.Left, scr.Bounds.Top, scr.Bounds.Width, scr.Bounds.Height,
                            SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_NOACTIVATE);
                    }
                    else
                    {
                        window.WindowStyle = WindowStyle.SingleBorderWindow;
                        window.ResizeMode = ResizeMode.CanResize;
                        chrome.ResizeBorderThickness = new Thickness(8);
                        WindowChrome.SetWindowChrome(window, chrome);
                        window.WindowState = WindowState.Normal;
                        window.Left = endDipL;
                        window.Top = endDipT;
                        window.Width = endDipW;
                        window.Height = endDipH;
                        webView.Margin = new Thickness(6);
                        window.BorderThickness = new Thickness(0);
                        applyDwmDarkChrome(hwnd, false);
                        SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_NOACTIVATE);
                    }

                    if (webView.CoreWebView2 != null)
                    {
                        webView.CoreWebView2.PostWebMessageAsJson("{\"type\":\"fullscreen\",\"value\":" + (enter ? "true" : "false") + "}");
                    }
                };

                if (morphWin != null)
                {
                    const double totalMs = 90.0;
                    const double holdOpaqueMs = 18.0;
                    bool appliedUnderlay = false;
                    Stopwatch sw = Stopwatch.StartNew();
                    DispatcherTimer timer = new DispatcherTimer(DispatcherPriority.Render);
                    timer.Interval = TimeSpan.FromMilliseconds(8);
                    activeMorphTimer = timer;
                    timer.Tick += (sender, args) =>
                    {
                        if (activeMorphTimer != timer || activeMorphWin != morphWin)
                        {
                            timer.Stop();
                            return;
                        }
                        if (!appliedUnderlay)
                        {
                            appliedUnderlay = true;
                            applyWindowBounds();
                        }
                        double elapsed = sw.Elapsed.TotalMilliseconds;
                        double t = Math.Min(1.0, elapsed / totalMs);
                        double ease = 1.0 - Math.Pow(1.0 - t, 3.0);

                        double curL = sL + (eL - sL) * ease;
                        double curT = sT + (eT - sT) * ease;
                        double curW = sW + (eW - sW) * ease;
                        double curH = sH + (eH - sH) * ease;

                        Controls.Canvas.SetLeft(morphPlate, curL);
                        Controls.Canvas.SetTop(morphPlate, curT);
                        morphPlate.Width = Math.Max(1.0, curW);
                        morphPlate.Height = Math.Max(1.0, curH);

                        if (useUniformScale)
                        {
                            double uniScale = Math.Min(curW / Math.Max(1.0, sW), curH / Math.Max(1.0, sH));
                            double scaledW = sW * uniScale;
                            double scaledH = sH * uniScale;
                            morphScale.ScaleX = uniScale;
                            morphScale.ScaleY = uniScale;
                            morphTrans.X = (curL + (curW - scaledW) * 0.5) - sL;
                            morphTrans.Y = (curT + (curH - scaledH) * 0.5) - sT;
                        }
                        else
                        {
                            morphScale.ScaleX = curW / Math.Max(1.0, sW);
                            morphScale.ScaleY = curH / Math.Max(1.0, sH);
                            morphTrans.X = curL - sL;
                            morphTrans.Y = curT - sT;
                        }

                        if (elapsed > holdOpaqueMs)
                        {
                            double fadeT = Math.Min(1.0, (elapsed - holdOpaqueMs) / (totalMs - holdOpaqueMs));
                            double op = 1.0 - fadeT * fadeT;
                            morphImg.Opacity = op;
                            morphPlate.Opacity = op;
                        }

                        if (t >= 1.0)
                        {
                            cleanupMorph();
                            if (enter)
                            {
                                window.Topmost = true;
                                window.Topmost = false;
                            }
                            webView.Focus();
                        }
                    };
                    timer.Start();
                }
                else
                {
                    applyWindowBounds();
                    webView.Focus();
                }
            };

            Process activeNodeProc = null;
            string activeServerUrl = null;

            Action pushSettingsToWeb = () =>
            {
                if (webView.CoreWebView2 != null)
                {
                    string json = "{\"type\":\"hostSettings\",\"autoStart\":" + (autoStart ? "true" : "false")
                        + ",\"resident\":" + (resident ? "true" : "false") + "}";
                    webView.CoreWebView2.PostWebMessageAsJson(json);
                }
            };

            Action showAndFocusWindow = () =>
            {
                if (!window.IsVisible) window.Show();
                window.Opacity = 1;
                window.ShowInTaskbar = true;
                if (window.WindowState == WindowState.Minimized)
                    window.WindowState = WindowState.Normal;
                window.Activate();
                window.Topmost = true;
                window.Topmost = false;
                webView.Focus();
            };

            window.StateChanged += (s, e) =>
            {
                if (!isFullscreen)
                {
                    window.BorderThickness = window.WindowState == WindowState.Maximized
                        ? new Thickness(7)
                        : new Thickness(0);
                    webView.Margin = window.WindowState == WindowState.Maximized
                        ? new Thickness(0)
                        : new Thickness(6);
                    applyDwmDarkChrome(new WindowInteropHelper(window).Handle, window.WindowState == WindowState.Maximized);
                }
                if (webView.CoreWebView2 != null)
                {
                    string isMax = window.WindowState == WindowState.Maximized ? "true" : "false";
                    webView.CoreWebView2.PostWebMessageAsJson("{\"type\":\"maximized\",\"value\":" + isMax + "}");
                }
            };

            window.Activated += (s, e) =>
            {
                if (!startHidden && window.IsVisible)
                {
                    webView.Focus();
                }
                if (webView.CoreWebView2 != null)
                    webView.CoreWebView2.PostWebMessageAsJson("{\"type\":\"focused\",\"value\":true}");
            };

            window.Deactivated += (s, e) =>
            {
                if (webView.CoreWebView2 != null)
                    webView.CoreWebView2.PostWebMessageAsJson("{\"type\":\"focused\",\"value\":false}");
            };

            window.Closing += (s, e) =>
            {
                if (!forceExit && resident)
                {
                    e.Cancel = true;
                    window.Hide();
                    window.ShowInTaskbar = false;
                }
            };

            window.Loaded += async (s, e) =>
            {
                try
                {
                    string userData = Path.Combine(Path.GetTempPath(), "ImageViewerWebView2");
                    CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, userData);
                    await webView.EnsureCoreWebView2Async(env);

                    webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                    webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                    webView.CoreWebView2.Settings.AreBrowserAcceleratorKeysEnabled = true;

                    bool initialNavDone = false;
                    webView.CoreWebView2.NavigationCompleted += (ns, nargs) =>
                    {
                        pushSettingsToWeb();
                        if (!initialNavDone)
                        {
                            initialNavDone = true;
                            if (startHidden)
                            {
                                startHidden = false;
                                window.Hide();
                                window.Opacity = 1;
                                window.Left = (SystemParameters.WorkArea.Width - window.Width) / 2 + SystemParameters.WorkArea.Left;
                                window.Top = (SystemParameters.WorkArea.Height - window.Height) / 2 + SystemParameters.WorkArea.Top;
                                window.ShowInTaskbar = true;
                                window.ShowActivated = true;
                            }
                            else
                            {
                                webView.Focus();
                            }
                        }
                    };

                    webView.CoreWebView2.WebMessageReceived += (ws, args) =>
                    {
                        string msg = args.TryGetWebMessageAsString();
                        if (string.IsNullOrEmpty(msg)) return;
                        IntPtr hwnd = new WindowInteropHelper(window).Handle;
                        if (msg == "drag")
                        {
                            ReleaseCapture();
                            SendMessage(hwnd, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
                        }
                        else if (msg == "minimize")
                        {
                            window.WindowState = WindowState.Minimized;
                        }
                        else if (msg == "toggleMaximize")
                        {
                            if (isFullscreen)
                            {
                                setFullscreen(false);
                            }
                            else
                            {
                                window.WindowState = window.WindowState == WindowState.Maximized
                                    ? WindowState.Normal
                                    : WindowState.Maximized;
                            }
                        }
                        else if (msg == "spaceCycle")
                        {
                            if (isFullscreen)
                            {
                                setFullscreen(false);
                            }
                            else if (window.WindowState == WindowState.Maximized)
                            {
                                setFullscreen(true);
                            }
                            else
                            {
                                window.WindowState = WindowState.Maximized;
                            }
                            webView.Focus();
                        }
                        else if (msg == "toggleFullscreen")
                        {
                            setFullscreen(!isFullscreen);
                        }
                        else if (msg == "exitFullscreen")
                        {
                            if (isFullscreen) setFullscreen(false);
                        }
                        else if (msg == "close")
                        {
                            window.Close();
                        }
                        else if (msg == "quit")
                        {
                            forceExit = true;
                            window.Close();
                        }
                        else if (msg == "focus")
                        {
                            showAndFocusWindow();
                        }
                        else if (msg == "getHostSettings")
                        {
                            pushSettingsToWeb();
                        }
                        else if (msg.StartsWith("copyFile:"))
                        {
                            string copyPath = msg.Substring("copyFile:".Length);
                            if (!string.IsNullOrEmpty(copyPath) && File.Exists(copyPath))
                            {
                                StringCollection files = new StringCollection();
                                files.Add(copyPath);
                                for (int i = 0; i < 4; i++)
                                {
                                    try
                                    {
                                        Clipboard.SetFileDropList(files);
                                        break;
                                    }
                                    catch
                                    {
                                        System.Threading.Thread.Sleep(25);
                                    }
                                }
                            }
                        }
                        else if (msg == "toggleAutoStart")
                        {
                            autoStart = !autoStart;
                            SetAutoStartEnabled(autoStart);
                            pushSettingsToWeb();
                        }
                        else if (msg == "toggleResident")
                        {
                            resident = !resident;
                            SetResidentEnabled(resident);
                            pushSettingsToWeb();
                        }
                    };

                    ServerStartResult srv = await serverTask;
                    if (!string.IsNullOrEmpty(srv.Error))
                    {
                        MessageBox.Show(srv.Error, "Image I", MessageBoxButton.OK, MessageBoxImage.Error);
                        forceExit = true;
                        window.Close();
                        return;
                    }
                    activeNodeProc = srv.Process;
                    activeServerUrl = srv.Url;

                    string navUrl = srv.Url;
                    if (!string.IsNullOrEmpty(targetPath))
                    {
                        navUrl += "/?target=" + Uri.EscapeDataString(targetPath);
                    }
                    webView.CoreWebView2.Navigate(navUrl);
                }
                catch (Exception ex)
                {
                    MessageBox.Show("初始化 WebView2 失败:\n" + ex.Message, "Image I", MessageBoxButton.OK, MessageBoxImage.Error);
                    forceExit = true;
                    window.Close();
                }
            };

            // Global Explorer Spacebar Quick-Open hook (only triggers when an Explorer file list has focus)
            _kbHookProc = (nCode, wParam, lParam) =>
            {
                try
                {
                    if (nCode >= 0 && wParam == (IntPtr)WM_KEYDOWN)
                    {
                        int vk = Marshal.ReadInt32(lParam);
                        if (vk == VK_SPACE)
                        {
                            bool modDown = (GetAsyncKeyState(VK_CONTROL) & 0x8000) != 0
                                || (GetAsyncKeyState(VK_MENU) & 0x8000) != 0
                                || (GetAsyncKeyState(VK_SHIFT) & 0x8000) != 0;
                            if (!modDown)
                            {
                                IntPtr fg = GetForegroundWindow();
                                IntPtr myHwnd = new WindowInteropHelper(window).Handle;
                                if (fg != IntPtr.Zero && fg != myHwnd)
                                {
                                    string fgClass = GetWindowClassName(fg);
                                    if (fgClass == "CabinetWClass" || fgClass == "ExploreWClass")
                                    {
                                        GUITHREADINFO gti = new GUITHREADINFO { cbSize = Marshal.SizeOf(typeof(GUITHREADINFO)) };
                                        string focusClass = GetGUIThreadInfo(0, ref gti) && gti.hwndFocus != IntPtr.Zero
                                            ? GetWindowClassName(gti.hwndFocus)
                                            : "";

                                        bool isTextInput = focusClass.IndexOf("Edit", StringComparison.OrdinalIgnoreCase) >= 0
                                            || focusClass.IndexOf("TextBox", StringComparison.OrdinalIgnoreCase) >= 0
                                            || focusClass.IndexOf("InputSite", StringComparison.OrdinalIgnoreCase) >= 0;

                                        if (!isTextInput)
                                        {
                                            IntPtr capturedFg = fg;
                                            window.Dispatcher.BeginInvoke(new Action(() =>
                                            {
                                                if (string.IsNullOrEmpty(activeServerUrl)) return;
                                                string imgPath = GetSelectedExplorerImagePath(capturedFg);
                                                if (!string.IsNullOrEmpty(imgPath))
                                                {
                                                    showAndFocusWindow();
                                                    string urlCopy = activeServerUrl;
                                                    Task.Run(() =>
                                                    {
                                                        try
                                                        {
                                                            PostJson(urlCopy + "/api/open",
                                                                "{\"path\":\"" + EscapeJson(imgPath) + "\",\"focus\":true}");
                                                        }
                                                        catch { }
                                                    });
                                                }
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                catch { }
                return CallNextHookEx(_kbHookId, nCode, wParam, lParam);
            };
            using (Process curProc = Process.GetCurrentProcess())
            using (ProcessModule curMod = curProc.MainModule)
            {
                _kbHookId = SetWindowsHookEx(WH_KEYBOARD_LL, _kbHookProc, GetModuleHandle(curMod.ModuleName), 0);
            }

            window.Closed += (s, e) =>
            {
                try
                {
                    Rect saveRect = isFullscreen ? preFullscreenBounds : (window.WindowState == WindowState.Normal ? new Rect(window.Left, window.Top, window.Width, window.Height) : window.RestoreBounds);
                    if (saveRect.Width >= 360 && saveRect.Height >= 260)
                    {
                        using (RegistryKey rk = Registry.CurrentUser.CreateSubKey(RegSettingsPath))
                        {
                            if (rk != null)
                            {
                                rk.SetValue("WinWidth", (int)Math.Round(saveRect.Width), RegistryValueKind.DWord);
                                rk.SetValue("WinHeight", (int)Math.Round(saveRect.Height), RegistryValueKind.DWord);
                            }
                        }
                    }
                }
                catch { }
                try { cleanupMorph(); } catch { }
                try { if (_kbHookId != IntPtr.Zero) { UnhookWindowsHookEx(_kbHookId); _kbHookId = IntPtr.Zero; } } catch { }
                try { webView.Dispose(); } catch { }
                try
                {
                    Process proc = activeNodeProc;
                    if (proc == null && serverTask.IsCompleted && serverTask.Result != null)
                    {
                        proc = serverTask.Result.Process;
                    }
                    if (proc != null && !proc.HasExited) proc.Kill();
                }
                catch { }
                try { if (File.Exists(lockFile)) File.Delete(lockFile); } catch { }
                app.Shutdown();
            };

            app.Run(window);
        }

        private static string GetWindowClassName(IntPtr hwnd)
        {
            StringBuilder sb = new StringBuilder(128);
            GetClassName(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetSelectedExplorerImagePath(IntPtr fgHwnd)
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("Shell.Application");
                if (shellType == null) return null;
                object shell = Activator.CreateInstance(shellType);
                object windows = shellType.InvokeMember("Windows", BindingFlags.InvokeMethod, null, shell, null);
                if (windows == null) return null;

                long targetHwnd = fgHwnd.ToInt64();
                foreach (object win in (IEnumerable)windows)
                {
                    if (win == null) continue;
                    try
                    {
                        Type winType = win.GetType();
                        long hwndVal = Convert.ToInt64(winType.InvokeMember("HWND", BindingFlags.GetProperty, null, win, null));
                        if (hwndVal != targetHwnd) continue;

                        object doc = winType.InvokeMember("Document", BindingFlags.GetProperty, null, win, null);
                        if (doc == null) continue;
                        object sel = doc.GetType().InvokeMember("SelectedItems", BindingFlags.InvokeMethod, null, doc, null);
                        if (sel == null) continue;
                        int count = Convert.ToInt32(sel.GetType().InvokeMember("Count", BindingFlags.GetProperty, null, sel, null));
                        if (count <= 0) continue;

                        object item0 = sel.GetType().InvokeMember("Item", BindingFlags.InvokeMethod, null, sel, new object[] { 0 });
                        if (item0 == null) continue;
                        string path = Convert.ToString(item0.GetType().InvokeMember("Path", BindingFlags.GetProperty, null, item0, null));
                        if (!string.IsNullOrEmpty(path) && File.Exists(path))
                        {
                            string ext = Path.GetExtension(path);
                            if (!string.IsNullOrEmpty(ext) && SupportedImageExts.Contains(ext))
                            {
                                return path;
                            }
                        }
                    }
                    catch { }
                }
            }
            catch { }
            return null;
        }

        private static bool IsServerAlive(string baseUrl)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(baseUrl + "/api/state");
                req.Timeout = 800;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void PostJson(string url, string json)
        {
            byte[] data = Encoding.UTF8.GetBytes(json);
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.ContentType = "application/json; charset=utf-8";
            req.ContentLength = data.Length;
            req.Timeout = 1500;
            using (Stream s = req.GetRequestStream())
            {
                s.Write(data, 0, data.Length);
            }
            using (req.GetResponse()) { }
        }

        private static string EscapeJson(string s)
        {
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static string FindExecutable(string name, string[] candidates)
        {
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                string full = Path.Combine(dir.Trim(), name);
                if (File.Exists(full)) return full;
            }
            return null;
        }
    }
}
