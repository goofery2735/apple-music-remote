using System.Collections.Concurrent;
using System.Diagnostics;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Threading.Channels;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;

namespace AppleMusicRemote;

public sealed class RemoteServer
{
    private readonly Config _config;
    private readonly SmtcService _smtc;
    private readonly AudioService _audio;
    private readonly UiaService _uia;
    private readonly CatalogService _catalog;
    private readonly QueueService _queue;
    private readonly SearchHistory _history = new();
    private readonly LyricsService _lyrics;

    private sealed class HistoryEntry
    {
        public string? Q { get; set; }
        public TrackDto? Track { get; set; }
    }

    private WebApplication? _app;
    private readonly ConcurrentDictionary<Guid, WsClient> _clients = new();
    private CancellationTokenSource? _cts;
    private string? _currentArtUrl;
    private long _currentArtVersion = -1;
    private long _version;
    private string? _lastTrackKey;
    private DateTime _lastArtRetry = DateTime.MinValue;
    private DateTime _trackChangedAt = DateTime.UtcNow;
    private string? _playedArtSavedId;
    private DateTime _lastBroadcastAt = DateTime.MinValue;
    private DateTime _lastPeekAt = DateTime.MinValue;
    private volatile bool _peeking;
    private volatile bool _smtcDirty;
    private readonly SemaphoreSlim _pollWake = new(0, 1);
    private DateTime _stateCacheAt = DateTime.MinValue;
    private List<DeviceDto> _deviceCache = new();
    private double _appVolumeCache;
    private DateTime _appVolumeAt = DateTime.MinValue;
    private double _systemVolumeCache;
    private bool _systemMuteCache;
    private string? _outputNameCache;
    private DateTime _audioStateAt = DateTime.MinValue;
    private long _lastLaunchTick;
    // Bounded so a misbehaving remote cannot pile up commands without end; a real one
    // never gets near this (a long volume drag is a few dozen).
    private readonly Channel<CommandDto> _fastLane = Channel.CreateBounded<CommandDto>(new BoundedChannelOptions(256) { SingleReader = true, FullMode = BoundedChannelFullMode.DropWrite });
    private readonly Channel<CommandDto> _slowLane = Channel.CreateBounded<CommandDto>(new BoundedChannelOptions(64) { SingleReader = true, FullMode = BoundedChannelFullMode.DropWrite });
    private readonly Channel<CommandDto> _seekLane = Channel.CreateBounded<CommandDto>(new BoundedChannelOptions(1)
    {
        FullMode = BoundedChannelFullMode.DropOldest,
        SingleReader = true,
    });
    private readonly ConcurrentDictionary<string, (int Failures, DateTime LockedUntil)> _pairAttempts = new();
    private readonly object _pairGate = new();
    private readonly Queue<DateTime> _recentPairFailures = new();
    private readonly object _stateGate = new();
    // Queue reads, seeks and queue edits all open panels and move focus in the same
    // Apple Music window, so one running under another breaks both. Taken by the
    // command that owns the window; a semaphore because it spans awaits and threads.
    private readonly SemaphoreSlim _windowGate = new(1, 1);
    // Who holds the gate and since when (TickCount64, 0 = free). A UI Automation call into a
    // hung Apple Music never returns, which would freeze every later command for good.
    private long _gateHeldSince;
    private string _gateHolder = "";
    private static readonly TimeSpan GateWait = TimeSpan.FromSeconds(30);
    private const long GateStuckMs = 120_000;
    private const int MaxQueueSkips = 40;
    private static readonly string AppVersion =
        (System.Reflection.Assembly.GetExecutingAssembly()
            .GetCustomAttributes(typeof(System.Reflection.AssemblyInformationalVersionAttribute), false)
            .FirstOrDefault() as System.Reflection.AssemblyInformationalVersionAttribute)?.InformationalVersion ?? "1.0.0";
    // Poll cost counters, logged once a minute while a remote is connected.
    private int _statRefreshes;
    private long _statRefreshTicks;
    private int _statBroadcasts;
    private long _statBroadcastTicks;
    private long _statDevicesTicks, _statAppVolTicks, _statSysAudioTicks;
    private volatile bool _devicesDirty;
    // Pairing codes are only accepted for a few minutes after the code was shown on the
    // PC (tray menu, address box, QR window), so nobody on the network can guess at leisure.
    private DateTime _pairOpenUntil = DateTime.MinValue;
    private static readonly TimeSpan PairWindow = TimeSpan.FromMinutes(5);
    private const int PairGlobalFailureLimit = 20;
    private const int MaxClientMessageBytes = 64 * 1024;
    private const int PairFailureLimit = 5;
    private static readonly TimeSpan PairLockout = TimeSpan.FromSeconds(60);

    public RemoteServer(Config config, SmtcService smtc, AudioService audio, UiaService uia, CatalogService catalog, QueueService queue)
    {
        _config = config;
        _smtc = smtc;
        _audio = audio;
        _uia = uia;
        _catalog = catalog;
        _queue = queue;
        _lyrics = new LyricsService(config);
        _lyrics.Changed += () =>
        {
            var json = WsMessage.Signal(WsMessage.LyricsChanged);
            foreach (var client in _clients.Values.ToArray()) client.EnqueueNotice(json);
        };
    }

    public string BaseUrl => $"http://{_config.LanIp()}:{_config.Port}";
    public string LocalUrl => $"http://localhost:{_config.Port}";
    // Opened on this PC: a one-time code, never the key, so the key stays out of browser history.
    public string LocalPairUrl => $"{LocalUrl}/?pair={_config.PairCode}";
    public string PairUrl => $"{BaseUrl}/?pair={_config.PairCode}";

    public async Task StartAsync()
    {
        var builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            ApplicationName = typeof(RemoteServer).Assembly.GetName().Name,
            ContentRootPath = AppContext.BaseDirectory,
        });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls($"http://0.0.0.0:{_config.Port}");
        builder.WebHost.ConfigureKestrel(k => k.Limits.MaxRequestBodySize = 1024 * 1024);
        builder.Services.AddCors(options =>
        {
            // Only the Android app's bundled page needs this (it runs from file://, whose
            // origin is "null"); the iPad and PC browsers load the page from this server.
            // Any other website gets no cross-site access, key or not.
            options.AddDefaultPolicy(policy => policy
                .SetIsOriginAllowed(origin => origin == "null" || origin.StartsWith("file:", StringComparison.OrdinalIgnoreCase))
                .AllowAnyHeader()
                .AllowAnyMethod());
        });
        builder.Services.AddResponseCompression(options =>
        {
            options.EnableForHttps = true;
            options.MimeTypes = ResponseCompressionDefaults.MimeTypes.Concat(new[]
            {
                "application/manifest+json",
                "image/svg+xml",
            });
        });

        var app = builder.Build();
        _app = app;
        // The server listens on every network the PC joins, so answer only devices on a
        // local network (home Wi-Fi, Tailscale, this PC). Anything else is cut off at once.
        app.Use(async (ctx, next) =>
        {
            if (!IsLocalNetwork(ctx.Connection.RemoteIpAddress))
            {
                Log.WarnEvery("server.nonlocal", "refused a request from outside the local network: " + ctx.Connection.RemoteIpAddress);
                ctx.Abort();
                return;
            }
            await next();
        });
        app.UseCors();
        app.UseResponseCompression();
        // A sleeping iPad never closes its socket; without a timeout it stayed counted as a
        // connected remote (fast polling) until TCP gave up.
        app.UseWebSockets(new WebSocketOptions
        {
            KeepAliveInterval = TimeSpan.FromSeconds(20),
            KeepAliveTimeout = TimeSpan.FromSeconds(40),
        });

        var clientDir = ResolveClientDir();
        Log.Info("client dir: " + clientDir);
        if (Directory.Exists(clientDir))
        {
            app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(clientDir) });
            app.UseStaticFiles(new StaticFileOptions
            {
                FileProvider = new PhysicalFileProvider(clientDir),
                OnPrepareResponse = ctx =>
                {
                    // Versioned asset requests may be cached; everything else must revalidate.
                    ctx.Context.Response.Headers.CacheControl = ctx.Context.Request.Query.ContainsKey("v")
                        ? "public,max-age=3600"
                        : "no-cache";
                },
            });
        }

        app.MapGet("/api/info", () => Results.Json(new
        {
            name = Environment.MachineName,
            app = "Apple Music Remote",
            version = AppVersion,
            port = _config.Port,
        }));

        app.MapGet("/api/pair", (HttpContext ctx, string? code, string? name) =>
        {
            var caller = ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown";
            // A custom header makes a browser ask first (CORS), so another website open on a
            // device here cannot fire pairing attempts; the remote page always sends it.
            if (ctx.Request.Headers["X-Pair"].ToString() != "1")
                return Results.Json(new { error = "update the remote app" }, statusCode: 400);
            // One lock around the whole check-and-count: with a plain read then write,
            // parallel guesses all saw "0 failures" and the lockout never fired.
            lock (_pairGate)
            {
                var now = DateTime.UtcNow;
                if (now > _pairOpenUntil)
                {
                    Log.Info("pairing refused from " + caller + ": pairing is closed (open the tray menu to allow it)");
                    return Results.Json(new { error = "pairing closed" }, statusCode: 423);
                }
                while (_recentPairFailures.Count > 0 && now - _recentPairFailures.Peek() > PairLockout)
                    _recentPairFailures.Dequeue();
                // Across all callers too, so rotating source addresses does not help.
                if (_recentPairFailures.Count >= PairGlobalFailureLimit)
                    return Results.Json(new { error = "too many attempts" }, statusCode: 429);

                _pairAttempts.TryGetValue(caller, out var attempt);
                if (attempt.LockedUntil > now)
                    return Results.Json(new { error = "too many attempts" }, statusCode: 429);

                if (SecureEquals(code, _config.PairCode))
                {
                    _pairAttempts.TryRemove(caller, out _);
                    // Each device gets a key of its own, so one can be removed on its own.
                    var device = new PairedDevice
                    {
                        Id = Guid.NewGuid().ToString("N")[..12],
                        Name = DeviceName(name, ctx.Request.Headers.UserAgent.ToString()),
                        Token = Config.NewKey(),
                        PairedAt = DateTime.UtcNow,
                    };
                    var oldCode = _config.PairCode;
                    _config.Devices.Add(device);
                    // One-time code: a code that was seen or guessed stops working.
                    _config.PairCode = Config.NewCode();
                    if (!_config.Save())
                    {
                        // Not written down, so the key would be forgotten at the next restart.
                        _config.Devices.Remove(device);
                        _config.PairCode = oldCode;
                        return Results.Json(new { error = "the PC could not save the pairing" }, statusCode: 500);
                    }
                    Log.Info("paired a new device: " + device.Name);
                    Paired?.Invoke(device.Name);
                    return Results.Json(new { token = device.Token, name = Environment.MachineName, port = _config.Port, beaconKey = _config.BeaconKey });
                }

                // Wrong codes only slow the guesser down; the code itself stays, so someone
                // on the network cannot keep invalidating the code the owner is reading.
                _recentPairFailures.Enqueue(now);
                var failures = attempt.Failures + 1;
                if (failures >= PairFailureLimit)
                {
                    Log.Warn("pairing locked for a minute for " + caller);
                    _pairAttempts[caller] = (0, now + PairLockout);
                    return Results.Json(new { error = "too many attempts" }, statusCode: 429);
                }
                _pairAttempts[caller] = (failures, DateTime.MinValue);
                return Results.Json(new { error = "wrong code" }, statusCode: 403);
            }
        });

        app.MapGet("/api/state", (HttpContext ctx) =>
            Authorized(ctx) ? Results.Json(BuildState()) : Results.StatusCode(401));

        // Lets a paired remote check the PC's network beacon before following it to a new address.
        app.MapGet("/api/beaconkey", (HttpContext ctx) =>
            Authorized(ctx) ? Results.Json(new { beaconKey = _config.BeaconKey, name = Environment.MachineName }) : Results.StatusCode(401));

        app.MapGet("/api/search", async (HttpContext ctx, string? q, string? deep) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            // A string, not bool: the client sends deep=1, which bool binding rejects with a 400.
            var isDeep = deep is "1" || string.Equals(deep, "true", StringComparison.OrdinalIgnoreCase);
            var result = await _catalog.SmartSearchAsync(q ?? "", isDeep, 24, ctx.RequestAborted);
            return Results.Json(result);
        });

        app.MapGet("/api/search/history", (HttpContext ctx) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            var data = _history.Snapshot();
            return Results.Json(data);
        });

        app.MapPost("/api/search/history", async (HttpContext ctx) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            var body = await ctx.Request.ReadFromJsonAsync<HistoryEntry>(Json.Options, ctx.RequestAborted);
            _history.Remember(body?.Q, body?.Track);
            return Results.Json(new { ok = true });
        });

        // Lock screen controls (Android's media notification, the iPad's Now Playing)
        // fire while the page's socket may be asleep, so they send commands over HTTP.
        // Only quick transport and volume commands; anything that drives Apple Music's
        // window stays on the socket, where its progress notices can reach the user.
        app.MapPost("/api/command", async (HttpContext ctx) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            var command = await ctx.Request.ReadFromJsonAsync<CommandDto>(Json.Options, ctx.RequestAborted);
            if (command is null || command.Cmd is not (Commands.Play or Commands.Pause or Commands.Toggle or Commands.Next or Commands.Prev or Commands.SysVolume or Commands.Volume or Commands.Mute or Commands.Seek))
                return Results.Json(new { error = "unsupported command" }, statusCode: 400);
            EnqueueCommand(command);
            return Results.Json(new { ok = true });
        });

        // Diagnostics from the remote page: errors, heartbeats and "last session ended
        // abruptly" reports, written to logs\remote.log so an iPad crash leaves a trail.
        app.MapPost("/api/clientlog", async (HttpContext ctx) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            if (ctx.Request.ContentLength is > 256 * 1024) return Results.StatusCode(413);
            // Also caps bodies sent without a declared length (chunked).
            var limit = ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>();
            if (limit is { IsReadOnly: false }) limit.MaxRequestBodySize = 256 * 1024;
            var body = await ctx.Request.ReadFromJsonAsync<ClientLogDto>(Json.Options, ctx.RequestAborted);
            if (body?.Events is null) return Results.Json(new { ok = true });
            var sid = Clip(body.Sid, 12);
            var who = Clip(body.Ua, 60);
            foreach (var e in body.Events.Take(300))
                Log.Remote($"[{sid}] {Clip(e.T, 24)} {Clip(e.K, 16)} {Clip(e.M, 1500)}  ({who})");
            return Results.Json(new { ok = true });
        });

        app.MapDelete("/api/search/history", (HttpContext ctx, string? q) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            _history.Forget(q);
            return Results.Json(new { ok = true });
        });

        app.MapGet("/api/art", async (HttpContext ctx, string? title, string? artist, string? album) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            var art = await _catalog.FindArtworkAsync(title ?? "", artist ?? "", album, ctx.RequestAborted);
            return Results.Json(new { art });
        });

        // Lyrics are fetched from the web only; this never touches Apple Music's window.
        app.MapGet("/api/lyrics", async (HttpContext ctx, string? title, string? artist, string? album, double? duration) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            var lyrics = await _lyrics.GetAsync(title ?? "", artist ?? "", album, duration ?? 0);
            return Results.Json(lyrics, Json.Options);
        });

        app.MapGet("/api/applequeue", async (HttpContext ctx, bool? force, bool? bg) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            // A background refresh never queues behind a command; the client retries.
            if (bg == true && !await _windowGate.WaitAsync(0))
                return Results.Json(new { items = _uia.PeekAppleQueue(), error = (string?)null, deferred = true });
            if (bg != true && !await _windowGate.WaitAsync(GateWait, ctx.RequestAborted))
                return Results.Json(new { items = _uia.PeekAppleQueue(), error = "Apple Music is busy, try again", deferred = true });
            MarkGate("queue read");
            try
            {
                var items = await Task.Run(() => _uia.ReadAppleQueue(force == true, bg == true, _smtc.Track));
                var hidden = _uia.IsWindowHidden();
                // A stale UIA error from an earlier skip/remove must not leak into a
                // successful read; only report a problem when there is nothing to show.
                var error = items.Count > 0 || _uia.LastQueueEmpty
                    ? null
                    : hidden ? "Apple Music's window is closed" : _uia.LastError;
                return Results.Json(new { items, error, deferred = _uia.LastQueueDeferred, empty = _uia.LastQueueEmpty });
            }
            finally
            {
                ReleaseGate();
            }
        });

        app.MapGet("/art/played/{id}", (HttpContext ctx, string id, int? big) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            // big=1: the full-size copy for the big cover (songs saved before it existed fall back to 320 px).
            var file = (big == 1 ? CatalogService.PlayedArtFile(id, true) : null) ?? CatalogService.PlayedArtFile(id);
            if (file is null) return Results.NotFound();
            ctx.Response.Headers.CacheControl = "private, max-age=86400";
            return Results.File(file, "image/jpeg");
        });

        app.MapGet("/art/live",(HttpContext ctx, long? v) =>
        {
            if (!Authorized(ctx)) return Results.StatusCode(401);
            if (v is not null && v != _smtc.TrackVersion) return Results.NotFound();
            var art = _smtc.Artwork;
            if (art is null || art.Length == 0) return Results.NotFound();
            ctx.Response.Headers.CacheControl = "no-store";
            return Results.Bytes(art, "image/jpeg");
        });

        app.Map("/ws", async (HttpContext ctx) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = 400; return; }
            if (!Authorized(ctx)) { ctx.Response.StatusCode = 401; return; }
            // Stops another website open in a browser on this network from driving the player.
            if (!OriginAllowed(ctx)) { ctx.Response.StatusCode = 403; return; }

            using var socket = await ctx.WebSockets.AcceptWebSocketAsync();
            var client = new WsClient(socket, RequestToken(ctx));
            _clients[client.Id] = client;
            Log.Info($"ws connected ({_clients.Count})");
            // The poll loop may be in its long idle sleep; start the fast remote checks now.
            _smtcDirty = true;
            WakePollLoop();

            try
            {
                client.EnqueueState(WsMessage.StateJson(BuildState()));
                await ReceiveLoop(client);
            }
            catch (Exception ex)
            {
                Log.Warn("ws error: " + ex.Message);
            }
            finally
            {
                _clients.TryRemove(client.Id, out _);
                client.Dispose();
                Log.Info($"ws closed ({_clients.Count})");
            }
        });

        await app.StartAsync();
        _cts = new CancellationTokenSource();
        _smtc.Changed += () =>
        {
            _smtcDirty = true;
            WakePollLoop();
        };
        _audio.DevicesChanged += () =>
        {
            // Re-read the outputs soon instead of up to 10 s later. Windows can fire these
            // many times a second (re-reading on each one cost a quarter of a
            // core), so a re-read waits at least 2 s after the previous one.
            _devicesDirty = true;
            WakePollLoop();
        };
        _ = Task.Run(() => PollLoop(_cts.Token));
        _ = Task.Run(() => BeaconLoop(_cts.Token));
        _ = Task.Run(() => DrainLane(_fastLane, _cts.Token));
        _ = Task.Run(() => DrainLane(_slowLane, _cts.Token));
        _ = Task.Run(() => DrainLane(_seekLane, _cts.Token));
        if (_config.AutoLaunchMusic && _uia.AppleMusicPid == 0)
        {
            _lastLaunchTick = Environment.TickCount64;
            _ = Task.Run(() =>
            {
                if (_uia.LaunchApp()) Log.Info("auto-launched Apple Music");
            });
        }
        Log.Info($"server listening on {BaseUrl} (local {LocalUrl})");
    }

    /// <summary>Called when the PC shows the pairing code; codes work for five minutes after.</summary>
    public void OpenPairing()
    {
        lock (_pairGate)
        {
            var wasClosed = DateTime.UtcNow > _pairOpenUntil;
            _pairOpenUntil = DateTime.UtcNow + PairWindow;
            if (wasClosed) Log.Info("pairing open for 5 minutes");
        }
    }

    /// <summary>
    /// Makes a new key and pairing code, so every paired device (a lost phone included)
    /// loses access and has to pair again. Connected remotes are dropped at once.
    /// </summary>
    public void UnpairAll()
    {
        lock (_pairGate)
        {
            _config.Token = Config.NewKey();
            _config.OlderDevices = false;
            _config.Devices.Clear();
            _config.BeaconKey = Config.NewKey();
            _config.PairCode = Config.NewCode();
            _config.Save();
            // Twice, so the backup copy holds the new key too and can never bring the old one back.
            _config.Save();
            _pairAttempts.Clear();
            _recentPairFailures.Clear();
        }
        foreach (var client in _clients.Values.ToArray())
        {
            _clients.TryRemove(client.Id, out _);
            client.Dispose();
        }
        Log.Warn("unpaired all devices: new key made, connected remotes dropped");
    }

    /// <summary>Raised (on a server thread) after a device pairs, with the device's name.</summary>
    public event Action<string>? Paired;

    public const string OlderDevicesId = "older";

    /// <summary>The paired devices for the tray menu. "Older devices" share the key from before per-device keys.</summary>
    public List<(string Id, string Name)> PairedDevices()
    {
        lock (_pairGate)
        {
            var list = _config.Devices.Select(d => (d.Id, $"{d.Name} (paired {d.PairedAt.ToLocalTime():d MMM})")).ToList();
            if (_config.OlderDevices != false) list.Insert(0, (OlderDevicesId, "Devices paired before December 2026"));
            return list;
        }
    }

    /// <summary>Removes one device's access (or the shared older key) and drops its connections.</summary>
    public void RemoveDevice(string id)
    {
        string? oldToken;
        lock (_pairGate)
        {
            if (id == OlderDevicesId)
            {
                oldToken = _config.Token;
                _config.Token = Config.NewKey();
                _config.OlderDevices = false;
            }
            else
            {
                var device = _config.Devices.FirstOrDefault(d => d.Id == id);
                if (device is null) return;
                oldToken = device.Token;
                _config.Devices.Remove(device);
            }
            // The removed device knew the beacon key; a new one stops it faking this PC's
            // beacon to lure the other remotes. Remotes still paired fetch the new one.
            _config.BeaconKey = Config.NewKey();
            _config.Save();
            // Twice, so the backup copy forgets the removed device too.
            _config.Save();
        }
        foreach (var client in _clients.Values.ToArray())
        {
            if (!SecureEquals(client.Token, oldToken)) continue;
            _clients.TryRemove(client.Id, out _);
            client.Dispose();
        }
        Log.Warn("removed a paired device (" + id + ")");
    }

    private int _stopped;

    public async Task StopAsync()
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0) return;
        _cts?.Cancel();
        foreach (var client in _clients.Values) client.Dispose();
        _clients.Clear();
        if (_app is not null) await _app.StopAsync();
    }

    private static string ResolveClientDir()
    {
        // Prefer the repository source client dir so edits show up without a rebuild.
        var source = FindSourceClientDir();
        if (source is not null)
        {
            Log.Info("client dir source: repository");
            return source;
        }

        var local = Path.Combine(AppContext.BaseDirectory, "client");
        if (Directory.Exists(local))
        {
            Log.Info("client dir source: output copy");
            return local;
        }
        var dev = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", "..", "client"));
        if (Directory.Exists(dev))
        {
            Log.Info("client dir source: dev walk-up");
            return dev;
        }
        Log.Warn("client dir source: none found, using " + local);
        return local;
    }

    private static string? FindSourceClientDir()
    {
        // Walk up from the app base dir looking for repo\client (index.html + app.js),
        // skipping anything inside bin or obj so the output copy is never mistaken for the source.
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var i = 0; i < 8 && dir is not null; i++, dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "client");
            if (IsInsideBuildOutput(candidate)) continue;
            if (!File.Exists(Path.Combine(candidate, "index.html"))) continue;
            if (!File.Exists(Path.Combine(candidate, "app.js"))) continue;
            return candidate;
        }
        return null;
    }

    private static bool IsInsideBuildOutput(string path)
    {
        foreach (var segment in path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
        {
            if (string.Equals(segment, "bin", StringComparison.OrdinalIgnoreCase) ||
                string.Equals(segment, "obj", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    private static string Clip(string? s, int max)
    {
        if (string.IsNullOrEmpty(s)) return "";
        s = s.Replace('\r', ' ').Replace('\n', ' ');
        return s.Length <= max ? s : s[..max] + "...";
    }

    private static string RequestToken(HttpContext ctx)
    {
        var token = ctx.Request.Headers["X-Token"].ToString();
        // Sockets and <img> requests cannot carry a header, so those send it in the address.
        if (string.IsNullOrEmpty(token)) token = ctx.Request.Query["t"].ToString();
        return token;
    }

    private bool Authorized(HttpContext ctx)
    {
        var token = RequestToken(ctx);
        if (string.IsNullOrEmpty(token)) return false;
        lock (_pairGate)
        {
            // Every key is compared (no early exit), so timing does not tell which one is close.
            var ok = SecureEquals(token, _config.Token);
            foreach (var device in _config.Devices) ok |= SecureEquals(token, device.Token);
            return ok;
        }
    }

    private static string DeviceName(string? sent, string userAgent)
    {
        var name = new string((sent ?? "").Where(c => !char.IsControl(c)).ToArray()).Trim();
        if (name.Length == 0)
        {
            name = userAgent.Contains("iPad", StringComparison.OrdinalIgnoreCase) ? "iPad"
                : userAgent.Contains("iPhone", StringComparison.OrdinalIgnoreCase) ? "iPhone"
                : userAgent.Contains("Android", StringComparison.OrdinalIgnoreCase) ? "Android phone"
                : userAgent.Contains("Windows", StringComparison.OrdinalIgnoreCase) ? "Windows browser"
                : "Device";
        }
        return name.Length > 40 ? name[..40] : name;
    }

    // Home networks (10.x, 172.16-31.x, 192.168.x), Tailscale (100.64-127.x), link-local
    // and this PC. IPv6: loopback, link-local fe80::/10 and unique-local fc00::/7.
    private static bool IsLocalNetwork(IPAddress? address)
    {
        if (address is null) return false;
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (IPAddress.IsLoopback(address)) return true;
        var b = address.GetAddressBytes();
        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            return b[0] == 10
                || (b[0] == 172 && b[1] >= 16 && b[1] <= 31)
                || (b[0] == 192 && b[1] == 168)
                || (b[0] == 100 && b[1] >= 64 && b[1] <= 127)
                || (b[0] == 169 && b[1] == 254);
        }
        if (address.AddressFamily == AddressFamily.InterNetworkV6)
            return address.IsIPv6LinkLocal || (b[0] & 0xFE) == 0xFC;
        return false;
    }

    private static bool SecureEquals(string? a, string? b)
    {
        if (a is null || b is null) return false;
        return System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(
            Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));
    }

    // Browsers on the PC's own page send a matching Origin; the Android shell sends none
    // or "null". Any other web origin is a different site trying to borrow the socket.
    private static bool OriginAllowed(HttpContext ctx)
    {
        var origin = ctx.Request.Headers.Origin.ToString();
        if (string.IsNullOrEmpty(origin) || origin == "null") return true;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var parsed)) return false;
        if (parsed.Scheme == Uri.UriSchemeFile) return true;
        return string.Equals(parsed.Authority, ctx.Request.Host.Value, StringComparison.OrdinalIgnoreCase);
    }

    private void MarkGate(string holder)
    {
        _gateHolder = holder;
        Interlocked.Exchange(ref _gateHeldSince, Environment.TickCount64);
    }

    private void ReleaseGate()
    {
        Interlocked.Exchange(ref _gateHeldSince, 0);
        _windowGate.Release();
    }

    private double GateAgeSeconds()
    {
        var since = Interlocked.Read(ref _gateHeldSince);
        return since == 0 ? 0 : (Environment.TickCount64 - since) / 1000.0;
    }

    // A call into Apple Music's window that has not come back in 2 minutes never will
    // (Apple Music hung). Nothing can cancel it, so exit and let the watchdog task start a
    // fresh host within a minute instead of leaving every window command dead.
    private void CheckGateStuck()
    {
        var since = Interlocked.Read(ref _gateHeldSince);
        if (since == 0 || Environment.TickCount64 - since < GateStuckMs) return;
        Log.Warn($"window gate stuck: '{_gateHolder}' has held Apple Music's window for {GateAgeSeconds():F0}s; exiting so the watchdog restarts the host");
        Environment.Exit(3);
    }

    private async Task PollLoop(CancellationToken token)
    {
        var statsAt = DateTime.UtcNow;
        var cpuAt = Process.GetCurrentProcess().TotalProcessorTime;
        var lastPoll = DateTime.MinValue;
        string? lastBroadcastKey = null;
        while (!token.IsCancellationRequested)
        {
            try
            {
                // A connected remote gets the fast 4x/s check. With nobody watching, once a second
                // while music plays (keeps the clock locked for when a remote opens, and the
                // played-cover save), and only a 10 s safety check while paused, stopped or closed:
                // Windows events (play, pause, song, session) wake the loop at once either way, so
                // a change on the PC never waits for the next tick.
                var pollInterval = !_clients.IsEmpty ? 250 : _smtc.Playing ? 1000 : IdlePollMs;
                if (_smtcDirty || (DateTime.UtcNow - lastPoll).TotalMilliseconds >= pollInterval)
                {
                    _smtcDirty = false;
                    lastPoll = DateTime.UtcNow;
                    var refreshStart = Stopwatch.GetTimestamp();
                    await _smtc.RefreshAsync();
                    _statRefreshes++;
                    _statRefreshTicks += Stopwatch.GetTimestamp() - refreshStart;
                    if (_smtc.Track is not null && _smtc.Track.Id != _lastTrackKey)
                    {
                        _lastTrackKey = _smtc.Track.Id;
                        _trackChangedAt = DateTime.UtcNow;
                        _ = RefreshArtworkAsync(_smtc.Track);
                        _uia.InvalidateAppleQueue(songMovedOn: true);
                    }
                    else if (_smtc.Track is not null && _currentArtVersion != _smtc.TrackVersion)
                    {
                        // The cover arrived (or changed) after the title did.
                        _ = RefreshArtworkAsync(_smtc.Track);
                    }
                    else if (_smtc.Track is not null && _currentArtUrl is null &&
                             _currentArtVersion == _smtc.TrackVersion &&
                             (DateTime.UtcNow - _lastArtRetry).TotalSeconds > 15)
                    {
                        _lastArtRetry = DateTime.UtcNow;
                        _ = RefreshArtworkAsync(_smtc.Track);
                    }

                    // Windows can still be showing the last song's cover for the first few
                    // seconds, so a cover is only saved once the song has been on for a while.
                    if (_smtc.Track is { } playing && playing.Id != _playedArtSavedId && _smtc.Playing &&
                        _smtc.Artwork is { Length: > 0 } cover && !_smtc.ArtworkUnsure && (DateTime.UtcNow - _trackChangedAt).TotalSeconds > 12)
                    {
                        _playedArtSavedId = playing.Id;
                        _catalog.RememberPlayedArt(playing, cover);
                    }

                    if (_config.AutoAdvance && _smtc.Track is not null && _smtc.Status == "Stopped")
                    {
                        _queue.TryAutoAdvance(_smtc.Track, true, PlayQueuedTrackAsync);
                    }
                }

                if (!_clients.IsEmpty && !_peeking && (DateTime.UtcNow - _lastPeekAt).TotalMilliseconds >= 2000)
                {
                    _lastPeekAt = DateTime.UtcNow;
                    _peeking = true;
                    _ = Task.Run(() =>
                    {
                        try
                        {
                            // Songs queued on the PC show up on the remote without a manual refresh.
                            if (_uia.PeekQueueChanged())
                            {
                                var json = WsMessage.Signal(WsMessage.QueueChanged);
                                foreach (var client in _clients.Values.ToArray()) client.EnqueueNotice(json);
                            }
                        }
                        catch (Exception ex) { Log.Warn("queue peek: " + ex.Message); }
                        finally { _peeking = false; }
                    });
                }

                // Building state reads audio devices and volumes, so skip it when nobody is connected
                // (a new connection gets a fresh BuildState on its own).
                if (!_clients.IsEmpty)
                {
                    // Buffering is in the key so the moment the music is heard again goes out at once.
                    var key = $"{_smtc.Track?.Id}|{_smtc.Status}|{_currentArtUrl}|{_smtc.ClockSnapshot().Buffering}";
                    var broadcastInterval = _smtc.Playing ? 250 : 1000;
                    if (key != lastBroadcastKey || (DateTime.UtcNow - _lastBroadcastAt).TotalMilliseconds >= broadcastInterval)
                    {
                        lastBroadcastKey = key;
                        _lastBroadcastAt = DateTime.UtcNow;
                        var buildStart = Stopwatch.GetTimestamp();
                        var state = BuildState();
                        BroadcastState(WsMessage.StateJson(state));
                        _statBroadcasts++;
                        _statBroadcastTicks += Stopwatch.GetTimestamp() - buildStart;
                    }
                }
                else
                {
                    lastBroadcastKey = null;
                }

                CheckGateStuck();
                if ((DateTime.UtcNow - statsAt).TotalSeconds >= 60)
                {
                    var cpuNow = Process.GetCurrentProcess().TotalProcessorTime;
                    var span = (DateTime.UtcNow - statsAt).TotalSeconds;
                    if (!_clients.IsEmpty || _statRefreshes > 120)
                    {
                        Log.Info($"poll stats ({span:F0}s, {_clients.Count} remote(s)): {_statRefreshes} refreshes avg {Ms(_statRefreshTicks, _statRefreshes):F1} ms, " +
                                 $"{_statBroadcasts} broadcasts avg {Ms(_statBroadcastTicks, _statBroadcasts):F1} ms (total ms: devices {Ms(_statDevicesTicks, 1):F0}, app volume {Ms(_statAppVolTicks, 1):F0}, system audio {Ms(_statSysAudioTicks, 1):F0}), host CPU {(cpuNow - cpuAt).TotalSeconds / span * 100:F1}% of one core; device events: {_audio.TakeEventCounts()}");
                    }
                    statsAt = DateTime.UtcNow;
                    cpuAt = cpuNow;
                    _statRefreshes = 0; _statRefreshTicks = 0; _statBroadcasts = 0; _statBroadcastTicks = 0; _statDevicesTicks = 0; _statAppVolTicks = 0; _statSysAudioTicks = 0;
                }
            }
            catch (Exception ex)
            {
                Log.Warn("poll loop: " + ex.Message);
            }

            // A Windows play/pause or track event (or a remote connecting) wakes the loop at once
            // instead of on the next tick. With no remote, sleep until the next check is due
            // rather than waking 4x a second to find nothing to do.
            var wait = 100;
            if (_clients.IsEmpty)
            {
                var due = (_smtc.Playing ? 1000 : IdlePollMs) - (DateTime.UtcNow - lastPoll).TotalMilliseconds;
                wait = (int)Math.Clamp(due, 20, IdlePollMs);
            }
            await _pollWake.WaitAsync(wait, token);
        }
    }

    // Safety re-read while nothing plays and nobody watches; events cover the real changes.
    private const int IdlePollMs = 10_000;

    private void WakePollLoop()
    {
        try { if (_pollWake.CurrentCount == 0) _pollWake.Release(); }
        catch (SemaphoreFullException) { }
    }

    private static double Ms(long ticks, int count) =>
        count == 0 ? 0 : ticks * 1000.0 / Stopwatch.Frequency / count;

    private async Task RefreshArtworkAsync(TrackDto track)
    {
        var version = _smtc.TrackVersion;
        _currentArtVersion = version;
        _currentArtUrl = null;
        try
        {
            if (_smtc.Artwork is { Length: > 0 })
            {
                _currentArtUrl = "/art/live?v=" + version;
                return;
            }
            var art = await _catalog.FindArtworkAsync(track.Title, track.Artist, track.Album);
            if (_smtc.TrackVersion != version) return;
            _currentArtUrl = art;
        }
        catch (Exception ex) { Log.WarnEvery("art.lookup", "artwork lookup failed: " + ex.Message); }
    }


    private bool VerifiedPlaying(string? beforeId)
    {
        if (!_smtc.Playing) return false;
        var id = _smtc.Track?.Id;
        if (id != beforeId || _smtc.PositionSeconds < 10) return true;
        // Same track past 10 s: the playlist was already playing and the flow only re-pressed Play.
        // That is a success when shuffle is active.
        if (beforeId is null || id is null) return false;
        var toggles = _uia.ToggleStates();
        var shuffleOn = toggles.Shuffle != ShuffleMode.Unknown ? toggles.Shuffle == ShuffleMode.On : _smtc.Shuffle;
        return shuffleOn;
    }

    private async Task<bool> PlaylistStartedAsync(string? beforeId)
    {
        for (var i = 0; i < 20; i++)
        {
            await _smtc.RefreshAsync();
            if (VerifiedPlaying(beforeId)) return true;
            await Task.Delay(400);
        }
        return false;
    }

    // Starting a playlist clears shuffle, and Apple Music tells Windows that shuffle is
    // unsupported, so the player's own button is the only way to set it and read it back.
    private async Task<bool> EnsureShuffleAsync()
    {
        for (var attempt = 0; attempt < 3; attempt++)
        {
            await Task.Delay(350);
            if (_uia.ShuffleState(false) == ShuffleMode.On) return true;
            if (!_uia.ToggleShuffle()) return false;
        }
        await Task.Delay(350);
        return _uia.ShuffleState(false) == ShuffleMode.On;
    }

    // Called from the poll loop, command lanes and socket connects at once; the caches
    // and version counter below are plain fields, so serialise them.
    private StateDto BuildState()
    {
        lock (_stateGate) return BuildStateUnlocked();
    }

    private StateDto BuildStateUnlocked()
    {
        _version++;

        var deviceAge = (DateTime.UtcNow - _stateCacheAt).TotalSeconds;
        if (deviceAge > 10 || (_devicesDirty && deviceAge > 2))
        {
            _devicesDirty = false;
            var t0 = Stopwatch.GetTimestamp();
            // A failed read returns an empty list; keep the last good one rather than blank the remote.
            var fresh = _audio.GetDevices();
            if (fresh.Count > 0 || _deviceCache.Count == 0) _deviceCache = fresh;
            else _devicesDirty = true;
            _statDevicesTicks += Stopwatch.GetTimestamp() - t0;
            _stateCacheAt = DateTime.UtcNow;
        }

        if ((DateTime.UtcNow - _appVolumeAt).TotalSeconds > 1)
        {
            var t0 = Stopwatch.GetTimestamp();
            _appVolumeCache = _audio.GetAppVolume(_uia.AppleMusicPid) ?? 1;
            _statAppVolTicks += Stopwatch.GetTimestamp() - t0;
            _appVolumeAt = DateTime.UtcNow;
        }

        if ((DateTime.UtcNow - _audioStateAt).TotalSeconds > 1)
        {
            var t0 = Stopwatch.GetTimestamp();
            _systemVolumeCache = _audio.GetSystemVolume();
            _systemMuteCache = _audio.GetSystemMute();
            _outputNameCache = _audio.GetDefaultName();
            _statSysAudioTicks += Stopwatch.GetTimestamp() - t0;
            _audioStateAt = DateTime.UtcNow;
        }

        var track = _smtc.Track is null ? null : new TrackDto
        {
            Id = _smtc.Track.Id,
            Title = _smtc.Track.Title,
            Artist = _smtc.Track.Artist,
            Album = _smtc.Track.Album,
            Duration = _smtc.Duration.TotalSeconds > 0 ? _smtc.Duration.TotalSeconds : _smtc.Track.Duration,
            Art = _currentArtVersion == _smtc.TrackVersion ? _currentArtUrl : null,
            Url = _smtc.Track.Url,
        };

        var toggles = _uia.CachedToggleStates();
        var shuffle = toggles.Shuffle != ShuffleMode.Unknown ? toggles.Shuffle : (_smtc.Shuffle ? ShuffleMode.On : ShuffleMode.Off);
        var repeat = toggles.Repeat != RepeatMode.Unknown ? toggles.Repeat : _smtc.Repeat;
        var clock = _smtc.ClockSnapshot();

        return new StateDto
        {
            Connected = _smtc.Connected,
            Playing = _smtc.Playing,
            Status = _smtc.Status,
            Position = clock.Position,
            PlaybackRate = clock.Rate,
            ClockRev = clock.Revision,
            Buffering = clock.Buffering,
            SeekId = clock.SeekId,
            Duration = _smtc.Duration.TotalSeconds,
            Track = track,
            Shuffle = shuffle == ShuffleMode.On,
            Repeat = repeat,
            AppVolume = _appVolumeCache,
            SystemVolume = _systemVolumeCache,
            Muted = _systemMuteCache,
            OutputName = _outputNameCache,
            Outputs = _deviceCache,
            Queue = _queue.Snapshot(),
            Version = _version,
            SentAt = DateTimeOffset.UtcNow,
        };
    }

    private void BroadcastState(string json)
    {
        foreach (var client in _clients.Values.ToArray()) client.EnqueueState(json);
    }

    private void PushState()
    {
        try
        {
            var state = BuildState();
            _lastBroadcastAt = DateTime.UtcNow;
            BroadcastState(WsMessage.StateJson(state));
        }
        catch (Exception ex)
        {
            Log.Warn("push state: " + ex.Message);
        }
    }

    private Task NoticeAsync(string message, string kind = NoticeKind.Info)
    {
        var json = WsMessage.NoticeJson(message, kind);
        foreach (var client in _clients.Values.ToArray()) client.EnqueueNotice(json);
        return Task.CompletedTask;
    }

    private async Task ReceiveLoop(WsClient client)
    {
        var buffer = new byte[16 * 1024];
        using var message = new MemoryStream();
        while (client.Socket.State == WebSocketState.Open)
        {
            var result = await client.Socket.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                await client.Socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None);
                break;
            }
            // Fragments can split a multi-byte character, so decode only the whole message.
            if (message.Length + result.Count > MaxClientMessageBytes)
            {
                await client.Socket.CloseAsync(WebSocketCloseStatus.MessageTooBig, "message too large", CancellationToken.None);
                break;
            }
            message.Write(buffer, 0, result.Count);
            if (!result.EndOfMessage) continue;

            var payload = Encoding.UTF8.GetString(message.GetBuffer(), 0, (int)message.Length);
            message.SetLength(0);
            Dispatch(payload);
        }
    }

    private void Dispatch(string payload)
    {
        try
        {
            var command = Json.Deserialize<CommandDto>(payload);
            if (command is null) return;
            EnqueueCommand(command);
        }
        catch (Exception ex)
        {
            Log.Warn("bad command: " + ex.Message);
        }
    }

    // True once Apple Music reports a position, stamped after the seek, near the target.
    private async Task<bool> SeekLandedAsync(double seconds, DateTimeOffset appliedAt)
    {
        var deadline = DateTimeOffset.Now.AddSeconds(2.5);
        while (DateTimeOffset.Now < deadline)
        {
            await Task.Delay(120);
            await _smtc.RefreshAsync();
            var (reported, stamp) = _smtc.LastReport;
            if (stamp > appliedAt && reported >= seconds - 2.5 && reported <= seconds + 3.5) return true;
        }
        return false;
    }

    // Each lane runs in order so volume drags land on the final value. Anything that goes
    // through Apple Music's window can take seconds, so it must stay out of the fast lane;
    // seek gets its own lane where only the newest position survives.
    private void EnqueueCommand(CommandDto command)
    {
        var lane = command.Cmd == Commands.Seek ? _seekLane : Commands.IsSlow(command.Cmd) ? _slowLane : _fastLane;
        lane.Writer.TryWrite(command);
    }

    private async Task DrainLane(Channel<CommandDto> lane, CancellationToken token)
    {
        try
        {
            await foreach (var command in lane.Reader.ReadAllAsync(token)) await HandleCommandAsync(command);
        }
        catch (OperationCanceledException) { }
    }

    private static bool DrivesAppleMusicWindow(string cmd) => cmd is
        Commands.PlayPlaylist or Commands.QueueAdd or Commands.QueuePlayNow or Commands.QueuePlayApple;

    private static bool NeedsWindowGate(string cmd) => DrivesAppleMusicWindow(cmd) || cmd is
        Commands.Seek or Commands.Shuffle or Commands.Repeat or Commands.OpenApp or Commands.RefreshQueue or Commands.QueueRemoveApple;

    private async Task HandleCommandAsync(CommandDto command)
    {
        var gated = NeedsWindowGate(command.Cmd);
        if (gated)
        {
            if (!await _windowGate.WaitAsync(GateWait))
            {
                Log.Warn($"cmd: {command.Cmd} dropped, Apple Music's window has been busy with '{_gateHolder}' for {GateAgeSeconds():F0}s");
                await NoticeAsync("Apple Music is busy, try again in a moment", NoticeKind.Error);
                return;
            }
            MarkGate(command.Cmd);
        }
        (bool, IntPtr, bool)? trayWork = null;
        try
        {
            if (DrivesAppleMusicWindow(command.Cmd)) trayWork = await Task.Run(_uia.BeginTrayWork);
            Log.Info("cmd: " + command.Cmd);

            if (NeedsAppleMusic(command.Cmd) && _config.AutoLaunchMusic && _uia.AppleMusicPid == 0 && ShouldLaunchMusic())
            {
                var opened = await Task.Run(() => _uia.LaunchApp());
                if (opened)
                {
                    await NoticeAsync("Opening Apple Music…");
                    for (var i = 0; i < 10 && !_smtc.Connected; i++)
                    {
                        await Task.Delay(300);
                        await _smtc.RefreshAsync();
                    }
                }
            }

            switch (command.Cmd)
            {
                case Commands.Play: await _smtc.PlayAsync(); await _smtc.RefreshAsync(); break;
                case Commands.Pause: await _smtc.PauseAsync(); await _smtc.RefreshAsync(); break;
                case Commands.Toggle: await _smtc.ToggleAsync(); await _smtc.RefreshAsync(); break;
                case Commands.Next: await _smtc.NextAsync(); await _smtc.RefreshAsync(); _uia.InvalidateAppleQueue(songMovedOn: true); break;
                case Commands.Prev: await _smtc.PreviousAsync(); await _smtc.RefreshAsync(); _uia.InvalidateAppleQueue(); break;
                case Commands.Stop: await _smtc.StopAsync(); await _smtc.RefreshAsync(); break;

                case Commands.SeekAnchor:
                    if (command.Value is not null && (command.TrackId is null || command.TrackId == _smtc.Track?.Id))
                    {
                        // The jump happened inside Apple Music a moment ago. Anchoring to it like
                        // our own seek keeps Apple's first fresh report from being read as a
                        // tick old (that put lyrics about a second ahead after a line tap).
                        _smtc.AnchorSeek(Math.Max(0, command.Value.Value), DateTimeOffset.Now, command.Id);
                        Log.Info($"seek: anchored to Apple's own jump at {command.Value.Value:F2}s");
                    }
                    break;

                case Commands.Seek:
                    if (command.Value is not null)
                    {
                        if (command.TrackId is not null && command.TrackId != _smtc.Track?.Id) break;
                        var fraction = Math.Clamp(command.Value.Value, 0, 1);
                        var total = _smtc.Duration.TotalSeconds > 0
                            ? _smtc.Duration.TotalSeconds
                            : (_smtc.Track?.Duration ?? 0);
                        var seconds = fraction * total;
                        // Fast route first: the remembered scrubber, with Apple Music left in the
                        // tray. It is checked against Apple Music's own position reports, and
                        // only a miss falls back to briefly showing the window off-screen.
                        var appliedAt = DateTimeOffset.MinValue;
                        var hidden = await Task.Run(() => _uia.TrySeekHidden(fraction, at => { appliedAt = at; _smtc.AnchorSeek(seconds, at, command.Id); }));
                        var uiaOk = false;
                        if (hidden)
                        {
                            uiaOk = await SeekLandedAsync(seconds, appliedAt);
                            _uia.HiddenSeekResult(uiaOk);
                            Log.Info($"seek: hidden route {(uiaOk ? "moved the music" : "missed")}");
                        }
                        if (!uiaOk) uiaOk = await Task.Run(() => _uia.Seek(fraction, at => _smtc.AnchorSeek(seconds, at, command.Id)));
                        await Task.Delay(200);
                        await _smtc.RefreshAsync();
                        Log.Info($"seek: want {seconds:F1}/{total:F1} uia={uiaOk} ({_uia.LastError ?? "ok"}) now {_smtc.PositionSeconds:F1}");
                        // A stale timeline is not evidence that SetValue failed. Sending
                        // a second seek here restarted playback and its clock again.
                        if (total > 0 && !uiaOk)
                        {
                            await _smtc.SeekAsync(seconds, command.Id);
                            await Task.Delay(200);
                            await _smtc.RefreshAsync();
                        }
                    }
                    break;

                case Commands.Volume:
                    if (command.Value is not null) _audio.SetAppVolume(_uia.AppleMusicPid, command.Value.Value);
                    _appVolumeAt = DateTime.MinValue;
                    break;

                case Commands.SysVolume:
                    if (command.Value is not null) _audio.SetSystemVolume(command.Value.Value);
                    break;

                case Commands.Mute:
                    _audio.SetSystemMute(!_audio.GetSystemMute());
                    break;

                case Commands.Output:
                    if (!string.IsNullOrEmpty(command.Id))
                    {
                        if (_audio.SetDefault(command.Id))
                        {
                            _stateCacheAt = DateTime.MinValue;
                            await NoticeAsync("Output switched to " + (_audio.GetDefaultName() ?? "device"));
                        }
                        else
                        {
                            await NoticeAsync("Could not switch output: " + (_audio.LastError ?? "unknown error"), NoticeKind.Error);
                        }
                    }
                    break;

                case Commands.Shuffle:
                    if (_uia.ToggleShuffle())
                    {
                        _uia.ToggleStates(true);
                    }
                    else
                    {
                        var next = !_smtc.Shuffle;
                        await _smtc.SetShuffleAsync(next);
                        _uia.ToggleStates(true);
                    }
                    break;

                case Commands.Repeat:
                    if (_uia.CycleRepeat())
                    {
                        await Task.Delay(250);
                        _uia.ToggleStates(true);
                    }
                    else
                    {
                        var next = _smtc.Repeat switch { RepeatMode.Off => RepeatMode.All, RepeatMode.All => RepeatMode.One, _ => RepeatMode.Off };
                        await _smtc.SetRepeatAsync(next);
                        _uia.ToggleStates(true);
                    }
                    break;

                case Commands.OpenApp:
                    if (!_uia.OpenApp()) await NoticeAsync("Could not open Apple Music", NoticeKind.Error);
                    break;

                case Commands.PlayPlaylist:
                    {
                        var playlist = string.IsNullOrWhiteSpace(command.Query) ? _config.QuickPlaylist : command.Query!;
                        if (string.IsNullOrWhiteSpace(playlist))
                        {
                            await NoticeAsync("No shuffle playlist set. Put its name in QuickPlaylist in config.json (tray menu, Open logs).", NoticeKind.Error);
                            break;
                        }
                        var beforeId = _smtc.Track?.Id;

                        var started = await Task.Run(() => _uia.PlayPlaylist(playlist));
                        if (started) started = await PlaylistStartedAsync(beforeId);

                        if (!started)
                        {
                            // "playlist page not ready" means every UIA path was already tried;
                            // that failure is not transient, so do not run the whole flow again.
                            if (_uia.PlaylistPathsExhausted)
                            {
                                Log.Warn("playPlaylist: all paths exhausted on first attempt, not retrying");
                            }
                            else
                            {
                                Log.Warn("playPlaylist: not verified for '" + playlist + "', retrying once; last error: " + (_uia.LastError ?? "none"));
                                started = await Task.Run(() => _uia.PlayPlaylist(playlist));
                                if (started) started = await PlaylistStartedAsync(beforeId);
                            }
                        }

                        if (started)
                        {
                            // The quiet route already settled shuffle while it could reach the
                            // controls; checking again here would bring the window back out.
                            var shuffleOn = _uia.LastShuffleOn ?? await EnsureShuffleAsync();
                            // Starting a list always lands on its first track, so move off it.
                            if (shuffleOn) await _smtc.NextAsync();
                            await _smtc.RefreshAsync();
                            _uia.ToggleStates(true);
                            _uia.InvalidateAppleQueue();
                            Log.Info($"playPlaylist: verified, shuffle={shuffleOn}");
                            await NoticeAsync($"Shuffling {playlist}", NoticeKind.Info);
                        }
                        else
                        {
                            Log.Warn($"playPlaylist: failed for '{playlist}': " + (_uia.LastError ?? "unknown error"));
                            await NoticeAsync($"Could not start {playlist}: {_uia.LastError ?? "unknown error"}", NoticeKind.Error);
                        }
                    }
                    break;

                case Commands.RefreshQueue:
                    _uia.InvalidateAppleQueue();
                    await Task.Run(() => _uia.ReadAppleQueue(true, false, _smtc.Track));
                    break;

                case Commands.QueueAdd:
                    if (command.Track is not null)
                    {
                        var playNext = string.Equals(command.Position, "next", StringComparison.OrdinalIgnoreCase);
                        var addedToApple = await Task.Run(() => _uia.AddToAppleQueue(command.Track, playNext));
                        if (addedToApple)
                        {
                            _uia.InvalidateAppleQueue();
                            await NoticeAsync((playNext ? "Playing next: " : "Added to queue: ") + command.Track.Title);
                        }
                        else
                        {
                            _queue.Add(command.Track, playNext);
                            await NoticeAsync("Saved to the app queue (Apple Music did not accept it)");
                        }
                    }
                    break;

                case Commands.QueuePlayApple:
                    if (command.Track is not null)
                    {
                        var target = command.Track;
                        var queue = _uia.PeekAppleQueue();
                        var current = _smtc.Track;
                        var currentIndex = current is null ? -1 : queue.FindIndex((item) => TrackMatch.SameSong(item.Track, current));
                        var targetIndex = command.Index ?? -1;
                        var forward = true;
                        var steps = 0;
                        if (targetIndex >= 0 && currentIndex >= 0)
                        {
                            var delta = targetIndex - currentIndex;
                            forward = delta > 0;
                            steps = Math.Abs(delta);
                        }
                        else if (targetIndex >= 0)
                        {
                            forward = true;
                            steps = targetIndex + 1;
                        }

                        var moved = steps == 0 && TrackMatch.SameSong(current, target);
                        // Each skip is a quarter second with Apple Music's window held, so a far
                        // jump would hold it long enough to trip the stuck-window check. Far
                        // songs are opened directly instead.
                        if (steps > MaxQueueSkips)
                        {
                            Log.Info($"queue jump of {steps} songs: too far to skip, opening the song directly");
                            steps = 0;
                        }
                        for (var i = 0; i < steps && !moved; i++)
                        {
                            var ok = forward ? await _smtc.NextAsync() : await _smtc.PreviousAsync();
                            if (!ok) break;
                            await Task.Delay(260);
                            moved = i == steps - 1;
                        }
                        if (steps > 0 && moved)
                        {
                            await Task.Delay(350);
                            await _smtc.RefreshAsync();
                            moved = TrackMatch.SameSong(_smtc.Track, target);
                        }

                        if (!moved)
                        {
                            var played = await Task.Run(() => _uia.PlayInAppleMusic(target));
                            if (!played) await NoticeAsync("Could not play that queue item", NoticeKind.Error);
                        }
                        _uia.InvalidateAppleQueue();
                    }
                    break;

                case Commands.QueuePlayNow:
                    if (command.Track is not null)
                    {
                        var target = command.Track;
                        if (!string.IsNullOrEmpty(command.Id))
                        {
                            var item = _queue.SetCurrent(command.Id);
                            if (item is not null) target = item.Track;
                        }

                        var played = await Task.Run(() => _uia.PlayInAppleMusic(target));
                        if (played)
                        {
                            await NoticeAsync("Playing " + target.Title);
                        }
                        else
                        {
                            await PlayTrackAsync(target);
                            await NoticeAsync("Opened the song in Apple Music. It did not start on its own.", NoticeKind.Error);
                        }
                    }
                    break;

                case Commands.QueueRemove:
                    if (!string.IsNullOrEmpty(command.Id)) _queue.Remove(command.Id);
                    break;

                case Commands.QueueRemoveApple:
                    if (command.Track is not null)
                    {
                        var removed = await Task.Run(() => _uia.RemoveFromAppleQueue(command.Track));
                        if (removed)
                        {
                            _uia.InvalidateAppleQueue();
                            await Task.Run(() => _uia.ReadAppleQueue(true, false, _smtc.Track));
                            await NoticeAsync("Removed from Apple Music's queue");
                        }
                        else
                        {
                            await NoticeAsync("Could not remove that item from Apple Music", NoticeKind.Error);
                        }
                    }
                    break;

                case Commands.QueueMove:
                    if (!string.IsNullOrEmpty(command.Id) && command.To is not null)
                        _queue.Move(command.Id, command.To.Value);
                    break;

                case Commands.QueueClear:
                    _queue.Clear();
                    break;
                default:
                    Log.Warn("cmd: unknown command " + command.Cmd);
                    break;
            }
        }
        catch (Exception ex)
        {
            Log.Warn("command failed: " + ex.Message);
            await NoticeAsync("Command failed: " + ex.Message, NoticeKind.Error);
        }
        finally
        {
            try
            {
                if (trayWork is { } work) await Task.Run(() => _uia.EndTrayWork(work));
            }
            finally
            {
                if (gated) ReleaseGate();
            }
            PushState();
        }
    }

    private static bool NeedsAppleMusic(string cmd) => cmd switch
    {
        // Pause, Stop, Seek and Volume mean nothing to a closed player, so they never open it.
        Commands.Play or Commands.Toggle or Commands.Next or Commands.Prev or Commands.Shuffle or Commands.Repeat or Commands.QueueAdd or Commands.QueuePlayNow or Commands.QueuePlayApple or
        Commands.QueueRemoveApple or Commands.PlayPlaylist or Commands.RefreshQueue => true,
        _ => false,
    };

    private bool ShouldLaunchMusic()
    {
        if (!_config.AutoLaunchMusic) return false;
        var now = Environment.TickCount64;
        if (now - Interlocked.Read(ref _lastLaunchTick) < 12000) return false;
        Interlocked.Exchange(ref _lastLaunchTick, now);
        return true;
    }

    // Auto-advance needs real playback, and a music.apple.com link only opens the
    // song's page. The link stays as the fallback so the queue still moves visibly.
    private async Task<bool> PlayQueuedTrackAsync(TrackDto track)
    {
        if (!await _windowGate.WaitAsync(GateWait))
        {
            Log.Warn("auto-advance skipped: Apple Music's window is busy with '" + _gateHolder + "'");
            return false;
        }
        MarkGate("auto-advance");
        (bool, IntPtr, bool)? trayWork = null;
        try
        {
            trayWork = await Task.Run(_uia.BeginTrayWork);
            if (await Task.Run(() => _uia.PlayInAppleMusic(track)))
            {
                await NoticeAsync("Playing " + track.Title);
                return true;
            }
        }
        catch (Exception ex)
        {
            Log.Warn("auto-advance failed: " + ex.Message);
        }
        finally
        {
            try
            {
                if (trayWork is { } work) await Task.Run(() => _uia.EndTrayWork(work));
            }
            finally
            {
                ReleaseGate();
            }
        }
        var opened = await PlayTrackAsync(track);
        await NoticeAsync("Opened the song in Apple Music. It did not start on its own.", NoticeKind.Error);
        return opened;
    }

    private Task<bool> PlayTrackAsync(TrackDto track)
    {
        var url = Launcher.AppleUri(track.Url);
        if (url is null)
        {
            Log.Warn("refused url for track " + track.Title);
            return Task.FromResult(false);
        }
        return Task.FromResult(Launcher.OpenUrl(url.AbsoluteUri));
    }

    private async Task BeaconLoop(CancellationToken token)
    {
        using var udp = new UdpClient { EnableBroadcast = true };
        var endpoint = new IPEndPoint(IPAddress.Broadcast, _config.BeaconPort);
        var beaconFailing = false;
        while (!token.IsCancellationRequested)
        {
            try
            {
                var ip = _config.LanIp();
                var message = $"AMR1|{Environment.MachineName}|{ip}|{_config.Port}";
                // Signed with the beacon key paired remotes hold, so a remote only follows a
                // beacon this PC really sent (a copy replayed elsewhere still names this PC's address).
                var sig = Convert.ToHexString(System.Security.Cryptography.HMACSHA256.HashData(
                    Encoding.UTF8.GetBytes(_config.BeaconKey), Encoding.UTF8.GetBytes(message))).ToLowerInvariant()[..32];
                var bytes = Encoding.UTF8.GetBytes(message + "|" + sig);
                await udp.SendAsync(bytes, bytes.Length, endpoint);
                // Also send to the subnet's own broadcast address in case 255.255.255.255 is blocked.
                var subnet = SubnetBroadcast(ip);
                if (subnet is not null)
                    await udp.SendAsync(bytes, bytes.Length, new IPEndPoint(subnet, _config.BeaconPort));
                if (beaconFailing) { beaconFailing = false; Log.Info("beacon: sending again"); }
            }
            catch (SocketException ex)
            {
                if (!beaconFailing) { beaconFailing = true; Log.Warn("beacon: send failed (" + ex.Message + "), will keep trying"); }
            }
            catch (Exception ex) when (ex is not OperationCanceledException) { Log.WarnEvery("beacon.other", "beacon: " + ex.Message); }
            await Task.Delay(2500, token);
        }
    }

    // The broadcast address of the network that holds this address, from its real mask.
    private static IPAddress? SubnetBroadcast(string ip)
    {
        if (!IPAddress.TryParse(ip, out var address)) return null;
        try
        {
            foreach (var ni in System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces())
            foreach (var unicast in ni.GetIPProperties().UnicastAddresses)
            {
                if (!unicast.Address.Equals(address) || unicast.IPv4Mask is null) continue;
                var a = address.GetAddressBytes();
                var m = unicast.IPv4Mask.GetAddressBytes();
                if (m.All(x => x == 0)) return null;
                for (var i = 0; i < 4; i++) a[i] = (byte)(a[i] | ~m[i]);
                return new IPAddress(a);
            }
        }
        catch (Exception ex) { Log.WarnEvery("beacon.mask", "beacon: could not read the network mask: " + ex.Message); }
        return null;
    }

    private sealed class WsClient : IDisposable
    {
        private const int MaxPendingNotices = 32;
        // State is a latest-wins snapshot; notices are events and must all arrive.
        private string? _latestState;
        private readonly ConcurrentQueue<string> _notices = new();
        private readonly Channel<bool> _wake = Channel.CreateBounded<bool>(new BoundedChannelOptions(1)
        {
            FullMode = BoundedChannelFullMode.DropWrite,
            SingleReader = true,
            SingleWriter = false,
        });
        private readonly CancellationTokenSource _cts = new();
        private readonly Task _sender;
        public Guid Id { get; } = Guid.NewGuid();
        public WebSocket Socket { get; }
        // The key it connected with, so removing a device can drop its open connections.
        public string Token { get; }
        private int _disposed;

        public WsClient(WebSocket socket, string token)
        {
            Socket = socket;
            Token = token;
            _sender = Task.Run(SendLoopAsync);
        }

        public void EnqueueState(string json)
        {
            if (Socket.State != WebSocketState.Open) return;
            Interlocked.Exchange(ref _latestState, json);
            _wake.Writer.TryWrite(true);
        }

        public void EnqueueNotice(string json)
        {
            if (Socket.State != WebSocketState.Open || _notices.Count >= MaxPendingNotices) return;
            _notices.Enqueue(json);
            _wake.Writer.TryWrite(true);
        }

        private async Task SendAsync(string json)
        {
            var bytes = Encoding.UTF8.GetBytes(json);
            await Socket.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, _cts.Token);
        }

        private async Task SendLoopAsync()
        {
            try
            {
                await foreach (var _ in _wake.Reader.ReadAllAsync(_cts.Token))
                {
                    while (_notices.TryDequeue(out var notice)) await SendAsync(notice);
                    var state = Interlocked.Exchange(ref _latestState, null);
                    if (state is not null) await SendAsync(state);
                    if (Socket.State != WebSocketState.Open) break;
                }
            }
            catch
            {
                // The receive loop notices the dead socket and removes the client.
            }
            finally
            {
                try { Socket.Abort(); } catch { }
            }
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
            try { _cts.Cancel(); } catch { }
            _wake.Writer.TryComplete();
            try { _sender.Wait(500); } catch { }
            _cts.Dispose();
            try { Socket.Dispose(); } catch { }
        }
    }
}
