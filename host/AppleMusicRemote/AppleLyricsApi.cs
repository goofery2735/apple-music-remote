using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace AppleMusicRemote;

// Fetches Apple's own word-timed lyrics straight from Apple Music's web service, the same
// answer the Apple Music app saves to its cache, so it works without the app's lyrics view
// being open (for example during a game). Both keys it sends come from the user's own
// signed-in music.apple.com tab, pasted through the tray menu: the "authorization"
// header and the "media-user-token". Nothing is read from Apple's site code. Neither
// key is logged.
public sealed class AppleLyricsApi
{
    private const string Api = "https://amp-api.music.apple.com";
    private readonly HttpClient _http;
    private readonly Config _config;
    private string? _storefront;
    private string? _storefrontFor;
    private DateTime _expiredWarnedAt = DateTime.MinValue;

    // Raised when Apple refuses the pasted token, so the tray can say a new one is needed.
    public static event Action? TokenRejected;

    public AppleLyricsApi(Config config)
    {
        _config = config;
        var handler = new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All };
        _http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(12) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36");
    }

    public bool Enabled => !string.IsNullOrWhiteSpace(_config.AppleMediaUserToken) && !string.IsNullOrWhiteSpace(_config.AppleDeveloperToken);

    // Returns Apple's lyric JSON (same shape as the app's cache files), or null.
    public async Task<string?> GetLyricsJsonAsync(string title, string artist, string album, double duration,
        Func<string, string, bool> titleMatches, Func<string, string, bool> artistMatches, CancellationToken ct)
    {
        if (!Enabled) return null;
        var dev = _config.AppleDeveloperToken.Trim();
        var storefront = await StorefrontAsync(dev, ct);

        var id = await FindSongAsync(dev, storefront, title, artist, album, duration, titleMatches, artistMatches, ct);
        if (id is null)
        {
            Log.Info($"apple lyrics: no catalogue match for '{title}' | '{artist}' in store {storefront}");
            return null;
        }

        // Word timing first; plain line timing if Apple has only that for this song.
        foreach (var kind in new[] { "syllable-lyrics", "lyrics" })
        {
            var url = $"{Api}/v1/catalog/{storefront}/songs/{id}/{kind}?l%5Blyrics%5D=en-US&extend=ttmlLocalizations&l%5Bscript%5D=en-Latn";
            using var response = await SendAsync(url, dev, true, ct);
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                Rejected();
                return null;
            }
            if (response.IsSuccessStatusCode)
            {
                var json = await response.Content.ReadAsStringAsync(ct);
                if (json.Contains("\"ttml"))
                {
                    Log.Info($"apple lyrics: got {kind} for '{title}' (song {id}, store {storefront})");
                    return json;
                }
                Log.Info($"apple lyrics: {kind} for song {id} came back without lyric text");
            }
            else Log.Info($"apple lyrics: {kind} for song {id} -> HTTP {(int)response.StatusCode}");
        }
        Log.Info($"apple lyrics: Apple has no lyrics for '{title}' (song {id})");
        return null;
    }

    private void Rejected()
    {
        Log.Warn("apple lyrics: Apple refused the pasted Apple Music keys (expired or signed out); paste a new one from the tray menu");
        if (DateTime.UtcNow - _expiredWarnedAt < TimeSpan.FromHours(6)) return;
        _expiredWarnedAt = DateTime.UtcNow;
        try { TokenRejected?.Invoke(); } catch (Exception ex) { Log.Warn("token rejected handler failed: " + ex.Message); }
    }

    private async Task<HttpResponseMessage> SendAsync(string url, string dev, bool asUser, CancellationToken ct)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", dev);
        request.Headers.TryAddWithoutValidation("Origin", "https://music.apple.com");
        request.Headers.Referrer = new Uri("https://music.apple.com/");
        if (asUser) request.Headers.TryAddWithoutValidation("media-user-token", _config.AppleMediaUserToken.Trim());
        return await _http.SendAsync(request, ct);
    }

    // The user's own store decides which catalogue numbers their account can read.
    private async Task<string> StorefrontAsync(string dev, CancellationToken ct)
    {
        var token = _config.AppleMediaUserToken;
        if (_storefront is not null && _storefrontFor == token) return _storefront;
        var fallback = string.IsNullOrWhiteSpace(_config.Country) ? "us" : _config.Country.ToLowerInvariant();
        try
        {
            using var response = await SendAsync($"{Api}/v1/me/storefront", dev, true, ct);
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) return fallback;
            if (!response.IsSuccessStatusCode) { Log.Info($"apple lyrics: store lookup -> HTTP {(int)response.StatusCode}, using {fallback}"); return fallback; }
            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
            var id = doc.RootElement.GetProperty("data")[0].GetProperty("id").GetString();
            if (string.IsNullOrWhiteSpace(id)) return fallback;
            _storefront = id;
            _storefrontFor = token;
            // Song search and queue links use Config.Country. It started as the Windows region
            // while the account's store is another, so searches found that country's versions the
            // account could not queue. The account's own store wins.
            if (!string.Equals(_config.Country, id, StringComparison.OrdinalIgnoreCase))
            {
                Log.Info($"store: search country {_config.Country} -> {id.ToUpperInvariant()} (the Apple account's store)");
                _config.Country = id.ToUpperInvariant();
                _config.Save();
            }
            return id;
        }
        catch (Exception ex) when (ex is not OperationCanceledException) { return fallback; }
    }

    private async Task<string?> FindSongAsync(string dev, string storefront, string title, string artist, string album, double duration,
        Func<string, string, bool> titleMatches, Func<string, string, bool> artistMatches, CancellationToken ct)
    {
        string? best = null;
        var bestScore = double.MinValue;
        var seen = new List<string>();
        // With the album in the search, a same-titled version on another album (YOASOBI's
        // English E-SIDE songs) cannot crowd out the one that is playing.
        var terms = new List<string>();
        if (album.Length > 0) terms.Add($"{title} {artist} {album}");
        terms.Add($"{title} {artist}");
        terms.Add(title);
        var bestOnAlbum = album.Length == 0;
        var bestAlbum = "";
        foreach (var term in terms.Distinct())
        {
            var url = $"{Api}/v1/catalog/{storefront}/search?types=songs&limit=15&term={Uri.EscapeDataString(term)}";
            using var response = await SendAsync(url, dev, false, ct);
            if (!response.IsSuccessStatusCode)
            {
                Log.Info($"apple lyrics: catalogue search -> HTTP {(int)response.StatusCode}");
                continue;
            }
            using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(ct));
            if (!doc.RootElement.TryGetProperty("results", out var results)
                || !results.TryGetProperty("songs", out var songs)
                || !songs.TryGetProperty("data", out var data)) continue;
            Log.Info($"apple lyrics: catalogue search '{term}' in {storefront} -> {data.GetArrayLength()} songs");
            foreach (var song in data.EnumerateArray())
            {
                if (!song.TryGetProperty("attributes", out var a)) continue;
                var name = a.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                var by = a.TryGetProperty("artistName", out var b) ? b.GetString() ?? "" : "";
                if (seen.Count < 8) seen.Add($"{name} / {by}");
                if (!titleMatches(title, name) || !artistMatches(artist, by)) continue;
                var length = a.TryGetProperty("durationInMillis", out var d) && d.TryGetDouble(out var ms) ? ms / 1000 : 0;
                var onAlbum = a.TryGetProperty("albumName", out var al) ? al.GetString() ?? "" : "";
                var hasLyrics = a.TryGetProperty("hasLyrics", out var hl) && hl.ValueKind == JsonValueKind.True;
                // Length only breaks ties: right after a song change Windows still reports the
                // previous song's length, so a mismatch must never rule a song out.
                var gap = duration > 0 && length > 0 ? Math.Abs(length - duration) : -1;
                var score = (gap < 0 ? 0 : gap <= 4 ? 6 : -Math.Min(gap, 60) / 20)
                    + (string.Equals(name, title, StringComparison.OrdinalIgnoreCase) ? 3 : 0)
                    + (album.Length > 0 && LyricsService.AlbumMatches(album, onAlbum) ? 12 : 0)
                    + (hasLyrics ? 5 : 0);
                if (score > bestScore)
                {
                    bestScore = score;
                    best = song.GetProperty("id").GetString();
                    bestOnAlbum = album.Length == 0 || LyricsService.AlbumMatches(album, onAlbum);
                    bestAlbum = onAlbum;
                }
            }
            if (best is not null && bestScore >= 6 && bestOnAlbum) break;
        }
        if (best is not null) Log.Info($"apple lyrics: picked {best} from album '{bestAlbum}' (playing album '{album}')");
        if (best is null) Log.Info($"apple lyrics: no match among: {string.Join(" | ", seen)}");
        return best;
    }
}
