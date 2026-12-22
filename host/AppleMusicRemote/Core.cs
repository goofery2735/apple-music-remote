using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AppleMusicRemote;

public static class Json
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        PropertyNameCaseInsensitive = true,
    };

    public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);
    public static T? Deserialize<T>(string json) => JsonSerializer.Deserialize<T>(json, Options);
}

public sealed class TrackDto
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public string Artist { get; set; } = "";
    public string Album { get; set; } = "";
    public double Duration { get; set; }
    public string? Art { get; set; }
    public string? Url { get; set; }
}

public sealed class DeviceDto
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public bool IsDefault { get; set; }
    public string Kind { get; set; } = "speaker";
}

public sealed class QueueItemDto
{
    public string Key { get; set; } = Guid.NewGuid().ToString("N");
    public TrackDto Track { get; set; } = new();
    // "manual" for Apple Music's Manually Added block, "next" for Playing Next, "" when unknown.
    public string Section { get; set; } = "";
}

internal static class TrackMatch
{
    public static bool SameSong(TrackDto? a, TrackDto? b)
    {
        if (a is null || b is null) return false;
        if (string.IsNullOrWhiteSpace(a.Title) || string.IsNullOrWhiteSpace(b.Title)) return false;
        if (!string.Equals(a.Title.Trim(), b.Title.Trim(), StringComparison.OrdinalIgnoreCase)) return false;
        if (string.IsNullOrWhiteSpace(a.Artist) || string.IsNullOrWhiteSpace(b.Artist)) return true;
        var artistA = a.Artist.Trim();
        var artistB = b.Artist.Trim();
        return artistA.Contains(artistB, StringComparison.OrdinalIgnoreCase) ||
               artistB.Contains(artistA, StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>Websocket envelope "type" values and the JSON for each message.</summary>
public static class WsMessage
{
    public const string State = "state";
    public const string Notice = "notice";
    public const string LyricsChanged = "lyricsChanged";
    public const string QueueChanged = "queueChanged";

    public static string StateJson(StateDto state) => Json.Serialize(new { type = State, state });
    public static string NoticeJson(string message, string kind) => Json.Serialize(new { type = Notice, message, kind });
    public static string Signal(string type) => Json.Serialize(new { type });
}

/// <summary>Notice "kind" values on the wire.</summary>
public static class NoticeKind
{
    public const string Info = "info";
    public const string Error = "error";
}

/// <summary>Command names sent by the remotes (CommandDto.Cmd).</summary>
public static class Commands
{
    public const string Play = "play";
    public const string Pause = "pause";
    public const string Toggle = "toggle";
    public const string Next = "next";
    public const string Prev = "prev";
    public const string Stop = "stop";
    public const string Seek = "seek";
    // Apple Music already jumped (a lyric line pressed inside it): set the clock, move nothing.
    public const string SeekAnchor = "seekAnchor";
    public const string Volume = "volume";
    public const string SysVolume = "sysvolume";
    public const string Mute = "mute";
    public const string Output = "output";
    public const string Shuffle = "shuffle";
    public const string Repeat = "repeat";
    public const string OpenApp = "openApp";
    public const string PlayPlaylist = "playPlaylist";
    public const string RefreshQueue = "refreshQueue";
    public const string QueueAdd = "queue.add";
    public const string QueuePlayApple = "queue.playApple";
    public const string QueuePlayNow = "queue.playNow";
    public const string QueueRemove = "queue.remove";
    public const string QueueRemoveApple = "queue.removeApple";
    public const string QueueMove = "queue.move";
    public const string QueueClear = "queue.clear";

    // Anything that goes through Apple Music's window can take seconds, so it must stay
    // out of the fast lane.
    public static bool IsSlow(string cmd) => cmd is
        OpenApp or Shuffle or Repeat or PlayPlaylist or RefreshQueue or QueueAdd or QueuePlayApple or QueuePlayNow or QueueRemoveApple;
}

/// <summary>Repeat mode strings, as Apple Music and the remotes name them.</summary>
public static class RepeatMode
{
    public const string Off = "Off";
    public const string All = "All";
    public const string One = "One";
    public const string Unknown = "Unknown";
}

/// <summary>Shuffle toggle as read from Apple Music's window.</summary>
public static class ShuffleMode
{
    public const string On = "On";
    public const string Off = "Off";
    public const string Unknown = "Unknown";
}

/// <summary>Null-safe readers for JSON fields: "" or 0 when missing or the wrong type.</summary>
public static class JsonExt
{
    public static string Str(this JsonElement parent, string name) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";

    public static double Num(this JsonElement parent, string name) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : 0;
}

public static class ArtistText
{
    /// <summary>Windows reports some songs as "Artist — Album" with no album of its own:
    /// cut the artist there, and use the second part as the album when none was given.</summary>
    public static (string Artist, string? Album) SplitAlbum(string artist, string? album)
    {
        if (!artist.Contains(" — ")) return (artist, album);
        var parts = artist.Split(" — ", 2);
        return (parts[0], string.IsNullOrWhiteSpace(album) ? parts[1] : album);
    }

    /// <summary>The album name without Apple's " - Single" / " - EP" suffix.</summary>
    public static string AlbumBase(string album)
    {
        foreach (var suffix in new[] { " - Single", " - EP" })
            if (album.EndsWith(suffix, StringComparison.OrdinalIgnoreCase)) album = album[..^suffix.Length];
        return album;
    }

    private static readonly string[] Separators = { " & ", ", ", " feat", " x ", " X " };
    private static readonly string[] SeparatorsWithAnd = { " & ", ", ", " feat", " x ", " X ", " and " };

    /// <summary>The first credited artist. <paramref name="dropAlbum"/> first cuts the album off Apple's combined artist and album text;
    /// <paramref name="splitOnAnd"/> also splits on " and " (the lyrics lookups do, the catalog does not).</summary>
    public static string First(string? artist, bool dropAlbum, bool splitOnAnd)
    {
        var text = artist ?? "";
        if (dropAlbum) text = text.Split(" — ", 2)[0];
        foreach (var separator in splitOnAnd ? SeparatorsWithAnd : Separators)
        {
            var at = text.IndexOf(separator, StringComparison.OrdinalIgnoreCase);
            if (at > 0) text = text[..at];
        }
        return text.Trim();
    }
}

public sealed class StateDto
{
    public bool Connected { get; set; }
    public bool Playing { get; set; }
    public string Status { get; set; } = "Closed";
    public double Position { get; set; }
    public double PlaybackRate { get; set; } = 1;
    public long ClockRev { get; set; }
    // Apple Music says it is playing but its sound has not come back yet (buffering after
    // a seek, skip or resume). Remotes hold the position still until this clears.
    public bool Buffering { get; set; }
    public bool SeekAcks { get; set; } = true;
    public string? SeekId { get; set; }
    public double Duration { get; set; }
    public TrackDto? Track { get; set; }
    public bool Shuffle { get; set; }
    public string Repeat { get; set; } = RepeatMode.Off;
    public double AppVolume { get; set; }
    public double SystemVolume { get; set; }
    public bool Muted { get; set; }
    public string? OutputName { get; set; }
    public List<DeviceDto> Outputs { get; set; } = new();
    public List<QueueItemDto> Queue { get; set; } = new();
    public long Version { get; set; }
    public DateTimeOffset SentAt { get; set; }
}

public sealed class ClientLogEvent
{
    public string? T { get; set; }
    public string? K { get; set; }
    public string? M { get; set; }
}

public sealed class ClientLogDto
{
    public string? Sid { get; set; }
    public string? Ua { get; set; }
    public List<ClientLogEvent>? Events { get; set; }
}

public sealed class CommandDto
{
    public string Cmd { get; set; } = "";
    public double? Value { get; set; }
    public string? Id { get; set; }
    public string? TrackId { get; set; }
    public TrackDto? Track { get; set; }
    public string? Position { get; set; }
    public int? Index { get; set; }
    public int? To { get; set; }
    public string? Query { get; set; }
}

public sealed class PairedDevice
{
    public string Id { get; set; } = "";
    public string Name { get; set; } = "";
    public string Token { get; set; } = "";
    public DateTime PairedAt { get; set; }
}

public sealed class Config
{
    // The key every device paired before per-device keys existed still uses. Removing
    // "Older devices" in the tray replaces it, so those devices have to pair again.
    public string Token { get; set; } = "";
    // One key per device paired since, so one device can be removed without the others.
    public List<PairedDevice> Devices { get; set; } = new();
    // Whether devices from before per-device keys may still use Token. A config saved before
    // this setting existed has no value here, which counts as yes.
    public bool? OlderDevices { get; set; }
    // The only outputs the remotes list: part of the name -> "headphones", "speaker",
    // "display", "bluetooth" or "" (guess). Empty lists every output.
    public Dictionary<string, string> Outputs { get; set; } = new();
    // Signs the network beacon, so a remote only follows a PC that really is this one.
    // Paired devices learn it over their authorised connection.
    public string BeaconKey { get; set; } = "";
    // The playlist the remote's shuffle button starts (empty: the button says to set one).
    public string QuickPlaylist { get; set; } = "";
    public string PairCode { get; set; } = "";
    public int Port { get; set; } = 8787;
    public int BeaconPort { get; set; } = 8788;
    public string Country { get; set; } = "";
    // Other Apple Music stores the search also asks, for songs listed there under
    // a different title (translated, romanised or regional names).
    public List<string> ExtraSearchCountries { get; set; } = new() { "JP", "KR" };
    public bool AutoAdvance { get; set; } = true;
    // The user's own music.apple.com keys, pasted from the tray menu. They let the host
    // fetch Apple's word-timed lyrics without Apple Music's lyrics view being open.
    // Kept encrypted on disk with Windows' per-user protection (DPAPI), so only this
    // Windows account on this PC can read them.
    [JsonIgnore] public string AppleMediaUserToken { get; set; } = "";
    // The "authorization" key from the same signed-in music.apple.com tab (without "Bearer ").
    [JsonIgnore] public string AppleDeveloperToken { get; set; } = "";

    public string AppleMediaUserTokenProtected
    {
        get => string.IsNullOrEmpty(AppleMediaUserToken) && _keepMediaUser is not null ? _keepMediaUser : Protect(AppleMediaUserToken);
        set { var plain = Unprotect(value); if (plain is not null) AppleMediaUserToken = plain; else _keepMediaUser = value; }
    }

    // A saved key that could not be decrypted (Windows profile change, restored backup) is
    // written back as it was, so saving the config never wipes it.
    private string? _keepMediaUser, _keepDeveloper;

    public string AppleDeveloperTokenProtected
    {
        get => string.IsNullOrEmpty(AppleDeveloperToken) && _keepDeveloper is not null ? _keepDeveloper : Protect(AppleDeveloperToken);
        set { var plain = Unprotect(value); if (plain is not null) AppleDeveloperToken = plain; else _keepDeveloper = value; }
    }

    private static string Protect(string plain)
    {
        if (string.IsNullOrEmpty(plain)) return "";
        var bytes = System.Security.Cryptography.ProtectedData.Protect(
            System.Text.Encoding.UTF8.GetBytes(plain), null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
        return Convert.ToBase64String(bytes);
    }

    private static string? Unprotect(string? stored)
    {
        if (string.IsNullOrEmpty(stored)) return "";
        try
        {
            var bytes = System.Security.Cryptography.ProtectedData.Unprotect(
                Convert.FromBase64String(stored), null, System.Security.Cryptography.DataProtectionScope.CurrentUser);
            return System.Text.Encoding.UTF8.GetString(bytes);
        }
        catch (Exception ex)
        {
            Log.Warn("config: could not decrypt saved Apple Music keys (" + ex.Message + "); paste them again from the tray menu");
            return null;
        }
    }
    public bool AutoLaunchMusic { get; set; } = true;
    // Optional: Traymond2.exe, used to hide Apple Music to the tray. Empty means use a
    // running Traymond2 if there is one.
    public string TrayMondPath { get; set; } = "";

    public static string Dir =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AppleMusicRemote");

    // Left behind by tray > Exit, so the watchdog does not start the host again. Any start removes it.
    public static string ExitedFlag => Path.Combine(Dir, "exited-by-user");

    private static string FilePath => Path.Combine(Dir, "config.json");
    private static string BackupPath => FilePath + ".bak";
    // The tray and the pairing endpoint both save, from different threads.
    private static readonly object SaveGate = new();

    public static Config Load()
    {
        // The last good copy is the fallback, so a file cut off mid-write never
        // turns into a brand-new key that unpairs every device.
        foreach (var path in new[] { FilePath, BackupPath })
        {
            try
            {
                if (!File.Exists(path)) continue;
                var cfg = Json.Deserialize<Config>(File.ReadAllText(path));
                if (cfg is not null && !string.IsNullOrWhiteSpace(cfg.Token))
                {
                    if (path == BackupPath) Log.Warn("config.json was unreadable; restored the backup copy");
                    if (string.IsNullOrWhiteSpace(cfg.PairCode)) cfg.PairCode = NewCode();
                    if (string.IsNullOrWhiteSpace(cfg.Country)) cfg.Country = DefaultCountry();
                    cfg.OlderDevices ??= true;
                    cfg.Outputs ??= new();
                    if (string.IsNullOrWhiteSpace(cfg.BeaconKey)) { cfg.BeaconKey = NewKey(); cfg.Save(); }
                    if (path == BackupPath) cfg.Save();
                    return cfg;
                }
                Log.Warn($"config load: {Path.GetFileName(path)} has no key");
            }
            catch (Exception ex)
            {
                Log.Warn($"config load: {Path.GetFileName(path)} failed: {ex.Message}");
            }
        }

        // Keep a broken file for a look later instead of writing over it.
        try
        {
            if (File.Exists(FilePath))
            {
                var kept = FilePath + ".broken-" + DateTime.Now.ToString("yyyyMMdd-HHmmss");
                File.Copy(FilePath, kept, overwrite: true);
                Log.Warn("config load: kept the unreadable file as " + Path.GetFileName(kept) + ", starting fresh");
            }
        }
        catch (Exception ex) { Log.Warn("config load: could not keep the unreadable file: " + ex.Message); }

        var fresh = new Config
        {
            Token = NewKey(),
            OlderDevices = false,
            BeaconKey = NewKey(),
            PairCode = NewCode(),
            Country = DefaultCountry(),
        };
        fresh.Save();
        return fresh;
    }

    /// <summary>Writes the config; false (and a log line) if it could not be written.</summary>
    public bool Save()
    {
        lock (SaveGate)
        {
            try
            {
                Directory.CreateDirectory(Dir);
                // Write a whole new file, then swap it in, so a crash mid-write leaves
                // the old file intact. The swap also keeps the previous one as .bak.
                var temp = FilePath + ".tmp";
                File.WriteAllText(temp, JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true }));
                if (File.Exists(FilePath)) File.Replace(temp, FilePath, BackupPath, ignoreMetadataErrors: true);
                else File.Move(temp, FilePath);
                return true;
            }
            catch (Exception ex)
            {
                Log.Warn("config save failed: " + ex.Message);
                return false;
            }
        }
    }

    public static string NewKey() => Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));

    /// <summary>Writes text to a file via a temporary copy, so a crash mid-write keeps the old file.</summary>
    public static void WriteFileAtomic(string path, string text)
    {
        var temp = path + ".tmp";
        File.WriteAllText(temp, text);
        if (File.Exists(path)) File.Replace(temp, path, null, ignoreMetadataErrors: true);
        else File.Move(temp, path);
    }

    public static string NewCode() => System.Security.Cryptography.RandomNumberGenerator.GetInt32(100000, 1000000).ToString();

    private static string DefaultCountry()
    {
        try
        {
            var region = System.Globalization.RegionInfo.CurrentRegion;
            if (!string.IsNullOrWhiteSpace(region.TwoLetterISORegionName)) return region.TwoLetterISORegionName.ToUpperInvariant();
        }
        catch { }
        return "US";
    }

    // Scanning the network adapters costs ~30 ms and the beacon, tray and log lines ask
    // several times a second; the address only changes when the network does.
    private static string? _lanIpCache;
    private static long _lanIpAt; // 0 = rescan
    private static int _lanIpHooked;

    public string LanIp()
    {
        if (Interlocked.Exchange(ref _lanIpHooked, 1) == 0)
        {
            try { NetworkChange.NetworkAddressChanged += (_, _) => Interlocked.Exchange(ref _lanIpAt, 0); }
            catch (Exception ex) { Log.Warn("network change hook failed: " + ex.Message); }
        }
        var now = Environment.TickCount64;
        var cached = _lanIpCache;
        var at = Interlocked.Read(ref _lanIpAt);
        if (cached is not null && at != 0 && now - at < 60_000) return cached;
        cached = ScanLanIp();
        _lanIpCache = cached;
        Interlocked.Exchange(ref _lanIpAt, now);
        return cached;
    }

    private static string ScanLanIp()
    {
        try
        {
            var candidates = new List<(int Score, string Ip)>();
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up) continue;
                if (ni.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;
                var props = ni.GetIPProperties();
                var hasGateway = props.GatewayAddresses.Any(g =>
                    g.Address.AddressFamily == AddressFamily.InterNetwork &&
                    !g.Address.Equals(IPAddress.Any));
                foreach (var addr in props.UnicastAddresses)
                {
                    if (addr.Address.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(addr.Address)) continue;
                    var ip = addr.Address.ToString();
                    var score = 0;
                    if (hasGateway) score += 10;
                    if (ip.StartsWith("192.168.", StringComparison.Ordinal)) score += 5;
                    else if (ip.StartsWith("10.", StringComparison.Ordinal)) score += 4;
                    else if (ip.StartsWith("172.", StringComparison.Ordinal)) score += 1;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Wireless80211) score += 1;
                    if (ni.Name.Contains("vEthernet", StringComparison.OrdinalIgnoreCase)) score -= 20;
                    candidates.Add((score, ip));
                }
            }
            return candidates.OrderByDescending(c => c.Score).Select(c => c.Ip).FirstOrDefault() ?? "127.0.0.1";
        }
        catch (NetworkInformationException ex) { Log.Warn("network adapter scan failed, using loopback: " + ex.Message); }
        return "127.0.0.1";
    }
}

public static class Launcher
{
    private static string AliasPath => Environment.ExpandEnvironmentVariables(@"%LOCALAPPDATA%\Microsoft\WindowsApps\AppleMusic.exe");

    /// <summary>The link as a URI when it is an https link on apple.com, else null.
    /// Links from the remote end up in a shell launch, so they must be Apple's.</summary>
    public static Uri? AppleUri(string? link) =>
        Uri.TryCreate(link, UriKind.Absolute, out var url) && url.Scheme == Uri.UriSchemeHttps &&
        (url.Host.Equals("apple.com", StringComparison.OrdinalIgnoreCase) ||
         url.Host.EndsWith(".apple.com", StringComparison.OrdinalIgnoreCase))
            ? url : null;

    /// <summary>Opens the link in Apple Music, or in the default handler when Apple Music's
    /// launcher is missing (unless <paramref name="appOnly"/>, which then returns false).</summary>
    public static bool OpenUrl(string url, bool appOnly = false)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(url)) return false;
            // The URL is pasted into a quoted command line below.
            if (url.Any(c => c == '"' || char.IsControl(c))) return false;
            if (File.Exists(AliasPath))
            {
                var info = new System.Diagnostics.ProcessStartInfo(AliasPath, $"/url \"{url}\"") { UseShellExecute = true };
                System.Diagnostics.Process.Start(info);
            }
            else if (appOnly)
            {
                return false;
            }
            else
            {
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url) { UseShellExecute = true });
            }
            Log.Info("open url: " + url);
            return true;
        }
        catch (Exception ex)
        {
            Log.Warn("open url failed: " + ex.Message);
            return false;
        }
    }
}

public static class Log
{
    private static readonly object Gate = new();
    private static string? _path;

    public static string Path
    {
        get
        {
            if (_path is not null) return _path;
            try
            {
                Directory.CreateDirectory(System.IO.Path.Combine(Config.Dir, "logs"));
                _path = System.IO.Path.Combine(Config.Dir, "logs", "host.log");
            }
            catch { _path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "apple-music-remote.log"); }
            return _path;
        }
    }

    public static void Info(string message) => Write("INFO", message);
    public static void Warn(string message) => Write("WARN", message);

    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, long> WarnedAt = new();

    /// <summary>Warn at most once per <paramref name="everyMs"/> for the same key (for catches that can fire in a loop).</summary>
    public static void WarnEvery(string key, string message, int everyMs = 60_000)
    {
        var now = Environment.TickCount64;
        if (WarnedAt.TryGetValue(key, out var last) && now - last < everyMs) return;
        WarnedAt[key] = now;
        Warn(message);
    }

    /// <summary>Lines sent by the remote page (iPad, phone), kept in their own remote.log.</summary>
    public static void Remote(string line)
    {
        try
        {
            var path = System.IO.Path.Combine(System.IO.Path.GetDirectoryName(Path)!, "remote.log");
            AppendCapped(path, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {line}");
        }
        catch { }
    }

    // Appends one line, first moving a log over 4 MB aside to .1 (replacing the older .1).
    private static void AppendCapped(string path, string line)
    {
        lock (Gate)
        {
            var fi = new FileInfo(path);
            if (fi.Exists && fi.Length > 4 * 1024 * 1024)
            {
                var old = path + ".1";
                if (File.Exists(old)) File.Delete(old);
                File.Move(path, old);
            }
            File.AppendAllText(path, line + Environment.NewLine);
        }
    }

    private static void Write(string level, string message)
    {
        var line = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} [{level}] {message}";
        try { AppendCapped(Path, line); }
        catch { }
        // A tray app can outlive the terminal that launched it. Diagnostics must
        // still be safe when that terminal's output pipe has closed.
        try { Console.WriteLine(line); }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
    }
}
