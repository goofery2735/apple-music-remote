using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

namespace AppleMusicRemote;

public sealed class UiaService
{
    private const string AppUserModelId = "AppleInc.AppleMusicWin_nzyj5cx40ttqa!App";
    private const string AliasPath = @"%LOCALAPPDATA%\Microsoft\WindowsApps\AppleMusic.exe";

    private readonly object _gate = new();
    private readonly object _queueReadGate = new();
    private AutomationElement? _window;
    private List<QueueItemDto> _queueCache = new();
    private DateTime _queueCacheAt = DateTime.MinValue;
    private bool _queuePanelOpenedByUs;
    // The song that was playing when the cache was last read or advanced by hand.
    private TrackDto? _queueReadTrack;
    // Set when something other than the song simply moving on may have changed the queue.
    private volatile bool _queueStale = true;
    private DateTime _quietReadAt = DateTime.MinValue;

    public string? TrayMondPath { get; set; }

    public string? LastError { get; private set; }
    public bool LastQueueDeferred { get; private set; }

    /// <summary>The last read found Up Next open and readable with nothing in it, twice in a row.</summary>
    public bool LastQueueEmpty { get; private set; }
    private int _emptyQueueReads;

    // Listing every process costs ~3.5 ms and this is read many times a second, so the
    // found process is kept and only checked for having exited.
    private readonly object _pidGate = new();
    private Process? _musicProcess;
    private long _pidMissAt; // 0 = never looked

    public int AppleMusicPid
    {
        get
        {
            lock (_pidGate)
            {
                try
                {
                    if (_musicProcess is not null)
                    {
                        if (!_musicProcess.HasExited) return _musicProcess.Id;
                        _musicProcess.Dispose();
                        _musicProcess = null;
                    }
                    // Not running: look again at most once a second (launch loops poll faster).
                    var now = Environment.TickCount64;
                    if (_pidMissAt != 0 && now - _pidMissAt < 1000) return 0;
                    var found = Process.GetProcessesByName("AppleMusic");
                    _musicProcess = found.FirstOrDefault();
                    foreach (var p in found) if (!ReferenceEquals(p, _musicProcess)) p.Dispose();
                    if (_musicProcess is null) { _pidMissAt = now; return 0; }
                    return _musicProcess.Id;
                }
                catch
                {
                    _musicProcess = null;
                    return 0;
                }
            }
        }
    }

    public IntPtr FindWindowHandle()
    {
        var pid = (uint)AppleMusicPid;
        if (pid == 0) return IntPtr.Zero;
        var best = IntPtr.Zero;
        var bestArea = 0;
        EnumWindows((h, _) =>
        {
            GetWindowThreadProcessId(h, out var windowPid);
            if (windowPid != pid) return true;
            var cls = new StringBuilder(256);
            GetClassName(h, cls, cls.Capacity);
            if (!string.Equals(cls.ToString(), "WinUIDesktopWin32WindowClass", StringComparison.Ordinal)) return true;
            var title = new StringBuilder(256);
            GetWindowText(h, title, title.Capacity);
            if (!string.Equals(title.ToString(), "Apple Music", StringComparison.OrdinalIgnoreCase)) return true;
            GetWindowRect(h, out var rect);
            var area = Math.Max(0, rect.Right - rect.Left) * Math.Max(0, rect.Bottom - rect.Top);
            if (area >= bestArea) { best = h; bestArea = area; }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    public bool IsWindowHidden()
    {
        var h = FindWindowHandle();
        return h == IntPtr.Zero || !IsWindowVisible(h);
    }

    // Hidden, or "shown" but parked at -32000 (left behind when a quiet read was cut off,
    // e.g. by a host restart). Either way the user cannot see it, so quiet routes apply;
    // the window route would drag it onto the screen.
    public bool IsOutOfSight()
    {
        var h = FindWindowHandle();
        if (h == IntPtr.Zero || !IsWindowVisible(h)) return true;
        return GetWindowRect(h, out var r) && r.Left <= -30000 && r.Top <= -30000;
    }

    public AutomationElement? Window(bool showIfHidden = true)
    {
        lock (_gate)
        {
            try
            {
                if (_window is not null)
                {
                try
                {
                    _ = _window.Current.Name;
                    var nav = _window.FindFirst(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.AutomationIdProperty, "NavView"));
                    if (nav is not null) return _window;
                    Log.Warn("window: cached tree looks stale, re-finding");
                    _window = null;
                }
                catch
                {
                    _window = null;
                }
                }

                var handle = FindWindowHandle();
                if (handle == IntPtr.Zero) return null;

                if (showIfHidden && !IsWindowVisible(handle))
                {
                    Log.Info("showing Apple Music window without activating");
                    ShowWindow(handle, 4);
                    Thread.Sleep(500);
                }

                _window = AutomationElement.FromHandle(handle);
                if (_window is null) return null;
                // A hidden window never fills in its tree, so waiting only stalls the caller.
                if (!IsWindowVisible(handle)) return _window;
                var deadline = DateTime.UtcNow.AddSeconds(4);
                while (DateTime.UtcNow < deadline)
                {
                    var count = _window.FindAll(TreeScope.Descendants, Condition.TrueCondition).Count;
                    if (count > 20) return _window;
                    Thread.Sleep(200);
                }
                return _window;
            }
            catch (Exception ex)
            {
                LastError = ex.Message;
                _window = null;
                return null;
            }
        }
    }

    // Launching does nothing visible when the app already runs in the tray, so an
    // existing window is brought forward instead.
    public bool OpenApp()
    {
        if (AppleMusicPid == 0) return LaunchApp();
        if (IsWindowHidden() && TryTrayToggle()) WaitForWindowState(false);
        var handle = FindWindowHandle();
        if (handle == IntPtr.Zero) return LaunchApp();
        ShowWindow(handle, 9); // SW_RESTORE
        EnsureWindowOnScreen(handle);
        ForceForeground(handle);
        _window = null;
        return true;
    }

    public bool LaunchApp()
    {
        try
        {
            var alias = Environment.ExpandEnvironmentVariables(AliasPath);
            if (File.Exists(alias))
            {
                Process.Start(new ProcessStartInfo(alias) { UseShellExecute = true });
            }
            else
            {
                Process.Start(new ProcessStartInfo("explorer.exe", $"shell:appsFolder\\{AppUserModelId}") { UseShellExecute = true });
            }
            Thread.Sleep(1200);
            return true;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("launch app failed: " + ex.Message);
            return false;
        }
    }

    public AutomationElement? ById(string automationId, AutomationElement? root = null, bool showIfHidden = false)
    {
        root ??= Window(showIfHidden);
        if (root is null) return null;
        try
        {
            var condition = new PropertyCondition(AutomationElement.AutomationIdProperty, automationId);
            return root.FindFirst(TreeScope.Descendants, condition);
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            return null;
        }
    }

    public bool Invoke(AutomationElement element)
    {
        try
        {
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke))
            {
                ((InvokePattern)invoke).Invoke();
                return true;
            }
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out var toggle))
            {
                ((TogglePattern)toggle).Toggle();
                return true;
            }
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var select))
            {
                ((SelectionItemPattern)select).Select();
                return true;
            }
            return ClickCenter(element);
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("invoke failed: " + ex.Message);
            return false;
        }
    }

    // Mouse button flags for mouse_event: left down/up, right down/up.
    private const uint LeftDown = 0x0002, LeftUp = 0x0004, RightDown = 0x0008, RightUp = 0x0010;

    public bool ClickCenter(AutomationElement element) => ClickAt(element, LeftDown, LeftUp, "click");

    public bool RightClick(AutomationElement element) => ClickAt(element, RightDown, RightUp, "rightclick");

    private bool ClickAt(AutomationElement element, uint down, uint up, string label)
    {
        try
        {
            var handle = FindWindowHandle();
            if (handle != IntPtr.Zero)
            {
                ForceForeground(handle);
                // A TrayMond-parked window restores off-screen; clicks would land in the void.
                EnsureWindowOnScreen(handle);
            }
            Thread.Sleep(150);
            var rect = element.Current.BoundingRectangle;
            if (rect.IsEmpty) { Log.Warn($"{label}: element rect is empty"); return false; }
            var x = (int)(rect.X + rect.Width / 2);
            var y = (int)(rect.Y + rect.Height / 2);
            if (!PointOnVirtualScreen(x, y)) { Log.Warn($"{label}: point {x},{y} is off-screen, skipping click"); return false; }
            if (!PointIsAppleMusic(x, y)) { LastError = "another window is covering Apple Music"; Log.Warn($"{label}: {LastError}, skipping click"); return false; }
            SetCursorPos(x, y);
            Thread.Sleep(120);
            mouse_event(down, 0, 0, 0, IntPtr.Zero);
            mouse_event(up, 0, 0, 0, IntPtr.Zero);
            return true;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            return false;
        }
    }

    // Mouse and keyboard events go to whatever is on top, not to the element they
    // were meant for, so an unverified one can land in the user's own window.
    private bool PointIsAppleMusic(int x, int y)
    {
        var root = GetAncestor(WindowFromPoint(new Point { X = x, Y = y }), 2); // GA_ROOT
        return BelongsToProcess(root, AppleMusicPid);
    }

    public void Focus()
    {
        var handle = FindWindowHandle();
        if (handle != IntPtr.Zero)
        {
            ShowWindow(handle, 4);
            ForceForeground(handle);
            EnsureWindowOnScreen(handle);
            Thread.Sleep(200);
        }
    }

    /// <summary>
    /// TrayMond parks the window at -32000,-32000, and ShowWindow(SW_SHOWNOACTIVATE)
    /// restores it at that off-screen spot. UIA still reports a live tree there, but
    /// every physical click aims into the void, so move it back before clicking.
    /// </summary>
    private void EnsureWindowOnScreen(IntPtr handle)
    {
        try
        {
            if (handle == IntPtr.Zero || !GetWindowRect(handle, out var rect)) return;
            var cx = rect.Left + (rect.Right - rect.Left) / 2;
            var cy = rect.Top + (rect.Bottom - rect.Top) / 2;
            if (PointOnVirtualScreen(cx, cy)) return;
            var width = Math.Max(900, Math.Min(rect.Right - rect.Left, GetSystemMetrics(0)));
            var height = Math.Max(600, Math.Min(rect.Bottom - rect.Top, GetSystemMetrics(1)));
            var x = Math.Max(0, (GetSystemMetrics(0) - width) / 2);
            var y = Math.Max(0, (GetSystemMetrics(1) - height) / 2);
            Log.Info($"window: parked off-screen at {rect.Left},{rect.Top}; moving to {x},{y}");
            // SWP_NOZORDER | SWP_NOACTIVATE, resize to a sane size in case the parked rect was degenerate.
            SetWindowPos(handle, IntPtr.Zero, x, y, width, height, 0x0004 | 0x0010);
            Thread.Sleep(300);
        }
        catch (Exception ex)
        {
            Log.Warn("window: could not reposition: " + ex.Message);
        }
    }

    private static bool PointOnVirtualScreen(int x, int y)
    {
        var vx = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
        var vy = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
        var vw = GetSystemMetrics(78); // SM_CXVIRTUALSCREEN
        var vh = GetSystemMetrics(79); // SM_CYVIRTUALSCREEN
        if (vw <= 0 || vh <= 0) return true; // metrics unavailable, do not block the click
        return x >= vx && x < vx + vw && y >= vy && y < vy + vh;
    }

    private static void ForceForeground(IntPtr handle)
    {
        if (handle == IntPtr.Zero) return;
        if (GetForegroundWindow() == handle) return;
        var foreground = GetForegroundWindow();
        var foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out _);
        var currentThread = GetCurrentThreadId();
        var attached = false;
        try
        {
            if (foregroundThread != 0 && foregroundThread != currentThread)
                attached = AttachThreadInput(currentThread, foregroundThread, true);
            BringWindowToTop(handle);
            SetForegroundWindow(handle);
            SetFocus(handle);
        }
        finally
        {
            if (attached) AttachThreadInput(currentThread, foregroundThread, false);
        }
    }

    public bool ToggleShuffle()
    {
        var button = ById("ShuffleButton");
        if (button is null) return false;
        try
        {
            if (button.TryGetCurrentPattern(TogglePattern.Pattern, out var pattern))
            {
                ((TogglePattern)pattern).Toggle();
                return true;
            }
            return Invoke(button);
        }
        catch (Exception ex) { LastError = ex.Message; return false; }
    }

    public bool CycleRepeat()
    {
        var button = ById("RepeatButton");
        if (button is null) return false;
        return Invoke(button);
    }

    public string ShuffleState(bool showIfHidden = true)
    {
        try
        {
            var button = ById("ShuffleButton", showIfHidden: showIfHidden);
            if (button is null) return ShuffleMode.Unknown;
            if (button.TryGetCurrentPattern(TogglePattern.Pattern, out var pattern))
                return ((TogglePattern)pattern).Current.ToggleState == ToggleState.On ? ShuffleMode.On : ShuffleMode.Off;
        }
        catch { }
        return ShuffleMode.Unknown;
    }

    public string RepeatState(bool showIfHidden = true)
    {
        try
        {
            var button = ById("RepeatButton", showIfHidden: showIfHidden);
            return button?.Current.Name ?? RepeatMode.Unknown;
        }
        catch { return RepeatMode.Unknown; }
    }

    private (string Shuffle, string Repeat) _toggleCache = (ShuffleMode.Unknown, RepeatMode.Unknown);
    private DateTime _toggleCacheAt = DateTime.MinValue;

    public (string Shuffle, string Repeat) ToggleStates(bool force = false)
    {
        if (IsWindowHidden()) return _toggleCache;
        if (!force && (DateTime.UtcNow - _toggleCacheAt).TotalSeconds < 30) return _toggleCache;
        _toggleCacheAt = DateTime.UtcNow;
        var shuffle = _toggleCache.Shuffle;
        var repeat = _toggleCache.Repeat;
        var s = ShuffleState(false);
        if (s != ShuffleMode.Unknown) shuffle = s;
        var r = RepeatState(false);
        if (r != RepeatMode.Unknown) repeat = MapRepeat(r);
        _toggleCache = (shuffle, repeat);
        return _toggleCache;
    }

    private int _toggleRefreshing;

    // State broadcasts cannot wait on UI automation, so they read the cache and any
    // refresh happens off to the side.
    public (string Shuffle, string Repeat) CachedToggleStates()
    {
        if ((DateTime.UtcNow - _toggleCacheAt).TotalSeconds >= 30 && Interlocked.CompareExchange(ref _toggleRefreshing, 1, 0) == 0)
        {
            Task.Run(() =>
            {
                try { ToggleStates(); }
                finally { Volatile.Write(ref _toggleRefreshing, 0); }
            });
        }
        return _toggleCache;
    }

    public static string MapRepeat(string name)
    {
        if (string.IsNullOrWhiteSpace(name)) return RepeatMode.Off;
        if (name.Contains("Do Not", StringComparison.OrdinalIgnoreCase)) return RepeatMode.Off;
        if (name.Contains("One", StringComparison.OrdinalIgnoreCase)) return RepeatMode.One;
        if (name.Contains("All", StringComparison.OrdinalIgnoreCase)) return RepeatMode.All;
        return RepeatMode.Off;
    }

    public bool Seek(double fraction, Action<DateTimeOffset>? applied = null)
    {
        if (!IsWindowHidden()) return SeekOnSlider(fraction, applied);

        // Apple Music reports seek as unsupported to Windows, so the scrubber is the only
        // way in, and it only exists while the window renders. Show it the way queue reads do.
        lock (_queueReadGate)
        {
            var foregroundBefore = GetForegroundWindow();
            var musicWindow = FindWindowHandle();
            GetWindowThreadProcessId(musicWindow, out var musicPid);
            var focusGuard = foregroundBefore != musicWindow ? StartActiveFocusGuard(foregroundBefore, (int)musicPid) : null;
            var watchdogPaused = TryTrayCommand("--pause-watchdog", "pause watchdog");
            if (watchdogPaused) Thread.Sleep(260);
            var shown = ShowSilently();
            try
            {
                if (!shown) return false;
                _window = null;
                Window(false);
                ForceForeground(foregroundBefore);
                return SeekOnSlider(fraction, applied);
            }
            finally
            {
                focusGuard?.Cancel();
                focusGuard?.Dispose();
                if (shown)
                {
                    HideSilently();
                    RestoreForeground(foregroundBefore);
                }
                if (watchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
                if (GetForegroundWindow() != foregroundBefore) ForceForeground(foregroundBefore);
            }
        }
    }

    // The scrubber from the last seek that had to show the window. Apple Music keeps the
    // same control alive while it sits in the tray, so a later seek can try it directly
    // and never show the window at all.
    private AutomationElement? _scrubber;
    private int _hiddenSeekBrokenPid;

    // Seek through the remembered scrubber without showing Apple Music. Returns false
    // (having touched nothing visible) when that is not possible; the caller must then
    // check the music really moved and report back through HiddenSeekResult.
    public bool TrySeekHidden(double fraction, Action<DateTimeOffset>? applied)
    {
        var scrubber = _scrubber;
        if (scrubber is null) return false;
        var pid = AppleMusicPid;
        if (pid == 0 || pid == _hiddenSeekBrokenPid) return false;
        var handle = FindWindowHandle();
        if (handle == IntPtr.Zero || IsWindowVisible(handle)) return false;
        lock (_queueReadGate)
        {
            var foregroundBefore = GetForegroundWindow();
            // SetValue makes Apple Music grab the foreground for a moment on almost every
            // seek (52 of 53 logged 12-01..12-05). Watching from before the call hands focus
            // back within ~10 ms instead of after SetValue returns, so a game loses the keys
            // for far less time. Skipped when focus already sits on an Apple Music window.
            if (!BelongsToProcess(foregroundBefore, pid))
                RestoreForegroundFor(foregroundBefore, pid, 800);
            try
            {
                return SetScrubber(scrubber, fraction, applied);
            }
            catch (Exception ex)
            {
                _scrubber = null;
                Log.Info("seek: remembered scrubber is gone (" + ex.GetType().Name + "), using the window");
                return false;
            }
            finally
            {
                // If Apple Music ever reacts by showing itself or taking focus, undo it at once.
                // Keep the route on: the window seek is slower (1.3 s vs 0.4 s) and steals focus.
                // Focus already sitting on one of Apple Music's own background windows (where
                // Windows parks it after the window is hidden) is not a change, so it is
                // compared with what was in front before.
                var foregroundAfter = GetForegroundWindow();
                var shownNow = IsWindowVisible(handle);
                var tookFocus = foregroundAfter != foregroundBefore && BelongsToProcess(foregroundAfter, pid);
                if (shownNow || tookFocus)
                {
                    Log.Warn($"seek: Apple Music {(shownNow ? "showed its window" : "took the foreground")} during a hidden seek, handing it back");
                    if (IsWindowVisible(handle)) HideSilently();
                    RestoreForeground(foregroundBefore);
                }
            }
        }
    }

    private int _hiddenSeekMisses;

    // One miss can be a late report; two in a row means the route does not work.
    public void HiddenSeekResult(bool worked)
    {
        if (worked) { _hiddenSeekMisses = 0; return; }
        if (++_hiddenSeekMisses < 2) return;
        _hiddenSeekMisses = 0;
        _hiddenSeekBrokenPid = AppleMusicPid;
        _scrubber = null;
        Log.Warn("seek: hidden seeks did not move the music twice, using the window until Apple Music restarts");
    }

    private static bool SetScrubber(AutomationElement slider, double fraction, Action<DateTimeOffset>? applied)
    {
        if (!slider.TryGetCurrentPattern(RangeValuePattern.Pattern, out var pattern)) throw new ElementNotAvailableException();
        var range = (RangeValuePattern)pattern;
        var value = range.Current.Minimum + Math.Clamp(fraction, 0, 1) * (range.Current.Maximum - range.Current.Minimum);
        var before = DateTimeOffset.Now;
        range.SetValue(value);
        var after = DateTimeOffset.Now;
        applied?.Invoke(before + TimeSpan.FromTicks((after - before).Ticks / 2));
        return true;
    }

    private bool SeekOnSlider(double fraction, Action<DateTimeOffset>? applied)
    {
        try
        {
            var slider = ById("LCDScrubber");
            if (slider is null) { LastError = "slider not found"; return false; }
            if (!slider.TryGetCurrentPattern(RangeValuePattern.Pattern, out _)) { LastError = "no range pattern"; return false; }
            SetScrubber(slider, fraction, applied);
            _scrubber = slider;
            LastError = null;
            return true;
        }
        catch (Exception ex) { LastError = ex.Message; Log.Warn("seek: exception: " + ex.GetType().Name + " " + ex.Message); return false; }
    }

    public (double Min, double Max, double Value)? ScrubberRange()
    {
        try
        {
            var slider = ById("LCDScrubber");
            if (slider is null || !slider.TryGetCurrentPattern(RangeValuePattern.Pattern, out var pattern)) return null;
            var range = (RangeValuePattern)pattern;
            return (range.Current.Minimum, range.Current.Maximum, range.Current.Value);
        }
        catch { return null; }
    }

    public void EnsureQueuePanel(bool open, IntPtr? focusTarget = null)
    {
        var button = ById("PlayQueueToggleButton");
        if (button is null) return;
        var foregroundBefore = focusTarget ?? GetForegroundWindow();
        try
        {
            if (!button.TryGetCurrentPattern(TogglePattern.Pattern, out var pattern)) return;
            var toggle = (TogglePattern)pattern;
            var isOn = toggle.Current.ToggleState == ToggleState.On;
            if (isOn == open) return;
            toggle.Toggle();
            // WinUI's flyout toggle takes activation even when the window is
            // parked off-screen. Hand the foreground straight back so a space
            // key during a background queue read never reaches Apple Music.
            RestoreForeground(foregroundBefore);
            _queuePanelOpenedByUs = open;
            Thread.Sleep(500);
            RestoreForeground(foregroundBefore);
        }
        catch (Exception ex) { LastError = ex.Message; }
        finally { RestoreForeground(foregroundBefore); }
    }

    private bool QueuePanelOpen()
    {
        try
        {
            var button = ById("PlayQueueToggleButton");
            if (button is null || !button.TryGetCurrentPattern(TogglePattern.Pattern, out var pattern)) return false;
            return ((TogglePattern)pattern).Current.ToggleState == ToggleState.On;
        }
        catch { return false; }
    }

    private static void RestoreForeground(IntPtr handle)
    {
        if (handle == IntPtr.Zero) return;
        if (GetForegroundWindow() != handle) ForceForeground(handle);
    }

    private static void RestoreForegroundFor(IntPtr target, int musicPid, int milliseconds)
    {
        if (target == IntPtr.Zero) return;
        var thread = new Thread(() =>
        {
            var until = DateTime.UtcNow.AddMilliseconds(milliseconds);
            while (DateTime.UtcNow < until)
            {
                // Only undo Apple Music taking focus. A switch the user made on
                // purpose lands on some other process and is left alone.
                if (BelongsToProcess(GetForegroundWindow(), musicPid)) ForceForeground(target);
                Thread.Sleep(10);
            }
        })
        {
            IsBackground = true,
            Name = "amr-focus-recover",
        };
        thread.Start();
    }

    private static CancellationTokenSource StartActiveFocusGuard(IntPtr target, int musicPid)
    {
        var cts = new CancellationTokenSource();
        var logged = false;
        var thread = new Thread(() =>
        {
            while (!cts.IsCancellationRequested)
            {
                // Only fight for the foreground while the user is actually
                // typing, and only when the thief is Apple Music itself.
                // An intentional switch to another app is left alone.
                if (UserActiveWithin(1500) && BelongsToProcess(GetForegroundWindow(), musicPid))
                {
                    if (!logged) { logged = true; Log.Warn("focus guard: Apple Music took the foreground during a read, handing it back"); }
                    ForceForeground(target);
                }
                Thread.Sleep(20);
            }
        })
        {
            IsBackground = true,
            Priority = ThreadPriority.AboveNormal,
            Name = "amr-focus-guard",
        };
        thread.Start();
        return cts;
    }

    private static bool BelongsToProcess(IntPtr handle, int pid)
    {
        if (handle == IntPtr.Zero || pid <= 0) return false;
        GetWindowThreadProcessId(handle, out var owner);
        return owner == (uint)pid;
    }

    private bool TryTrayCommand(string arguments, string action)
    {
        var path = TrayMondPath;
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
        {
            try
            {
                path = Process.GetProcessesByName("Traymond2").FirstOrDefault()?.MainModule?.FileName;
            }
            catch { }
        }
        if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) return false;
        try
        {
            if (Process.GetProcessesByName("Traymond2").Length == 0) return false;
            using var process = Process.Start(new ProcessStartInfo(path, arguments)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            });
            process?.WaitForExit(2500);
            return true;
        }
        catch (Exception ex)
        {
            Log.Warn($"traymond {action} failed: " + ex.Message);
            return false;
        }
    }

    private bool TryTrayToggle() => TryTrayCommand("--toggle-app AppleMusic", "toggle");

    private void WaitForWindowState(bool hidden, int timeoutMs = 2500)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (IsWindowHidden() == hidden) return;
            Thread.Sleep(120);
        }
    }

    private bool ShowSilently()
    {
        var handle = FindWindowHandle();
        if (handle == IntPtr.Zero) return false;
        try
        {
            // Show and move off-screen in one call. UIA can still read the queue
            // tree, but the window never appears on the desktop.
            SetWindowPos(handle, new IntPtr(1), -32000, -32000, 0, 0, 0x0001 | 0x0010 | 0x0040);
            Thread.Sleep(260);
            _window = null;
            return !IsWindowHidden();
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            return false;
        }
    }

    // Commands that click through Apple Music pull it out of the tray; these two bracket
    // such a command so the window goes back where it was and focus stays with the user.
    public (bool Hidden, IntPtr Foreground, bool WatchdogPaused) BeginTrayWork()
    {
        var hidden = IsWindowHidden();
        var paused = hidden && TryTrayCommand("--pause-watchdog", "pause watchdog");
        if (paused) Thread.Sleep(260);
        return (hidden, GetForegroundWindow(), paused);
    }

    public void EndTrayWork((bool Hidden, IntPtr Foreground, bool WatchdogPaused) work)
    {
        if (work.Hidden && !IsWindowHidden())
        {
            _window = null;
            HideSilently();
            RestoreForeground(work.Foreground);
        }
        if (work.WatchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
        if (work.Hidden && GetForegroundWindow() != work.Foreground) ForceForeground(work.Foreground);
    }

    private void HideSilently()
    {
        // Any time the window was shown (queue reads, quiet adds, playlists), remember the
        // scrubber so the next seek can take the fast hidden route instead of showing the
        // window again.
        if (_scrubber is null && AppleMusicPid != _hiddenSeekBrokenPid)
        {
            try
            {
                var slider = ById("LCDScrubber");
                if (slider is not null && slider.TryGetCurrentPattern(RangeValuePattern.Pattern, out _)) _scrubber = slider;
            }
            catch { /* the next window seek will find it */ }
        }
        var handle = FindWindowHandle();
        if (handle != IntPtr.Zero) ShowWindow(handle, 0);
        WaitForWindowState(true);
    }

    // True while a fullscreen window (a game, a video) owns the screen. Anything that shows
    // Apple Music even for a moment would knock it out of fullscreen, so background reads wait.
    private bool ForegroundIsFullscreen()
    {
        try
        {
            var foreground = GetForegroundWindow();
            if (foreground == IntPtr.Zero || foreground == FindWindowHandle()) return false;
            var cls = new StringBuilder(64);
            GetClassName(foreground, cls, cls.Capacity);
            var name = cls.ToString();
            if (name is "Progman" or "WorkerW" or "Shell_TrayWnd" or "Shell_SecondaryTrayWnd") return false;
            // A maximized app with a title bar overhangs the monitor by its border
            // (-8,-8 on most setups), so the rect test alone mistakes it for a game.
            // Fullscreen games drop the caption; maximized normal windows keep it.
            const int WS_CAPTION = 0x00C00000;
            if (IsZoomed(foreground) && (GetWindowLong(foreground, -16) & WS_CAPTION) == WS_CAPTION) return false;
            if (!GetWindowRect(foreground, out var rect)) return false;
            var monitor = MonitorFromWindow(foreground, 2);
            var info = new MONITORINFO { cbSize = Marshal.SizeOf<MONITORINFO>() };
            if (monitor == IntPtr.Zero || !GetMonitorInfo(monitor, ref info)) return false;
            return rect.Left <= info.rcMonitor.Left && rect.Top <= info.rcMonitor.Top
                && rect.Right >= info.rcMonitor.Right && rect.Bottom >= info.rcMonitor.Bottom;
        }
        catch { return false; }
    }

    private static bool UserActiveWithin(int milliseconds)
    {
        var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
        if (!GetLastInputInfo(ref info)) return false;
        var idle = unchecked((uint)Environment.TickCount - info.dwTime);
        return idle < (uint)milliseconds;
    }

    public List<QueueItemDto> ReadAppleQueue(bool force = false, bool background = false, TrackDto? current = null)
    {
        lock (_queueReadGate)
        {
            return ReadAppleQueueCore(force, background, current);
        }
    }

    private List<QueueItemDto> ReadAppleQueueCore(bool force, bool background, TrackDto? current)
    {
        LastQueueDeferred = false;
        LastQueueEmpty = false;
        var listRead = false;
        // Quiet mode, for a fullscreen game in front: the window is shown only off-screen,
        // at the bottom of the z-order and never activated, and nothing is clicked or
        // toggled. Opening the Up Next panel is the one step that takes focus, so a
        // quiet read only works when the panel was left open, which normal reads do.
        // A read the remote forces (reconnect, Refresh, opening Up Next) is just as able to
        // cost a game its focus as a background one, so it takes the quiet path too.
        var quiet = ForegroundIsFullscreen();
        if (quiet && !force)
        {
            // Showing and hiding Apple Music's window can cost the game its focus for an
            // instant, and a game drops every held key when that happens. So during a game
            // the window is left alone while the saved queue still explains what is playing:
            // same song means nothing changed, and the next row playing means drop that row.
            if (!_queueStale && current is not null && _queueCache.Count > 0)
            {
                if (TrackMatch.SameSong(current, _queueReadTrack)) return _queueCache.ToList();
                var at = _queueCache.FindIndex(0, Math.Min(3, _queueCache.Count), item => TrackMatch.SameSong(item.Track, current));
                if (at >= 0)
                {
                    _queueCache = _queueCache.Skip(at + 1).ToList();
                    _queueCacheAt = DateTime.UtcNow;
                    _queueReadTrack = current;
                    Log.Info($"apple queue advanced without a read during a game: {_queueCache.Count} left");
                    if (_queueCache.Count >= 3) return _queueCache.ToList();
                }
            }
            if ((DateTime.UtcNow - _quietReadAt).TotalSeconds < 45)
            {
                // A real quiet read shows and hides a window; keep that rare during a game.
                LastQueueDeferred = true;
                return _queueCache.ToList();
            }
            _quietReadAt = DateTime.UtcNow;
            Log.Info("apple queue quiet read during a game: the saved queue could not explain the current song");
        }
        // Gaming means constant input, so the "user is typing" wait would never end;
        // a quiet read cannot steal keys, so it skips that wait.
        if (background && !quiet && !force && UserActiveWithin(1800))
        {
            // Never take focus away from someone who is typing. The client retries
            // once the keyboard goes quiet.
            LastQueueDeferred = true;
            return _queueCache.ToList();
        }

        if (!force && (DateTime.UtcNow - _queueCacheAt).TotalSeconds < 8)
            return _queueCache.ToList();

        var wasHidden = IsWindowHidden();
        var foregroundBefore = GetForegroundWindow();
        var musicWindow = FindWindowHandle();
        var musicPid = 0;
        if (musicWindow != IntPtr.Zero)
        {
            GetWindowThreadProcessId(musicWindow, out var ownerPid);
            musicPid = (int)ownerPid;
        }
        var focusGuard = foregroundBefore != musicWindow
            ? StartActiveFocusGuard(foregroundBefore, musicPid)
            : null;
        var trayUsed = false;
        var silentShown = false;
        var watchdogPaused = false;
        if (wasHidden)
        {
            // Freeze TrayMond's re-show watchdog while the window is visible
            // off-screen, so its parked entry and saved geometry stay untouched.
            watchdogPaused = TryTrayCommand("--pause-watchdog", "pause watchdog");
            if (watchdogPaused) Thread.Sleep(260);
            silentShown = ShowSilently();
            if (silentShown)
            {
                _window = null;
                Window(false);
                Thread.Sleep(550);
                ForceForeground(foregroundBefore);
            }
            else if (quiet)
            {
                // TrayMond's toggle shows the window normally, which a game would notice.
                LastQueueDeferred = true;
                if (watchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
                focusGuard?.Cancel();
                focusGuard?.Dispose();
                return _queueCache.ToList();
            }
            else if (TryTrayToggle())
            {
                trayUsed = true;
                WaitForWindowState(false);
                _window = null;
                Window(false);
                Thread.Sleep(550);
                ForceForeground(foregroundBefore);
            }
        }

        try
        {
            var result = new List<QueueItemDto>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var pages = 0;
            var scrollable = false;
            try
            {
            if (quiet && !QueuePanelOpen())
            {
                Log.Info("apple queue quiet read skipped: Up Next panel is closed and opening it would take focus");
                LastQueueDeferred = true;
                return _queueCache.ToList();
            }
            if (!quiet) EnsureQueuePanel(true, foregroundBefore);
            if ((silentShown || trayUsed) && GetForegroundWindow() != foregroundBefore)
            {
                ForceForeground(foregroundBefore);
                Thread.Sleep(220);
                ForceForeground(foregroundBefore);
            }
            var window = Window(false);
            if (window is null) return _queueCache.ToList();
            var list = ById("PlayQueueListView", window);
            if (list is null)
            {
                // Give the flyout a beat to populate before forcing a toggle cycle.
                Thread.Sleep(450);
                list = ById("PlayQueueListView", window);
            }
            if (list is null && !quiet)
            {
                // A parked window can leave the toggle reporting On while the
                // flyout is actually closed. Cycle it once and look again.
                EnsureQueuePanel(false, foregroundBefore);
                EnsureQueuePanel(true, foregroundBefore);
                Thread.Sleep(400);
                list = ById("PlayQueueListView", window);
                Log.Info($"queue list recovered by toggle cycle, found={(list is not null)}");
                if (GetForegroundWindow() != foregroundBefore) ForceForeground(foregroundBefore);
            }
            if (list is null) return _queueCache.ToList();

            // The "Manually Added" section can live in its own list above "Playing Next",
            // so read any sibling queue lists first to keep Apple Music's order.
            try
            {
                var mainId = list.Current.AutomationId ?? "";
                var allLists = window.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List));
                foreach (AutomationElement other in allLists)
                {
                    try
                    {
                        var id = other.Current.AutomationId ?? "";
                        var name = other.Current.Name ?? "";
                        var kids = other.FindAll(TreeScope.Children, Condition.TrueCondition).Count;
                        Log.Info($"queue list: id='{id}' name='{name}' children={kids}");
                        if (id == mainId) continue;
                        var queueLike = id.Contains("queue", StringComparison.OrdinalIgnoreCase)
                            || id.Contains("manual", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("manual", StringComparison.OrdinalIgnoreCase);
                        if (!queueLike) continue;
                        _collectSection = "manual";
                        CollectQueueRows(other, result, seen, 100);
                        _collectSection = "";
                    }
                    catch { }
                }
            }
            catch { }

            ScrollPattern? scroll = null;
            try
            {
                if (list.TryGetCurrentPattern(ScrollPattern.Pattern, out var pattern))
                {
                    var own = (ScrollPattern)pattern;
                    if (own.Current.VerticallyScrollable) scroll = own;
                }
            }
            catch { }
            scroll ??= FindScrollableAncestor(list);

            // Scrolling the list is what makes Apple Music grab the foreground for a moment
            // (the log put the grab right at the first scroll), and a game drops held keys
            // when that happens. So only scroll when rows are really missing, and never
            // during a game: a short list beats a stolen key.
            var needScroll = scroll is not null && !AllRowsRealized(list);
            if (quiet && needScroll)
            {
                Log.Info("apple queue: not scrolling during a game, the list may be cut short");
                needScroll = false;
                scrollable = true;
            }
            var scrolled = false;

            // Virtualized lists only expose the real children after scrolling.
            _collectSection = "";
            var stagnant = 0;
            for (var page = 0; page < 14 && result.Count < 100; page++)
            {
                // A background refresh must never keep fighting a user who just
                // started typing. Stop and return what we have; the client retries.
                if (background && !quiet && UserActiveWithin(500))
                {
                    Log.Info("apple queue read paused: user is active");
                    break;
                }
                pages = page + 1;
                var before = result.Count;
                CollectQueueRows(list, result, seen, 100);
                listRead = true;
                if (result.Count >= 100) break;
                if (scroll is null || !needScroll) break;

                bool canScroll;
                try { canScroll = scroll.Current.VerticallyScrollable; }
                catch { break; }
                scrollable = canScroll;
                if (!canScroll) break;

                if (result.Count == before) stagnant++; else stagnant = 0;
                if (stagnant >= 2) break;

                try { scroll.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeIncrement); }
                catch { break; }
                scrolled = true;
                Thread.Sleep(320);
            }

            // Put the list back at the top; scrolling the queue must not leave the app parked at the bottom.
            if (scroll is not null && scrolled)
            {
                try { scroll.SetScrollPercent(ScrollPattern.NoScroll, 0); }
                catch { }
            }

            // Autoplay / continuation lists, where this build exposes them.
            try
            {
                var lists = window.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.List));
                foreach (AutomationElement extra in lists)
                {
                    if (result.Count >= 100) break;
                    try
                    {
                        var id = extra.Current.AutomationId ?? "";
                        var name = extra.Current.Name ?? "";
                        var continuation =
                            id.Contains("autoplay", StringComparison.OrdinalIgnoreCase) ||
                            id.Contains("continu", StringComparison.OrdinalIgnoreCase) ||
                            name.Contains("autoplay", StringComparison.OrdinalIgnoreCase) ||
                            name.Contains("continue playing", StringComparison.OrdinalIgnoreCase);
                        if (!continuation) continue;
                        CollectQueueRows(extra, result, seen, 100);
                    }
                    catch { }
                }
            }
            catch { }
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
        }

        if (result.Count > 0)
        {
            var partial = scrollable && _queueCache.Count >= 8 && result.Count < _queueCache.Count * 0.6;
            if (partial)
            {
                Log.Warn($"apple queue read looked partial ({result.Count} vs {_queueCache.Count}); keeping previous");
            }
            else
            {
                _queueCache = result;
                _queueCacheAt = DateTime.UtcNow;
                _queueReadTrack = current;
                _queueStale = false;
            }
        }

        // If this read opened the queue panel, put Apple Music's UI back the way we found it,
        // unless the window is hidden in the tray: then nobody sees the panel, and leaving
        // it open is what lets a later read happen during a game without taking focus.
        if (_queuePanelOpenedByUs && !wasHidden) EnsureQueuePanel(false, foregroundBefore);

        Log.Info($"apple queue read: {result.Count} items, pages={pages}, scrollable={scrollable}");
        _emptyQueueReads = listRead && result.Count == 0 ? _emptyQueueReads + 1 : 0;
        if (_emptyQueueReads >= 2)
        {
            // One empty read can be the window not being ready; two in a row with the list open mean
            // Up Next was cleared.
            _queueCache = new List<QueueItemDto>();
            _queueCacheAt = DateTime.UtcNow;
            _queueReadTrack = current;
            _queueStale = false;
            LastQueueEmpty = true;
            return new List<QueueItemDto>();
        }
        if (result.Count == 0 && _queueCache.Count > 0)
        {
            // An empty read is almost always the window not being readable right now, not a real empty queue.
            Log.Warn("apple queue read found nothing; keeping previous");
            return _queueCache.ToList();
        }
        return result;
        }
        finally
        {
            focusGuard?.Cancel();
            focusGuard?.Dispose();
            if (GetForegroundWindow() != foregroundBefore) Log.Warn("apple queue read: the foreground window changed during the read");
            if (silentShown || trayUsed)
            {
                // Hide instead of re-parking: TrayMond's park activates the window
                // for a few seconds and would steal the user's keyboard focus.
                HideSilently();
                RestoreForeground(foregroundBefore);
            }
            else if (wasHidden)
            {
                var handle = FindWindowHandle();
                if (handle != IntPtr.Zero) ShowWindow(handle, 0);
            }
            if (watchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
            if (GetForegroundWindow() != foregroundBefore) ForceForeground(foregroundBefore);
            // TrayMond can activate the window a beat after the command returns.
            // Hold the user's foreground for a moment so a late activation cannot
            // swallow a space key.
            if (foregroundBefore != IntPtr.Zero && UserActiveWithin(6000)) RestoreForegroundFor(foregroundBefore, musicPid, 3000);
        }
    }

    // Each row says how many rows the whole list has. When that equals the rows already
    // in view of UI automation, there is nothing more to find by scrolling.
    private static bool AllRowsRealized(AutomationElement list)
    {
        try
        {
            var items = list.FindAll(TreeScope.Children, Condition.TrueCondition);
            if (items.Count == 0) return true;
            var total = 0;
            foreach (var index in new[] { 0, items.Count - 1 })
            {
                if (items[index].GetCurrentPropertyValue(AutomationElement.SizeOfSetProperty, true) is int size && size > total)
                    total = size;
            }
            Log.Info($"apple queue: list reports {total} rows, {items.Count} readable");
            return total > 0 && total <= items.Count;
        }
        catch { return false; }
    }

    private static ScrollPattern? FindScrollableAncestor(AutomationElement element)
    {
        try
        {
            var walker = TreeWalker.ControlViewWalker;
            var parent = walker.GetParent(element);
            var depth = 0;
            while (parent is not null && depth++ < 10)
            {
                try
                {
                    if (parent.TryGetCurrentPattern(ScrollPattern.Pattern, out var pattern))
                    {
                        var scroll = (ScrollPattern)pattern;
                        if (scroll.Current.VerticallyScrollable) return scroll;
                    }
                }
                catch { }
                parent = walker.GetParent(parent);
            }
        }
        catch { }
        return null;
    }

    // Which heading the scrape is under; only touched while _queueReadGate is held.
    private string _collectSection = "";

    private void CollectQueueRows(AutomationElement list, List<QueueItemDto> result, HashSet<string> seen, int cap)
    {
        AutomationElementCollection items;
        try { items = list.FindAll(TreeScope.Children, Condition.TrueCondition); }
        catch { return; }

        foreach (AutomationElement item in items)
        {
            if (result.Count >= cap) return;
            try
            {
                var parts = new List<string>();
                var texts = item.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
                foreach (AutomationElement text in texts)
                {
                    var name = text.Current.Name;
                    if (!string.IsNullOrWhiteSpace(name)) parts.Add(name.Trim());
                }
                if (parts.Count == 0) continue;

                var title = parts[0];
                // A song can be called "History" or "Clear" too; only a song row has a length.
                if (IsQueueHeading(title) && !parts.Skip(1).Any(LooksLikeDuration))
                {
                    if (title.Equals("Manually Added", StringComparison.OrdinalIgnoreCase)) _collectSection = "manual";
                    else if (title.Equals("Playing Next", StringComparison.OrdinalIgnoreCase)) _collectSection = "next";
                    continue;
                }
                var sub = parts.Count > 1 && !IsQueueHeading(parts[1]) ? parts[1] : "";
                var time = "";
                for (var i = 1; i < parts.Count; i++)
                {
                    if (LooksLikeDuration(parts[i])) { time = parts[i]; break; }
                }

                var artist = sub;
                var album = "";
                var separator = sub.Contains(" — ", StringComparison.Ordinal) ? " — "
                    : sub.Contains(" – ", StringComparison.Ordinal) ? " – "
                    : " - ";
                var dash = sub.IndexOf(separator, StringComparison.Ordinal);
                if (dash > 0)
                {
                    artist = sub[..dash];
                    album = sub[(dash + separator.Length)..];
                }

                var key = title + "\u001f" + artist;
                if (!seen.Add(key)) continue;

                result.Add(new QueueItemDto
                {
                    Key = "apple:" + result.Count,
                    Section = _collectSection,
                    Track = new TrackDto
                    {
                        Id = "apple:" + result.Count + ":" + title,
                        Title = title,
                        Artist = artist,
                        Album = album,
                        Duration = ParseDuration(time),
                    },
                });
            }
            catch { }
        }
    }

    private static bool IsQueueHeading(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return true;
        return text.Equals("Playing Next", StringComparison.OrdinalIgnoreCase)
            || text.Equals("Up Next", StringComparison.OrdinalIgnoreCase)
            || text.Equals("Autoplay", StringComparison.OrdinalIgnoreCase)
            || text.Equals("Continue Playing", StringComparison.OrdinalIgnoreCase)
            || text.Equals("Now Playing", StringComparison.OrdinalIgnoreCase)
            || text.Equals("Manually Added", StringComparison.OrdinalIgnoreCase)
            || text.Equals("History", StringComparison.OrdinalIgnoreCase)
            || text.Equals("Clear", StringComparison.OrdinalIgnoreCase);
    }

    private static bool LooksLikeDuration(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return false;
        var parts = text.Trim().Split(':');
        if (parts.Length < 2) return false;
        foreach (var part in parts)
            if (!int.TryParse(part, out _)) return false;
        return true;
    }

    private string? _peekSignature;

    // Quiet check for songs queued on the PC: only looks while Apple Music's window is already
    // visible with its queue open, and never toggles, scrolls or focuses anything.
    public bool PeekQueueChanged()
    {
        if (ForegroundIsFullscreen() || !Monitor.TryEnter(_queueReadGate)) return false;
        try
        {
            var window = _window;
            if (window is null || IsWindowHidden()) { _peekSignature = null; return false; }
            var list = ById("PlayQueueListView", window);
            if (list is null) { _peekSignature = null; return false; }

            var rows = list.FindAll(TreeScope.Children, Condition.TrueCondition);
            var sb = new StringBuilder();
            sb.Append(rows.Count).Append('#');
            var look = Math.Min(rows.Count, 6);
            var textCondition = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text);
            for (var i = 0; i < look; i++)
            {
                foreach (AutomationElement text in rows[i].FindAll(TreeScope.Descendants, textCondition))
                    sb.Append(text.Current.Name).Append('|');
                sb.Append('\n');
            }

            var signature = sb.ToString();
            var changed = _peekSignature is not null && _peekSignature != signature;
            _peekSignature = signature;
            if (changed) InvalidateAppleQueue();
            return changed;
        }
        catch
        {
            _peekSignature = null;
            return false;
        }
        finally
        {
            Monitor.Exit(_queueReadGate);
        }
    }

    // songMovedOn: the only news is that a different song is playing, which a game-time
    // read can often work out from the saved queue without touching the window.
    public void InvalidateAppleQueue(bool songMovedOn = false)
    {
        _queueCacheAt = DateTime.MinValue;
        if (!songMovedOn) _queueStale = true;
    }

    public List<QueueItemDto> PeekAppleQueue() => _queueCache.ToList();

    public bool AddToAppleQueue(TrackDto track, bool playNext)
    {
        var label = playNext ? "Play Next" : "Play Last";
        if (AppleMusicPid != 0 && IsOutOfSight())
        {
            var sw = Stopwatch.StartNew();
            if (QuietSearchAndClick(track, label))
            {
                Log.Info($"queue: quiet route done in {sw.ElapsedMilliseconds} ms for '{track.Title}'");
                return true;
            }
            // The user wants this fully out of sight: no falling back to opening the window
            // (that fallback pops Apple Music onto the screen). The caller keeps
            // the song in the remote's own queue instead.
            Log.Warn($"queue: quiet route failed after {sw.ElapsedMilliseconds} ms ({LastError ?? "no error"}); not opening the window");
            return false;
        }
        return SearchAndClick(track, label);
    }

    // True while a quiet route runs: rows are never scrolled, right-clicked or sent keys,
    // since all of those reach the user's foreground app or move their pointer.
    private bool _quiet;

    // Same idea as QuietPlaylist: window parked off-screen without focus, the search box
    // filled and submitted through accessibility commands (no typing, no Enter key), the
    // song row's own More menu opened and its Play Next / Add to Queue item pressed.
    private bool QuietSearchAndClick(TrackDto track, string label)
    {
        lock (_queueReadGate)
        {
            var foregroundBefore = GetForegroundWindow();
            var musicWindow = FindWindowHandle();
            GetWindowThreadProcessId(musicWindow, out var musicPid);
            var focusGuard = foregroundBefore != musicWindow ? StartActiveFocusGuard(foregroundBefore, (int)musicPid) : null;
            var watchdogPaused = TryTrayCommand("--pause-watchdog", "pause watchdog");
            if (watchdogPaused) Thread.Sleep(150);
            var shown = ShowSilently();
            _quiet = true;
            try
            {
                if (!shown) { LastError = "could not show the window off-screen"; return false; }
                _window = null;
                var window = Window(false);
                ForceForeground(foregroundBefore);
                if (window is null) { LastError = "window not found"; return false; }

                var search = FindSearchBox(window);
                if (search is null) { LastError = "search box not found (quiet)"; return false; }
                if (!search.TryGetCurrentPattern(ValuePattern.Pattern, out var valuePattern)) { LastError = "search box not editable (quiet)"; return false; }
                ((ValuePattern)valuePattern).SetValue($"{track.Title} {track.Artist}".Trim());
                Thread.Sleep(150);
                if (!SubmitSearchQuietly(window, search)) { LastError = "no search button to press (quiet)"; return false; }

                if (TryRowsUntil(window, track, label, 7)) return true;
                LastError = "no matching row with a queue menu (quiet)";
                return false;
            }
            catch (Exception ex)
            {
                LastError = ex.Message;
                return false;
            }
            finally
            {
                _quiet = false;
                focusGuard?.Cancel();
                focusGuard?.Dispose();
                if (shown)
                {
                    _window = null;
                    HideSilently();
                    RestoreForeground(foregroundBefore);
                }
                if (watchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
                if (GetForegroundWindow() != foregroundBefore) ForceForeground(foregroundBefore);
            }
        }
    }

    // WinUI's search box has its own query button (the magnifier). Pressing it submits the
    // search the same way Enter does, without a key press reaching any app.
    private static bool SubmitSearchQuietly(AutomationElement window, AutomationElement search)
    {
        var scopes = new List<AutomationElement> { search };
        try
        {
            var parent = TreeWalker.ControlViewWalker.GetParent(search);
            if (parent is not null) scopes.Add(parent);
        }
        catch { }
        foreach (var scope in scopes)
        {
            try
            {
                var query = scope.FindFirst(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.AutomationIdProperty, "QueryButton"));
                if (query is not null && InvokeQuietly(query)) { Log.Info("search: submitted with the query button"); return true; }
            }
            catch { }
        }
        // Some builds name the magnifier instead of giving it an id.
        try
        {
            foreach (AutomationElement button in search.FindAll(TreeScope.Descendants,
                         new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button)))
            {
                var name = button.Current.Name ?? "";
                if (name.Equals("Search", StringComparison.OrdinalIgnoreCase) || name.Equals("Submit", StringComparison.OrdinalIgnoreCase))
                {
                    if (InvokeQuietly(button)) { Log.Info("search: submitted with the '" + name + "' button"); return true; }
                }
            }
        }
        catch { }

        // Apple Music's box has no such button. Post Enter straight into Apple
        // Music's own window: a posted message goes to that window only, never to the app the
        // user is in. Only when the search box itself has focus, so Enter cannot land on
        // anything else in Apple Music (a focused song row would start playing).
        try
        {
            if (!search.Current.HasKeyboardFocus)
            {
                // Filling the box already makes Apple Music grab the foreground for a moment (the
                // focus guard hands it back), so focusing the box adds no new flicker.
                try { search.SetFocus(); } catch { }
                for (var i = 0; i < 10 && !search.Current.HasKeyboardFocus; i++) Thread.Sleep(30);
            }
            if (!search.Current.HasKeyboardFocus)
            {
                Log.Warn("search: box does not have focus, not posting Enter");
                return false;
            }
            var main = new IntPtr(window.Current.NativeWindowHandle);
            var targets = new List<IntPtr> { main };
            EnumChildWindows(main, (child, _) => { targets.Add(child); return true; }, IntPtr.Zero);
            foreach (var hwnd in targets)
            {
                PostMessage(hwnd, 0x0100, new IntPtr(0x0D), new IntPtr(0x001C0001)); // WM_KEYDOWN Enter
                PostMessage(hwnd, 0x0101, new IntPtr(0x0D), unchecked((IntPtr)0xC01C0001)); // WM_KEYUP Enter
            }
            Log.Info($"search: posted Enter to Apple Music's window ({targets.Count} handles)");
            return true;
        }
        catch (Exception ex)
        {
            Log.Warn("search: posting Enter failed: " + ex.Message);
        }
        return false;
    }

    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    private delegate bool ChildProc(IntPtr hwnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr parent, ChildProc callback, IntPtr lParam);

    public bool PlayInAppleMusic(TrackDto track) => SearchAndClick(track, "Play");

    public bool RemoveFromAppleQueue(TrackDto track)
    {
        if (AppleMusicPid != 0 && IsOutOfSight())
        {
            var sw = Stopwatch.StartNew();
            if (QuietRemove(track))
            {
                Log.Info($"remove: quiet route done in {sw.ElapsedMilliseconds} ms for '{track.Title}'");
                return true;
            }
            // Same rule as quiet adds: never pop the window open as a fallback.
            Log.Warn($"remove: quiet route failed after {sw.ElapsedMilliseconds} ms ({LastError ?? "no error"}); not opening the window");
            return false;
        }
        return RemoveLoud(track);
    }

    private static readonly string[] RemoveLabels = { "Remove from Playing Next", "Remove from Queue", "Remove" };

    // Window parked off-screen without focus (like QuietSearchAndClick), the queue row's
    // own More menu opened through accessibility and its Remove item pressed. No clicks,
    // no keys, no scrolling.
    private bool QuietRemove(TrackDto track)
    {
        lock (_queueReadGate)
        {
            var foregroundBefore = GetForegroundWindow();
            var musicWindow = FindWindowHandle();
            GetWindowThreadProcessId(musicWindow, out var musicPid);
            var focusGuard = foregroundBefore != musicWindow ? StartActiveFocusGuard(foregroundBefore, (int)musicPid) : null;
            var watchdogPaused = TryTrayCommand("--pause-watchdog", "pause watchdog");
            if (watchdogPaused) Thread.Sleep(150);
            var shown = ShowSilently();
            var panelOpened = false;
            try
            {
                if (!shown) { LastError = "could not show the window off-screen"; return false; }
                _window = null;
                var window = Window(false);
                ForceForeground(foregroundBefore);
                if (window is null) { LastError = "window not found"; return false; }

                if (!QueuePanelOpen())
                {
                    EnsureQueuePanel(true, foregroundBefore);
                    panelOpened = true;
                    Thread.Sleep(300);
                }

                AutomationElement? target = null;
                for (var attempt = 0; attempt < 3 && target is null; attempt++)
                {
                    if (attempt > 0) Thread.Sleep(300);
                    // Play Next songs sit in their own "manual" list above the main one.
                    foreach (var id in new[] { "PlayQueueListViewManual", "PlayQueueListView" })
                    {
                        var list = ById(id, window);
                        if (list is null) continue;
                        target = FindQueueRow(list, track);
                        if (target is not null) break;
                    }
                }
                if (target is null) { LastError = "queue item not found (quiet)"; return false; }

                var more = target.FindFirst(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.NameProperty, "More"));
                var viaKey = false;
                if (more is not null)
                {
                    if (!InvokeQuietly(more)) { LastError = "More button would not press (quiet)"; return false; }
                }
                else
                {
                    // Queue rows only grow their More button under a hovering mouse.
                    // Focus the row instead and post the context-menu key to Apple Music's own
                    // window, the same way the quiet search posts Enter: nothing reaches the
                    // user's app and the pointer never moves.
                    try { target.SetFocus(); } catch { }
                    for (var i = 0; i < 10 && !target.Current.HasKeyboardFocus; i++) Thread.Sleep(30);
                    if (!target.Current.HasKeyboardFocus)
                    {
                        LogRowParts(target);
                        LastError = "queue row would not take focus (quiet)";
                        return false;
                    }
                    PostKeyToMusic(window, 0x5D, 0x5D, true); // VK_APPS
                    viaKey = true;
                }
                Thread.Sleep(450);

                var removed = RemoveLabels.Any(ClickMenu);
                if (!removed)
                {
                    // Close the unused menu; a posted Escape only reaches Apple Music.
                    if (viaKey) PostKeyToMusic(window, 0x1B, 0x01, false);
                    else InvokeQuietly(more!);
                    if (viaKey) LastError = "menu key opened no Remove item (quiet)";
                }
                else InvalidateAppleQueue();
                return removed;
            }
            catch (Exception ex)
            {
                LastError = ex.Message;
                return false;
            }
            finally
            {
                if (panelOpened) EnsureQueuePanel(false, foregroundBefore);
                focusGuard?.Cancel();
                focusGuard?.Dispose();
                if (shown)
                {
                    _window = null;
                    HideSilently();
                    RestoreForeground(foregroundBefore);
                }
                if (watchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
                if (GetForegroundWindow() != foregroundBefore) ForceForeground(foregroundBefore);
            }
        }
    }

    // Posts one key press to Apple Music's main window and its child windows only.
    private static void PostKeyToMusic(AutomationElement window, int vk, int scan, bool extended)
    {
        var main = new IntPtr(window.Current.NativeWindowHandle);
        var targets = new List<IntPtr> { main };
        EnumChildWindows(main, (child, _) => { targets.Add(child); return true; }, IntPtr.Zero);
        long down = 1 | ((long)scan << 16) | (extended ? 1L << 24 : 0);
        long up = down | (1L << 30) | (1L << 31);
        foreach (var hwnd in targets)
        {
            PostMessage(hwnd, 0x0100, new IntPtr(vk), new IntPtr(down));
            PostMessage(hwnd, 0x0101, new IntPtr(vk), unchecked((IntPtr)up));
        }
        Log.Info($"posted key 0x{vk:X2} to Apple Music ({targets.Count} handles)");
    }

    private static void LogRowParts(AutomationElement row)
    {
        try
        {
            var parts = new List<string>();
            foreach (AutomationElement e in row.FindAll(TreeScope.Descendants, Condition.TrueCondition))
            {
                if (parts.Count >= 20) break;
                parts.Add($"{e.Current.ControlType.ProgrammaticName.Replace("ControlType.", "")}:'{e.Current.Name}'#{e.Current.AutomationId}");
            }
            Log.Info("queue row parts: " + string.Join(" | ", parts));
        }
        catch { }
    }

    private bool RemoveLoud(TrackDto track)
    {
        var wasHidden = IsWindowHidden();
        var trayUsed = wasHidden && TryTrayToggle();
        if (trayUsed)
        {
            WaitForWindowState(false);
            _window = null;
            Window(false);
        }

        try
        {
            return RemoveFromAppleQueueCore(track);
        }
        finally
        {
            if (trayUsed)
            {
                TryTrayToggle();
                WaitForWindowState(true);
            }
            else if (wasHidden)
            {
                var handle = FindWindowHandle();
                if (handle != IntPtr.Zero) ShowWindow(handle, 0);
            }
        }
    }

    private static AutomationElement? FindQueueRow(AutomationElement list, TrackDto track)
    {
        try
        {
            var items = list.FindAll(TreeScope.Children, Condition.TrueCondition);
            foreach (AutomationElement item in items)
            {
                try
                {
                    var parts = new List<string>();
                    var texts = item.FindAll(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text));
                    foreach (AutomationElement text in texts)
                    {
                        var name = text.Current.Name;
                        if (!string.IsNullOrWhiteSpace(name)) parts.Add(name.Trim());
                    }
                    if (parts.Count == 0) continue;
                    if (!string.Equals(parts[0], track.Title.Trim(), StringComparison.OrdinalIgnoreCase)) continue;
                    if (!string.IsNullOrWhiteSpace(track.Artist) && parts.Count > 1 &&
                        !parts[1].Contains(track.Artist, StringComparison.OrdinalIgnoreCase)) continue;
                    return item;
                }
                catch { }
            }
        }
        catch { }
        return null;
    }

    private bool RemoveFromAppleQueueCore(TrackDto track)
    {
        try
        {
            if (AppleMusicPid == 0) return false;
            var window = Window();
            if (window is null) return false;
            EnsureQueuePanel(true);
            var manual = ById("PlayQueueListViewManual", window);
            var list = ById("PlayQueueListView", window);
            if (list is null && manual is null) return false;

            var target = (manual is null ? null : FindQueueRow(manual, track))
                ?? (list is null ? null : FindQueueRow(list, track));

            if (target is null)
            {
                LastError = "queue item not found";
                if (_queuePanelOpenedByUs) EnsureQueuePanel(false);
                return false;
            }

            var more = target.FindFirst(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.NameProperty, "More"));
            if (more is not null)
            {
                if (!Invoke(more)) return false;
            }
            else
            {
                if (!RightClick(target)) return false;
            }
            Thread.Sleep(700);

            var removed = ClickMenu("Remove from Queue")
                || ClickMenu("Remove from Playing Next")
                || ClickMenu("Remove");

            Thread.Sleep(400);
            if (_queuePanelOpenedByUs) EnsureQueuePanel(false);
            InvalidateAppleQueue();
            return removed;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("remove from queue failed: " + ex.Message);
            return false;
        }
    }

    // Set by the quiet route: whether shuffle was confirmed on while the window was still
    // reachable, so the caller does not reopen the window just to check it. Null = unknown.
    public bool? LastShuffleOn { get; private set; }

    /// <summary>True after PlayPlaylist tried every route and none could open the playlist page.</summary>
    public bool PlaylistPathsExhausted { get; private set; }

    public bool PlayPlaylist(string name)
    {
        LastShuffleOn = null;
        PlaylistPathsExhausted = false;
        if (AppleMusicPid != 0 && IsOutOfSight())
        {
            var sw = Stopwatch.StartNew();
            if (QuietPlaylist(name))
            {
                Log.Info($"playPlaylist: quiet route done in {sw.ElapsedMilliseconds} ms, shuffle={LastShuffleOn}");
                return true;
            }
            // In a fullscreen game the window route would steal focus; better to report failure.
            if (ForegroundIsFullscreen())
            {
                Log.Warn($"playPlaylist: quiet route failed ({LastError ?? "no error"}) during a fullscreen app; not using the window");
                return false;
            }
            Log.Warn($"playPlaylist: quiet route failed after {sw.ElapsedMilliseconds} ms ({LastError ?? "no error"}), using the window");
        }
        return LoudPlaylist(name);
    }

    // Apple Music stays in the tray: its window is shown parked off-screen without focus (as
    // seeks and queue reads do), the playlist row and the page's Shuffle button are pressed
    // through accessibility commands rather than the mouse, and the window is hidden again.
    private bool QuietPlaylist(string name)
    {
        lock (_queueReadGate)
        {
            var foregroundBefore = GetForegroundWindow();
            var musicWindow = FindWindowHandle();
            GetWindowThreadProcessId(musicWindow, out var musicPid);
            var focusGuard = foregroundBefore != musicWindow ? StartActiveFocusGuard(foregroundBefore, (int)musicPid) : null;
            var watchdogPaused = TryTrayCommand("--pause-watchdog", "pause watchdog");
            if (watchdogPaused) Thread.Sleep(150);
            var shown = ShowSilently();
            try
            {
                if (!shown) { LastError = "could not show the window off-screen"; return false; }
                _window = null;
                var window = Window(false);
                ForceForeground(foregroundBefore);
                if (window is null) { LastError = "window not found"; return false; }

                AutomationElement? target = null;
                var findBy = DateTime.UtcNow.AddSeconds(2);
                while (target is null && DateTime.UtcNow < findBy)
                {
                    target = FindSidebarPlaylist(window, name);
                    if (target is null) Thread.Sleep(80);
                }
                target ??= FindSidebarPlaylistScrolled(window, name);
                if (target is null) { LastError = "playlist not found"; return false; }

                if (!SelectQuietly(target)) { LastError = "sidebar row would not select"; return false; }
                var ready = false;
                var deadline = DateTime.UtcNow.AddSeconds(4);
                while (DateTime.UtcNow < deadline)
                {
                    if (PageReady(window, target, name, allowOffscreen: true)) { ready = true; break; }
                    Thread.Sleep(80);
                }
                if (!ready) { LastError = "playlist page not ready (quiet)"; return false; }

                // Shuffle already on: press Play, because the page's Shuffle can toggle it off.
                var label = ShuffleState(false) == ShuffleMode.On ? "Play" : "Shuffle";
                var button = FindPageButton(window, label, allowOffscreen: true)
                    ?? FindPageButton(window, label == "Play" ? "Shuffle" : "Play", allowOffscreen: true);
                if (button is null) { LastError = "playlist page buttons not found (quiet)"; return false; }
                if (!InvokeQuietly(button)) { LastError = "page button would not press"; return false; }

                // Settle shuffle while the controls are still reachable.
                var shuffleBy = DateTime.UtcNow.AddSeconds(1.5);
                var toggled = false;
                while (DateTime.UtcNow < shuffleBy)
                {
                    var state = ShuffleState(false);
                    if (state == ShuffleMode.On) { LastShuffleOn = true; break; }
                    if (state == ShuffleMode.Off && !toggled && DateTime.UtcNow > shuffleBy.AddSeconds(-0.9))
                    {
                        var shuffleButton = ById("ShuffleButton");
                        if (shuffleButton is not null && InvokeQuietly(shuffleButton)) toggled = true;
                    }
                    Thread.Sleep(100);
                }
                LastShuffleOn ??= ShuffleState(false) == ShuffleMode.On;
                InvalidateAppleQueue();
                return true;
            }
            catch (Exception ex)
            {
                LastError = ex.Message;
                return false;
            }
            finally
            {
                focusGuard?.Cancel();
                focusGuard?.Dispose();
                if (shown)
                {
                    _window = null;
                    HideSilently();
                    RestoreForeground(foregroundBefore);
                }
                if (watchdogPaused) TryTrayCommand("--resume-watchdog", "resume watchdog");
                if (GetForegroundWindow() != foregroundBefore) ForceForeground(foregroundBefore);
            }
        }
    }

    // Accessibility presses only: never fall back to a mouse click, which would aim at a
    // window parked off-screen and move the user's pointer.
    private static bool SelectQuietly(AutomationElement element)
    {
        try
        {
            if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var select)) { ((SelectionItemPattern)select).Select(); return true; }
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke)) { ((InvokePattern)invoke).Invoke(); return true; }
        }
        catch { }
        return false;
    }

    private static bool InvokeQuietly(AutomationElement element)
    {
        try
        {
            if (element.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke)) { ((InvokePattern)invoke).Invoke(); return true; }
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out var toggle)) { ((TogglePattern)toggle).Toggle(); return true; }
        }
        catch { }
        return false;
    }

    private bool LoudPlaylist(string name)
    {
        try
        {
            if (AppleMusicPid == 0 && !LaunchApp()) return false;
            var window = Window();
            if (window is null)
            {
                Log.Warn("playPlaylist: window not found");
                return false;
            }
            Focus();

            var target = FindSidebarPlaylist(window, name);
            if (target is null) target = FindSidebarPlaylistScrolled(window, name);
            if (target is null)
            {
                LastError = "playlist not found";
                Log.Warn("playPlaylist: sidebar row not found for '" + name + "'");
                return false;
            }

            Log.Info("playPlaylist: clicking sidebar row");
            ClickCenter(target);

            var deadline = DateTime.UtcNow.AddSeconds(4);
            var ready = false;
            while (DateTime.UtcNow < deadline)
            {
                if (PageReady(window, target, name)) { ready = true; break; }
                Thread.Sleep(250);
            }

            if (!ready)
            {
                // A single click can select the row without navigating; a double click opens the page.
                // WinUI recycles sidebar rows, so re-find before clicking again.
                target = FindSidebarPlaylist(window, name) ?? target;
                ClickCenter(target);
                Thread.Sleep(160);
                ClickCenter(target);
                Thread.Sleep(160);
                deadline = DateTime.UtcNow.AddSeconds(4);
                while (DateTime.UtcNow < deadline)
                {
                    if (PageReady(window, target, name)) { ready = true; break; }
                    Thread.Sleep(250);
                }
            }

            if (!ready)
            {
                // Last resort: the sidebar context menu also exposes Shuffle/Play for DBID rows.
                Log.Info("playPlaylist: page not detected, trying sidebar context menu");
                RightClick(target);
                Thread.Sleep(700);
                if (ClickMenu("Shuffle") || ClickMenu("Play"))
                {
                    InvalidateAppleQueue();
                    Log.Info("playPlaylist: started via context menu fallback");
                    return true;
                }
                LastError = "playlist page not ready";
                PlaylistPathsExhausted = true;
                Log.Warn("playPlaylist: could not start, all paths exhausted; last error: " + LastError);
                return false;
            }
            Log.Info("playPlaylist: page ready, navigation verified");

            // Shuffle already On: click Play, because the page Shuffle button can toggle it back off.
            var shuffleNow = ShuffleState(false);
            var preferred = shuffleNow == ShuffleMode.On ? "Play" : "Shuffle";
            var fallback = shuffleNow == ShuffleMode.On ? "Shuffle" : "Play";
            var label = preferred;
            AutomationElement? button = FindPageButton(window, label);
            if (button is null)
            {
                label = fallback;
                button = FindPageButton(window, label);
            }

            if (button is null)
            {
                RightClick(target);
                Thread.Sleep(700);
                if (ClickMenu("Shuffle") || ClickMenu("Play"))
                {
                    InvalidateAppleQueue();
                    Log.Info("playPlaylist: started via context menu fallback");
                    return true;
                }
                LastError = "playlist page buttons not found";
                Log.Warn("playPlaylist: page button not found; last error: " + LastError);
                return false;
            }

            // WinUI elements go stale quickly; always re-find right before use.
            var acted = Invoke(button);
            if (!acted)
            {
                label = preferred;
                button = FindPageButton(window, label);
                if (button is not null) acted = Invoke(button);
            }
            Log.Info("playPlaylist: invoked " + label + " result=" + acted);

            InvalidateAppleQueue();
            Log.Info("playPlaylist: done, acted=" + acted);
            return acted;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("play playlist failed: " + ex.Message);
            return false;
        }
    }

    private static AutomationElement? FindSidebarPlaylistScrolled(AutomationElement window, string name)
    {
        try
        {
            AutomationElement? pane = null;
            var panes = window.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Pane));
            foreach (AutomationElement candidate in panes)
            {
                try
                {
                    if (candidate.Current.AutomationId == "MenuItemsScrollViewer") { pane = candidate; break; }
                }
                catch { }
            }
            if (pane is null) return null;
            if (!pane.TryGetCurrentPattern(ScrollPattern.Pattern, out var pattern)) return null;
            var scroll = (ScrollPattern)pattern;
            if (!scroll.Current.VerticallyScrollable) return null;

            var scrolled = false;
            AutomationElement? found = null;
            for (var i = 0; i < 6; i++)
            {
                found = FindSidebarPlaylist(window, name);
                if (found is not null) break;
                try { scroll.Scroll(ScrollAmount.NoAmount, ScrollAmount.LargeIncrement); }
                catch { break; }
                scrolled = true;
                Thread.Sleep(250);
            }

            if (scrolled)
            {
                try { scroll.SetScrollPercent(ScrollPattern.NoScroll, 0); }
                catch { }
            }
            return found;
        }
        catch { return null; }
    }

    private static bool PageReady(AutomationElement window, AutomationElement row, string name, bool allowOffscreen = false)
    {
        // Every signal must hold; any UIA throw means the page is not ready yet.
        try
        {
            if (FindPageButton(window, "Shuffle", allowOffscreen) is null && FindPageButton(window, "Play", allowOffscreen) is null) return false;
        }
        catch { return false; }
        try
        {
            if (!row.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var sel)) return false;
            if (!((SelectionItemPattern)sel).Current.IsSelected) return false;
        }
        catch { return false; }
        try
        {
            // Same lookup ById does, done directly so this helper stays static.
            var title = window.FindFirst(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.AutomationIdProperty, "PageHeaderTitle"));
            if (title is not null)
            {
                var text = title.Current.Name;
                // The real app reports "" while the page settles; empty counts as pass.
                if (!string.IsNullOrWhiteSpace(text) &&
                    !string.Equals(text.Trim(), name.Trim(), StringComparison.OrdinalIgnoreCase))
                    return false;
            }
        }
        catch { return false; }
        return true;
    }

    private static AutomationElement? FindSidebarPlaylist(AutomationElement window, string name)
    {
        try
        {
            var items = window.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
            foreach (AutomationElement item in items)
            {
                try
                {
                    var id = item.Current.AutomationId ?? "";
                    if (!id.StartsWith("DBID:", StringComparison.Ordinal)) continue;
                    if (!string.Equals((item.Current.Name ?? "").Trim(), name.Trim(), StringComparison.OrdinalIgnoreCase)) continue;
                    return item;
                }
                catch { }
            }
        }
        catch { }
        return null;
    }

    // allowOffscreen: on a window parked off-screen every button reports IsOffscreen, so
    // the quiet route cannot use that to skip buttons of pages no longer shown.
    private static AutomationElement? FindPageButton(AutomationElement window, string label, bool allowOffscreen = false)
    {
        try
        {
            var buttons = window.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
            foreach (AutomationElement button in buttons)
            {
                try
                {
                    if (!allowOffscreen && button.Current.IsOffscreen) continue;
                    if (!string.Equals((button.Current.Name ?? "").Trim(), label, StringComparison.OrdinalIgnoreCase)) continue;
                    // The transport bar has its own Play/Shuffle buttons; the playlist page has the ones we want.
                    if (HasAncestorId(button, "TransportBar")) continue;
                    return button;
                }
                catch { }
            }
        }
        catch { }
        return null;
    }

    private static bool HasAncestorId(AutomationElement element, string automationId)
    {
        try
        {
            var walker = TreeWalker.ControlViewWalker;
            var parent = walker.GetParent(element);
            var depth = 0;
            while (parent is not null && depth++ < 10)
            {
                if (string.Equals(parent.Current.AutomationId, automationId, StringComparison.Ordinal)) return true;
                parent = walker.GetParent(parent);
            }
        }
        catch { }
        return false;
    }

    private bool SearchAndClick(TrackDto track, string label)
    {
        try
        {
            if (AppleMusicPid == 0 && !LaunchApp()) return false;
            var window = Window();
            if (window is null) return false;

            Focus();

            // The catalog link opens the song's own album page, so the row is right there with
            // no search ranking in the way. Search is the fallback for tracks without a link.
            if (OpenSongLink(track))
            {
                Thread.Sleep(1200);
                window = Window() ?? window;
                if (TryRowsUntil(window, track, label, 6))
                {
                    Log.Info("queue: '" + track.Title + "' done from its link");
                    return true;
                }
                Log.Info("queue: link page had no usable row for '" + track.Title + "', searching");
                window = Window() ?? window;
                Focus();
            }

            var search = FindSearchBox(window);
            if (search is null) return false;
            if (!search.TryGetCurrentPattern(ValuePattern.Pattern, out var valuePattern)) return false;
            ((ValuePattern)valuePattern).SetValue($"{track.Title} {track.Artist}".Trim());
            search.SetFocus();
            Thread.Sleep(350);
            if (!BelongsToProcess(GetForegroundWindow(), AppleMusicPid))
            {
                // Enter goes to the foreground window, which could be a half-typed message.
                LastError = "Apple Music did not take focus";
                Log.Warn("search: " + LastError + ", not pressing Enter");
                return false;
            }
            SendEnter();
            Thread.Sleep(900);

            if (TryRowsUntil(window, track, label, 8)) return true;
            LastError = "no matching row with a queue menu";
            return false;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("apple music action failed: " + ex.Message);
            return false;
        }
    }

    private bool TryRowsUntil(AutomationElement window, TrackDto track, string label, int seconds)
    {
        var deadline = DateTime.UtcNow.AddSeconds(seconds);
        var skipped = new HashSet<string>();
        while (DateTime.UtcNow < deadline)
        {
            foreach (var candidate in FindSongRows(window, track))
            {
                string key;
                try { key = candidate.Current.Name + "|" + candidate.Current.BoundingRectangle; } catch { continue; }
                // A row whose menu named another song is not opened again.
                if (skipped.Contains(key)) continue;
                var result = TryRow(candidate, label, track.Title);
                if (result == RowResult.Done) return true;
                if (result == RowResult.WrongSong) skipped.Add(key);
            }
            Thread.Sleep(500);
        }
        return false;
    }

    // Opens the song's music.apple.com page inside Apple Music. It only navigates; it never plays.
    private bool OpenSongLink(TrackDto track)
    {
        var url = Launcher.AppleUri(track.Url);
        return url is not null && Launcher.OpenUrl(url.AbsoluteUri, appOnly: true);
    }

    private static AutomationElement? FindSearchBox(AutomationElement window)
    {
        var edits = window.FindAll(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit));
        foreach (AutomationElement edit in edits)
        {
            if (string.Equals(edit.Current.Name, "Search", StringComparison.OrdinalIgnoreCase)) return edit;
        }
        return null;
    }

    private List<AutomationElement> FindSongRows(AutomationElement window, TrackDto track)
    {
        var rows = new List<(int Score, AutomationElement Element, bool ByArtist)>();
        var firstArtist = (track.Artist ?? "").Split(new[] { " — ", ",", " & ", " feat" }, StringSplitOptions.None)[0].Trim();
        var items = window.FindAll(TreeScope.Descendants,
            new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));

        foreach (AutomationElement item in items)
        {
            string name;
            try { name = item.Current.Name ?? ""; } catch { continue; }
            if (name.Length == 0) continue;
            if (!name.Contains(track.Title, StringComparison.OrdinalIgnoreCase)) continue;

            var score = 10;
            var byArtist = firstArtist.Length > 0 && name.Contains(firstArtist, StringComparison.OrdinalIgnoreCase);
            if (byArtist) score += 5;
            if (name.Contains("Song", StringComparison.OrdinalIgnoreCase)) score += 2;
            if (name.Contains("Track ", StringComparison.OrdinalIgnoreCase)) score += 3;
            if (name.Contains("Album", StringComparison.OrdinalIgnoreCase)) score -= 2;
            if (name.Contains("Artist", StringComparison.OrdinalIgnoreCase)) score -= 5;
            rows.Add((score, item, byArtist));
        }

        // When some rows name the artist, the others are the same title by somebody else.
        if (rows.Any(r => r.ByArtist)) rows.RemoveAll(r => !r.ByArtist);
        return rows.OrderByDescending(r => r.Score).Select(r => r.Element).ToList();
    }

    private enum RowResult { Done, WrongSong, Failed }

    private RowResult TryRow(AutomationElement row, string label, string? expectTitle = null)
    {
        try
        {
            // On a window parked off-screen every row reports IsOffscreen, and scrolling has
            // made Apple Music grab the foreground before, so the quiet route never scrolls.
            if (!_quiet && row.Current.IsOffscreen && row.TryGetCurrentPattern(ScrollItemPattern.Pattern, out var scroll))
            {
                ((ScrollItemPattern)scroll).ScrollIntoView();
                Thread.Sleep(350);
            }

            var more = row.FindFirst(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.NameProperty, "More"));

            if (more is not null)
            {
                if (!(_quiet ? InvokeQuietly(more) : Invoke(more))) return RowResult.Failed;
            }
            else
            {
                // A right-click moves the user's pointer; the quiet route skips such rows.
                if (_quiet) return RowResult.Failed;
                if (!RightClick(row)) return RowResult.Failed;
            }

            Thread.Sleep(_quiet ? 450 : 700);
            var result = ClickMenu(label, expectTitle);
            // Close a menu that was opened but not used, so the next row starts clean. Quietly,
            // pressing More again closes it; an Escape key press would go to the user's app.
            if (result != RowResult.Done)
            {
                if (_quiet) { if (more is not null) InvokeQuietly(more); }
                else SendKey(0x1B);
            }
            return result;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            return RowResult.Failed;
        }
    }

    private static string NormTitle(string text)
    {
        var t = text.Trim().Replace('’', '\'').Replace('‘', '\'').ToLowerInvariant();
        // "(feat. X)" is shown inconsistently between the catalog and the app.
        t = System.Text.RegularExpressions.Regex.Replace(t, @"\s*[\(\[](feat\.?|ft\.?|with) [^\)\]]*[\)\]]", "");
        return System.Text.RegularExpressions.Regex.Replace(t, @"\s+", " ");
    }

    private bool ClickMenu(string label) => ClickMenu(label, null) == RowResult.Done;

    private RowResult ClickMenu(string label, string? expectTitle)
    {
        bool Match(string name)
        {
            if (string.IsNullOrWhiteSpace(name)) return false;
            // Apple Music renamed "Play Last" to "Add to Queue"; accept either.
            if (label == "Play Last")
                return string.Equals(name, "Play Last", StringComparison.OrdinalIgnoreCase) ||
                       string.Equals(name, "Add to Queue", StringComparison.OrdinalIgnoreCase);
            // "Play “Last Christmas”" is the play item of a song whose own name holds one of the words below.
            if (label == "Play" && name.StartsWith("Play \u201c", StringComparison.Ordinal) && name.EndsWith("\u201d", StringComparison.Ordinal))
                return true;
            if (label == "Play")
                return name.StartsWith("Play", StringComparison.OrdinalIgnoreCase) &&
                       !name.Contains("Next", StringComparison.OrdinalIgnoreCase) &&
                       !name.Contains("Last", StringComparison.OrdinalIgnoreCase) &&
                       !name.Contains("Shuffle", StringComparison.OrdinalIgnoreCase);
            return string.Equals(name, label, StringComparison.OrdinalIgnoreCase);
        }

        var root = AutomationElement.RootElement;
        var pid = AppleMusicPid;
        var seenNames = new List<string>();
        var menuItems = new List<(string Name, AutomationElement Element)>();
        void Collect(AutomationElement? scope)
        {
            if (scope is null) return;
            var items = scope.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem));
            foreach (AutomationElement item in items)
            {
                string name;
                try { name = item.Current.Name ?? ""; } catch { continue; }
                menuItems.Add((name, item));
                if (seenNames.Count < 12 && !string.IsNullOrWhiteSpace(name)) seenNames.Add(name);
            }
        }
        foreach (AutomationElement window in root.FindAll(TreeScope.Children, Condition.TrueCondition))
        {
            try { if (window.Current.ProcessId == pid) Collect(window); } catch { }
        }
        foreach (var handle in VisibleWindowsForPid(pid))
        {
            try { Collect(AutomationElement.FromHandle(handle)); } catch { }
        }

        // The menu names its song as Play “Title”. A different title means this row is a live
        // version, a cover or an album, so skip it rather than queue the wrong thing.
        if (!string.IsNullOrWhiteSpace(expectTitle))
        {
            foreach (var (name, _) in menuItems)
            {
                if (!name.StartsWith("Play \u201c", StringComparison.Ordinal) || !name.EndsWith("\u201d", StringComparison.Ordinal)) continue;
                var shown = name.Substring(6, name.Length - 7);
                if (NormTitle(shown) != NormTitle(expectTitle))
                {
                    Log.Info("menu: skipping '" + shown + "', want '" + expectTitle + "'");
                    return RowResult.WrongSong;
                }
                break;
            }
        }

        foreach (var (name, element) in menuItems)
        {
            if (Match(name)) return Invoke(element) ? RowResult.Done : RowResult.Failed;
        }
        Log.Warn("menu: no match for '" + label + "'; seen: " + string.Join(" | ", seenNames));
        return RowResult.Failed;
    }

    private static List<IntPtr> VisibleWindowsForPid(int pid)
    {
        var result = new List<IntPtr>();
        EnumWindows((h, _) =>
        {
            GetWindowThreadProcessId(h, out var windowPid);
            if (windowPid == (uint)pid && IsWindowVisible(h)) result.Add(h);
            return true;
        }, IntPtr.Zero);
        return result;
    }

    private static double ParseDuration(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return 0;
        var parts = text.Trim().Split(':');
        var seconds = 0.0;
        foreach (var part in parts)
        {
            if (!int.TryParse(part, out var value)) return 0;
            seconds = seconds * 60 + value;
        }
        return seconds;
    }

    private static void SendKey(byte key)
    {
        keybd_event(key, 0, 0, IntPtr.Zero);
        Thread.Sleep(30);
        keybd_event(key, 0, 0x0002, IntPtr.Zero);
    }

    private void SendEnter()
    {
        keybd_event(0x0D, 0, 0, IntPtr.Zero);
        Thread.Sleep(40);
        keybd_event(0x0D, 0, 0x0002, IntPtr.Zero);
    }

    public string DumpSummary()
    {
        var sb = new StringBuilder();
        var h = FindWindowHandle();
        sb.AppendLine($"window handle: {h} hidden={IsWindowHidden()}");
        var window = Window();
        if (window is null) return sb.AppendLine("no window").ToString();
        sb.AppendLine($"window: {window.Current.Name} pid={window.Current.ProcessId}");
        sb.AppendLine("queue toggle: " + (ById("PlayQueueToggleButton")?.Current.Name ?? "missing"));
        sb.AppendLine("shuffle: " + ShuffleState());
        sb.AppendLine("repeat: " + RepeatState());
        var range = ScrubberRange();
        sb.AppendLine("scrubber: " + (range is null ? "missing" : $"min={range.Value.Min} max={range.Value.Max} value={range.Value.Value}"));
        var queue = ReadAppleQueue(true);
        sb.AppendLine($"apple queue items: {queue.Count}");
        foreach (var item in queue.Take(5))
            sb.AppendLine($"  {item.Track.Title} | {item.Track.Artist} | {item.Track.Album} | {item.Track.Duration:0}s");
        return sb.ToString();
    }

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int command);
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO
    {
        public uint cbSize;
        public uint dwTime;
    }
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool SetFocus(IntPtr hWnd);
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] private static extern void mouse_event(uint flags, uint dx, uint dy, uint data, IntPtr extra);
    [DllImport("user32.dll")] private static extern void keybd_event(byte virtualKey, byte scanCode, uint flags, IntPtr extra);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hWnd, out Rect rect);
    [DllImport("user32.dll")] private static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern int GetWindowLong(IntPtr hWnd, int index);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll")] private static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
    [DllImport("user32.dll")] private static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public int cbSize;
        public Rect rcMonitor;
        public Rect rcWork;
        public uint dwFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }
}
