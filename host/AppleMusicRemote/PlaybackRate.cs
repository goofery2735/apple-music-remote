using System.Globalization;
using System.Diagnostics;

namespace AppleMusicRemote;

// Integrate song time across speed changes without moving the current position.
// Keep recent segments so a delayed Windows timeline stamp uses its original speed.
internal sealed class PlaybackRateClock
{
    private readonly List<(DateTimeOffset At, double Seconds, double Rate)> _segments;
    public double Rate => _segments[^1].Rate;

    public PlaybackRateClock(DateTimeOffset origin) => _segments = new() { (origin, 0, 1) };

    public double At(DateTimeOffset at)
    {
        var segment = _segments[0];
        for (var i = _segments.Count - 1; i >= 0; i--)
            if (_segments[i].At <= at) { segment = _segments[i]; break; }
        return segment.Seconds + (at - segment.At).TotalSeconds * segment.Rate;
    }

    public bool SetRate(double rate, DateTimeOffset at)
    {
        rate = Normalize(rate);
        if (Math.Abs(rate - Rate) < 0.0000001) return false;
        _segments.Add((at, At(at), rate));
        if (_segments.Count > 128) _segments.RemoveRange(0, 64);
        return true;
    }

    public static double Normalize(double rate) => double.IsFinite(rate) && rate > 0 && rate <= 4 ? rate : 1;
}

// Optional companion: "Apple Music Labs" (a separate project, see apple-music-labs in the same
// GitHub account) can play Apple Music faster or slower ("nightcore" 1.25x, "daycore" 0.85x)
// from a DLL loaded into Apple Music's AMPLibraryAgent helper. Windows still reports normal
// speed, so the remote reads the speed Labs saved and runs its clock at that rate.
// Without Labs this finds nothing and the rate stays 1.
//
// The loaded Labs chain identifies its own installation folder. A saved setting
// alone must not change the remote clock when Labs is not active in Apple Music.
internal sealed class LabsPlaybackRate
{
    private readonly Func<string?> _findModePath;
    private DateTimeOffset _nextDiscovery;
    private string? _modePath;
    private double? _lastRate;
    // mode.txt only changes when the speed slider moves, so it is re-opened only when its
    // write time or size changed (one cheap file-attribute read instead of open + read).
    private (DateTime Written, long Length) _modeStamp;

    public LabsPlaybackRate() : this(FindLoadedModePath) { }
    internal LabsPlaybackRate(Func<string?> findModePath) => _findModePath = findModePath;

    public double Read(double reportedRate)
    {
        var now = DateTimeOffset.UtcNow;
        if (now >= _nextDiscovery)
        {
            string? path;
            try { path = _findModePath(); }
            catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException
                or NotSupportedException or UnauthorizedAccessException) { path = null; }
            // Found: re-checking is nearly free (one handle test). Not found: a process list
            // every 10 s is enough (Labs being switched on mid-run already waits up to 30 s).
            _nextDiscovery = now.AddSeconds(path is null ? 10 : 2);
            if (path != _modePath) { _lastRate = null; _modeStamp = default; }
            _modePath = path;
        }
        if (_modePath is null) return PlaybackRateClock.Normalize(reportedRate);
        try
        {
            var info = new FileInfo(_modePath);
            var stamp = info.Exists ? (info.LastWriteTimeUtc, info.Length) : default;
            if (_lastRate is { } known && stamp != default && stamp == _modeStamp) return known;
            _modeStamp = stamp;
            using var stream = new FileStream(_modePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(stream);
            var text = reader.ReadLine()?.Trim() ?? "";
            // The loader truncates then writes. Do not briefly restore 1x mid-write
            // (and look again next time: the stamp of an empty file is not trusted).
            if (text.Length == 0) { _modeStamp = default; return _lastRate ?? PlaybackRateClock.Normalize(reportedRate); }
            _lastRate = Parse(text);
            return _lastRate.Value;
        }
        catch (IOException) { _modeStamp = default; return _lastRate ?? PlaybackRateClock.Normalize(reportedRate); }
        catch (UnauthorizedAccessException) { return PlaybackRateClock.Normalize(reportedRate); }
    }

    internal static double Parse(string text)
    {
        text = text.Trim().ToLowerInvariant();
        // Labs saves its mode by name: nightcore plays 1.25x, daycore (or "slow") 0.85x.
        if (text.Contains("night")) return 1.25;
        if (text.Contains("day") || text.Contains("slow")) return 0.85;
        return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var rate)
            && double.IsFinite(rate) && rate >= 0.5 && rate <= 1.3 ? Math.Round(rate, 6) : 1;
    }

    // Listing Apple Music's ~220 loaded modules costs ~40 ms, too much to run every 2 s.
    // A full look happens when the helper process changes, and otherwise only
    // every 30 s while Labs is not found (it can be switched on later in the same run).
    // Once Labs is found, the helper process it lives in is kept open: while that process
    // is alive the answer cannot change, so no process list is taken at all (listing every
    // process on the PC every 2 s was most of the host's idle work).
    private static string ScanKey = "";
    private static string? ScanResult;
    private static long ScanAt;
    private static Process? ScanOwner;

    private static string? FindLoadedModePath()
    {
        if (ScanResult is not null && ScanOwner is not null)
        {
            try { if (!ScanOwner.HasExited) return ScanResult; }
            catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException) { }
            ScanOwner.Dispose();
            ScanOwner = null;
        }
        var agents = Process.GetProcessesByName("AMPLibraryAgent");
        Process? owner = null;
        try
        {
            var key = string.Join(",", agents.Select(p => p.Id).OrderBy(id => id));
            var now = Environment.TickCount64;
            if (ScanAt != 0 && key == ScanKey && (ScanResult is not null || now - ScanAt < 30_000)) return ScanResult;
            ScanKey = key;
            ScanAt = now;
            ScanResult = null;
            foreach (var process in agents)
            {
                try
                {
                    foreach (ProcessModule module in process.Modules)
                    {
                        if (!module.ModuleName.StartsWith("AppleMusicLabsChainProbe", StringComparison.OrdinalIgnoreCase)
                            || !module.ModuleName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)) continue;
                        var dist = Path.GetDirectoryName(module.FileName);
                        if (dist is not null && Path.GetDirectoryName(dist) is { } root)
                        {
                            owner = process;
                            return ScanResult = Path.Combine(root, "assets", "modes", "mode.txt");
                        }
                    }
                }
                catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or NotSupportedException) { }
            }
            return null;
        }
        finally
        {
            foreach (var process in agents) if (process != owner) process.Dispose();
            owner?.Refresh(); // drops the module list it no longer needs
            if (ScanOwner != owner) ScanOwner?.Dispose();
            ScanOwner = owner;
        }
    }
}
