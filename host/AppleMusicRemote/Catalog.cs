using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace AppleMusicRemote;

public sealed class SearchResult
{
    public List<TrackDto> Items { get; set; } = new();
    public List<string> Suggestions { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class CatalogService
{
    private readonly HttpClient _http;
    private readonly Config _config;
    private readonly ConcurrentDictionary<string, (DateTime At, List<TrackDto> Items)> _searchCache = new();
    private readonly ConcurrentDictionary<string, (DateTime At, string? Art)> _artCache = new();
    // Apple allows roughly 20 lookups a minute per address. After a refusal, stop
    // asking for a short while instead of making it worse.
    private DateTime _backoffUntil = DateTime.MinValue;

    // Covers, karaoke tracks and the like crowd out the original for loose queries.
    private static readonly string[] JunkWords =
    {
        "karaoke", "instrumental", "cover", "covered", "tribute", "lullaby", "rendition",
        "originally performed", "in the style of", "made famous", "piano version",
        "music box", "8-bit", "sped up", "slowed", "nightcore", "remix", "live",
        "inst", "off vocal", "guide melody", "カラオケ", "インスト", "オルゴール",
    };

    public string? LastError { get; private set; }

    public CatalogService(Config config)
    {
        _config = config;
        var handler = new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All };
        _http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(10) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("AppleMusicRemote/1.0");
        _http.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
    }

    // Plain one-store lookup, kept for artwork matching.
    public async Task<List<TrackDto>> SearchAsync(string query, int limit = 20, CancellationToken token = default)
    {
        query = Clean(query);
        if (query.Length == 0) return new List<TrackDto>();
        return await FetchAsync(query, _config.Country, limit, token) ?? new List<TrackDto>();
    }

    // The search tab. A quick pass asks only the home store; a deep pass (typing paused
    // or Enter pressed) also asks the extra stores, which carry other titles for the
    // same songs, and retries looser versions of the query when nothing matches well.
    public async Task<SearchResult> SmartSearchAsync(string query, bool deep, int limit = 24, CancellationToken token = default)
    {
        query = Clean(query);
        var result = new SearchResult();
        if (query.Length == 0) return result;

        var tokens = Tokens(query);
        var home = _config.Country;
        var candidates = new List<(TrackDto Track, int Rank, bool Extra)>();
        var failed = 0;
        var asked = 0;

        // rankOffset keeps retry results below the ones for the words as typed.
        async Task Ask(string q, string country, bool extra, int rankOffset = 0)
        {
            asked++;
            var items = await FetchAsync(q, country, 40, token);
            if (items is null) { failed++; return; }
            lock (candidates)
                for (var i = 0; i < items.Count; i++) candidates.Add((items[i], i + rankOffset, extra));
        }

        await Ask(query, home, false);

        if (deep)
        {
            var extras = (_config.ExtraSearchCountries ?? new List<string>())
                .Select(c => (c ?? "").Trim().ToUpperInvariant())
                .Where(c => c.Length == 2 && c != home)
                .Distinct()
                .Take(3)
                .ToList();
            await Task.WhenAll(extras.Select(c => Ask(query, c, true)));

            // Nothing matched most of the words: try without the first or last word,
            // which catches an extra word or a misspelled one at either end.
            if (tokens.Count >= 3 && !candidates.Any(c => MatchFraction(c.Track, tokens) >= 0.75))
            {
                var words = query.Split(' ', StringSplitOptions.RemoveEmptyEntries);
                await Ask(string.Join(' ', words[..^1]), home, false, 4);
                await Ask(string.Join(' ', words[1..]), home, false, 4);
            }
        }

        if (candidates.Count == 0 && failed > 0 && failed == asked)
            result.Error = LastError?.Contains("403") == true || LastError?.Contains("429") == true || DateTime.UtcNow < _backoffUntil
                ? "Apple's search is busy. Try again in a minute."
                : "Search failed. Check the PC's internet connection.";

        var queryLower = Normalize(query);
        var wantsJunk = JunkWords.Where(w => queryLower.Contains(w)).ToHashSet();
        var scored = new List<(TrackDto Track, double Score, double Fraction, bool Extra)>();
        foreach (var (track, rank, extra) in candidates)
        {
            if (Score(track, rank, extra, tokens, queryLower, wantsJunk) is not double score) continue;
            scored.Add((track, score, MatchFraction(track, tokens), extra));
        }

        // The same recording is often listed twice, once with its name translated
        // (ザ・ウィークエンド for The Weeknd). Same length to the second plus the same
        // title, or a borrowed alternate-title match, means one song: keep the
        // better-placed entry, written the way the query was.
        var kept = new List<(TrackDto Track, double Score, double Fraction, bool Extra)>();
        foreach (var item in scored.OrderByDescending(s => s.Score))
        {
            var title = Normalize(item.Track.Title);
            var dup = kept.FindIndex(k =>
                (Normalize(k.Track.Title) == title &&
                 (Normalize(k.Track.Artist) == Normalize(item.Track.Artist) || SameLength(k.Track, item.Track))) ||
                ((k.Extra || item.Extra) && SameLength(k.Track, item.Track)));
            if (dup < 0) { kept.Add(item); continue; }
            if (item.Fraction > kept[dup].Fraction && !item.Extra)
                kept[dup] = (item.Track, kept[dup].Score, item.Fraction, false);
        }

        result.Items = kept.Take(limit).Select(s => s.Track).ToList();
        result.Suggestions = BuildSuggestions(result.Items, tokens, queryLower);
        return result;
    }

    // Apple's own order is the only popularity signal it gives out, and it already
    // copes with typos ("bohemian rapsody" puts Queen first), so it leads. Word
    // matching only nudges, and covers or karaoke sink unless asked for.
    // Returns null for results that should not be shown at all.
    private static double? Score(TrackDto track, int rank, bool extra, List<string> tokens, string queryLower, HashSet<string> wantsJunk)
    {
        var title = Normalize(track.Title);
        var fraction = MatchFraction(track, tokens);
        double score;
        if (extra)
        {
            // Another store only adds songs Apple matched there by a different name
            // (a translated or alternate title). Its plain word matches are mostly
            // covers that would push the real song down.
            if (fraction >= 0.5 || rank >= 3) return null;
            score = 140 - rank * 10;
        }
        else
        {
            score = 100 - Math.Min(rank, 25) * 4 + fraction * 30;
            if (title == queryLower) score += 5;
        }

        var haystack = title + " " + Normalize(track.Album);
        if (JunkWords.Any(w => !wantsJunk.Contains(w) && ContainsWord(haystack, w))) score -= 45;
        return score;
    }

    private static List<string> BuildSuggestions(List<TrackDto> items, List<string> tokens, string queryLower)
    {
        var suggestions = new List<string>();
        void Add(string text)
        {
            text = text.Trim();
            if (text.Length == 0 || Normalize(text) == queryLower) return;
            if (suggestions.Any(s => string.Equals(s, text, StringComparison.OrdinalIgnoreCase))) return;
            suggestions.Add(text);
        }

        // Artists the query names, so one tap shows more of their songs.
        foreach (var track in items.Take(12))
        {
            var artist = Normalize(track.Artist);
            if (artist.Length > 0 && tokens.Any(t => artist.Contains(t, StringComparison.Ordinal))) Add(track.Artist);
            if (suggestions.Count >= 2) break;
        }
        // Then the top songs written out in full.
        foreach (var track in items.Take(6))
        {
            Add($"{track.Title} {track.Artist}");
            if (suggestions.Count >= 5) break;
        }
        return suggestions;
    }

    private async Task<List<TrackDto>?> FetchAsync(string query, string country, int limit, CancellationToken token)
    {
        if (_searchCache.Count > 300) _searchCache.Clear();
        if (_artCache.Count > 600) _artCache.Clear();
        var key = $"{country}|{limit}|{query.ToLowerInvariant()}";
        if (_searchCache.TryGetValue(key, out var cached) && (DateTime.UtcNow - cached.At).TotalMinutes < 10)
            return cached.Items;
        if (DateTime.UtcNow < _backoffUntil) return null;

        var url = $"https://itunes.apple.com/search?term={Uri.EscapeDataString(query)}&entity=song&limit={limit}&country={Uri.EscapeDataString(country)}";
        try
        {
            using var response = await _http.GetAsync(url, token);
            if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
            {
                _backoffUntil = DateTime.UtcNow.AddSeconds(30);
                LastError = $"{(int)response.StatusCode} rate limited";
                Log.Warn("catalog search rate limited, pausing for 30s");
                return null;
            }
            response.EnsureSuccessStatusCode();
            await using var stream = await response.Content.ReadAsStreamAsync(token);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: token);
            var items = new List<TrackDto>();
            if (doc.RootElement.TryGetProperty("results", out var results))
            {
                foreach (var result in results.EnumerateArray())
                {
                    var kind = result.TryGetProperty("kind", out var k) ? k.GetString() : null;
                    if (kind is not null && kind != "song") continue;
                    var track = new TrackDto
                    {
                        Id = "itunes:" + (result.TryGetProperty("trackId", out var id) ? id.GetInt64().ToString() : Guid.NewGuid().ToString("N")),
                        Title = result.TryGetProperty("trackName", out var title) ? title.GetString() ?? "" : "",
                        Artist = result.TryGetProperty("artistName", out var artist) ? artist.GetString() ?? "" : "",
                        Album = result.TryGetProperty("collectionName", out var album) ? album.GetString() ?? "" : "",
                        Duration = result.TryGetProperty("trackTimeMillis", out var ms) ? ms.GetInt64() / 1000.0 : 0,
                        Art = result.TryGetProperty("artworkUrl100", out var art) ? BigArtwork(art.GetString()) : null,
                        Url = result.TryGetProperty("trackViewUrl", out var view) ? view.GetString() : null,
                    };
                    if (track.Title.Length > 0) items.Add(track);
                }
            }
            _searchCache[key] = (DateTime.UtcNow, items);
            return items;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            return null;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("catalog search failed: " + ex.Message);
            return null;
        }
    }

    // The same song is sold on several releases (single, album, compilation), each with
    // its own cover, so the album name decides which one is right. A result that does
    // not match the title is never used: no cover beats the wrong cover.
    public async Task<string?> FindArtworkAsync(string title, string artist, string? album = null, CancellationToken token = default)
    {
        if (string.IsNullOrWhiteSpace(title)) return null;
        // A song that has played before has its real cover on disk: always right, no lookup.
        var playedId = PlayedId(title, artist);
        var playedFile = PlayedArtFile(playedId);
        if (playedFile is not null) return $"/art/played/{playedId}?v={File.GetLastWriteTimeUtc(playedFile).Ticks}";

        (artist, album) = ArtistText.SplitAlbum(artist, album);

        var key = $"{title}|{artist}|{album}".ToLowerInvariant();
        if (_artCache.TryGetValue(key, out var cached) && DateTime.UtcNow < cached.At) return cached.Art;

        var wantTitle = Normalize(title);
        var wantArtist = Normalize(artist);
        var firstArtist = FirstArtist(artist);
        var wantFirst = Normalize(firstArtist);
        var wantAlbum = Normalize(album);
        static bool Overlaps(string a, string b) =>
            a.Length > 0 && b.Length > 0 && (a.Contains(b, StringComparison.Ordinal) || b.Contains(a, StringComparison.Ordinal));

        TrackDto? Pick(List<TrackDto> results)
        {
            TrackDto? best = null;
            var bestScore = 0;
            foreach (var r in results)
            {
                var gotTitle = Normalize(r.Title);
                var gotArtist = Normalize(r.Artist);
                var titleOk = Overlaps(gotTitle, wantTitle);
                var artistOk = wantArtist.Length == 0 || Overlaps(gotArtist, wantArtist) || Overlaps(gotArtist, wantFirst);
                var gotAlbum = Normalize(r.Album);
                var albumExact = wantAlbum.Length > 0 && gotAlbum == wantAlbum;
                var albumClose = !albumExact && Overlaps(gotAlbum, wantAlbum);
                if (!titleOk)
                {
                    // Another song from the very same release carries the very same cover.
                    if (!(albumExact && artistOk)) continue;
                }
                // Without a matching artist or album, only an exact title is trusted.
                else if (!artistOk && !albumExact && !albumClose && gotTitle != wantTitle) continue;
                // A partial title ("Pray" inside "Pray For Me") from another release is a
                // different song with a different cover; the album search below does better.
                else if (gotTitle != wantTitle && wantAlbum.Length > 0 && !albumExact && !albumClose) continue;
                var score = (titleOk ? 1 : 0) + (artistOk ? 4 : 0) + (albumExact ? 8 : albumClose ? 3 : 0) + (gotTitle == wantTitle ? 2 : 0);
                if (score > bestScore) { best = r; bestScore = score; }
            }
            return best;
        }

        // Apple's search finds nothing for some two-artist names ("A & B"), so a miss is
        // retried with the first artist alone, then by album, whose songs share the cover.
        var queries = new List<string> { $"{title} {artist}" };
        if (!string.Equals(firstArtist, artist, StringComparison.OrdinalIgnoreCase)) queries.Add($"{title} {firstArtist}");
        if (!string.IsNullOrWhiteSpace(album)) queries.Add($"{AlbumBase(album)} {firstArtist}");

        string? art = null;
        var failed = false;
        try
        {
            var cleaned = queries.Select(Clean).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
            // Songs uploaded to the library are often ones the home store does not sell, so a
            // miss there is retried in the US and Japan stores (title and artist only, to keep
            // within the store's lookup limit).
            var stores = new List<(string Country, List<string> Queries)> { (_config.Country, cleaned) };
            foreach (var extra in new[] { "US", "JP" })
                if (!string.Equals(extra, _config.Country, StringComparison.OrdinalIgnoreCase))
                    stores.Add((extra, cleaned.Take(2).ToList()));
            foreach (var (country, storeQueries) in stores)
            {
                foreach (var query in storeQueries)
                {
                    var results = await FetchAsync(query, country, 25, token);
                    if (results is null) { failed = true; break; }
                    var best = Pick(results);
                    if (best?.Art is null) continue;
                    art = best.Art;
                    break;
                }
                if (art is not null || failed) break;
            }
        }
        catch { failed = true; }

        // Apple's store search answers some queries with unrelated songs and does not carry
        // every release. Deezer's catalogue is a second opinion, held to the same matching.
        if (art is null)
        {
            var results = await FetchDeezerAsync(Clean($"{title} {firstArtist}"), token);
            if (results is null) failed = true;
            else
            {
                art = Pick(results)?.Art;
                if (art is not null) failed = false;
            }
        }

        // A found cover is kept for 12 hours. A song the store really does not have is not
        // asked about again for 6 hours; a lookup that failed is retried after a minute.
        var keep = art is not null ? TimeSpan.FromHours(12) : failed ? TimeSpan.FromMinutes(1) : TimeSpan.FromHours(6);
        _artCache[key] = (DateTime.UtcNow + keep, art);
        if (art is null && !failed) Log.Info($"art: no store match for '{title}' | '{artist}' | '{album}'");
        return art;
    }

    private async Task<List<TrackDto>?> FetchDeezerAsync(string query, CancellationToken token)
    {
        if (query.Length == 0) return new List<TrackDto>();
        try
        {
            using var response = await _http.GetAsync($"https://api.deezer.com/search?q={Uri.EscapeDataString(query)}&limit=15", token);
            response.EnsureSuccessStatusCode();
            await using var stream = await response.Content.ReadAsStreamAsync(token);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: token);
            var items = new List<TrackDto>();
            // A refusal (rate limit) comes back as 200 with an "error" object and no "data".
            if (!doc.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array) return null;
            foreach (var row in data.EnumerateArray())
            {
                var album = row.TryGetProperty("album", out var a) ? a : default;
                var artist = row.TryGetProperty("artist", out var ar) ? ar : default;
                var art = JsonExt.Str(album, "cover_big");
                var track = new TrackDto
                {
                    Title = JsonExt.Str(row, "title"),
                    Artist = JsonExt.Str(artist, "name"),
                    Album = JsonExt.Str(album, "title"),
                    Art = art.Length > 0 ? art : null,
                };
                if (track.Title.Length > 0) items.Add(track);
            }
            return items;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return null; }
        catch (Exception ex)
        {
            Log.Warn("deezer search failed: " + ex.Message);
            return null;
        }
    }

    private static string FirstArtist(string? artist) => ArtistText.First(artist, dropAlbum: true, splitOnAnd: false);

    private static string AlbumBase(string album) => ArtistText.AlbumBase(album);

    // Covers of songs that have actually played, saved from what Apple Music itself showed.
    private static string PlayedDir => Path.Combine(Config.Dir, "covers");

    private static string PlayedId(string title, string? artist)
    {
        var key = Normalize(title) + "|" + Normalize((artist ?? "").Split(" — ", 2)[0]);
        return Convert.ToHexString(System.Security.Cryptography.SHA1.HashData(Encoding.UTF8.GetBytes(key))).ToLowerInvariant();
    }

    // Full-size copies for the big cover (a swipe or skip shows them before the PC's own
    // cover arrives; the 320 px row copy looked blurry and then sharpened).
    private static string BigPlayedDir => Path.Combine(PlayedDir, "big");

    public static string? PlayedArtFile(string id, bool big = false)
    {
        if (id.Length != 40 || !id.All(Uri.IsHexDigit)) return null;
        var path = Path.Combine(big ? BigPlayedDir : PlayedDir, id + ".jpg");
        return File.Exists(path) ? path : null;
    }

    public void RememberPlayedArt(TrackDto track, byte[] bytes)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(track.Title) || bytes.Length == 0) return;
            Directory.CreateDirectory(PlayedDir);
            var id = PlayedId(track.Title, track.Artist);
            SaveScaled(bytes, Path.Combine(PlayedDir, id + ".jpg"), 320, 75);
            Directory.CreateDirectory(BigPlayedDir);
            SaveScaled(bytes, Path.Combine(BigPlayedDir, id + ".jpg"), 1200, 90);
        }
        catch (Exception ex)
        {
            Log.Warn("art: could not save played cover: " + ex.Message);
        }
    }

    private static void SaveScaled(byte[] bytes, string path, int longestSide, long quality)
    {
        if (File.Exists(path))
        {
            // Mark it as recently played so CachePrune keeps it.
            try { File.SetLastWriteTimeUtc(path, DateTime.UtcNow); } catch (IOException) { }
            return;
        }
        try
        {
            // Queue rows are small, so a 320 px copy keeps that folder tiny (about 30 KB a song).
            using var input = new MemoryStream(bytes);
            using var source = System.Drawing.Image.FromStream(input);
            var longest = Math.Max(source.Width, source.Height);
            var scale = Math.Min(1.0, (double)longestSide / longest);
            var size = new System.Drawing.Size(Math.Max(1, (int)(source.Width * scale)), Math.Max(1, (int)(source.Height * scale)));
            using var scaled = new System.Drawing.Bitmap(source, size);
            var jpeg = System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == System.Drawing.Imaging.ImageFormat.Jpeg.Guid);
            using var options = new System.Drawing.Imaging.EncoderParameters(1);
            options.Param[0] = new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
            scaled.Save(path, jpeg, options);
        }
        catch
        {
            File.WriteAllBytes(path, bytes);
        }
    }


    private static string Clean(string? query)
    {
        query = string.Join(' ', (query ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return query.Length > 200 ? query[..200] : query;
    }

    private static double MatchFraction(TrackDto track, List<string> tokens)
    {
        if (tokens.Count == 0) return 0;
        var haystack = Normalize(track.Title) + " " + Normalize(track.Artist) + " " + Normalize(track.Album);
        var words = haystack.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var hits = 0;
        for (var i = 0; i < tokens.Count; i++)
        {
            var t = tokens[i];
            // The last word may still be half typed, so a prefix counts.
            var isLast = i == tokens.Count - 1;
            if (words.Any(w => w == t || (isLast && w.StartsWith(t, StringComparison.Ordinal)) || CloseSpelling(w, t)) ||
                (t.Length >= 3 && haystack.Contains(t, StringComparison.Ordinal)))
                hits++;
        }
        return (double)hits / tokens.Count;
    }

    private static bool SameLength(TrackDto a, TrackDto b) =>
        a.Duration > 0 && b.Duration > 0 && Math.Abs(a.Duration - b.Duration) <= 1.0;

    // One wrong letter in a 5+ letter word, two in an 8+ letter word.
    private static bool CloseSpelling(string a, string b)
    {
        if (b.Length < 5 || Math.Abs(a.Length - b.Length) > 2) return false;
        var allowed = b.Length >= 8 ? 2 : 1;
        var prev = new int[b.Length + 1];
        var cur = new int[b.Length + 1];
        for (var j = 0; j <= b.Length; j++) prev[j] = j;
        for (var i = 1; i <= a.Length; i++)
        {
            cur[0] = i;
            var rowMin = cur[0];
            for (var j = 1; j <= b.Length; j++)
            {
                cur[j] = Math.Min(Math.Min(prev[j] + 1, cur[j - 1] + 1), prev[j - 1] + (a[i - 1] == b[j - 1] ? 0 : 1));
                rowMin = Math.Min(rowMin, cur[j]);
            }
            if (rowMin > allowed) return false;
            (prev, cur) = (cur, prev);
        }
        return prev[b.Length] <= allowed;
    }

    private static bool ContainsWord(string haystack, string word)
    {
        var at = haystack.IndexOf(word, StringComparison.Ordinal);
        while (at >= 0)
        {
            var before = at == 0 || !char.IsLetterOrDigit(haystack[at - 1]);
            var end = at + word.Length;
            var after = end >= haystack.Length || !char.IsLetterOrDigit(haystack[end]);
            // Non-Latin words have no spaces around them.
            if ((before && after) || word.Any(c => c > 0x2E80)) return true;
            at = haystack.IndexOf(word, at + 1, StringComparison.Ordinal);
        }
        return false;
    }

    private static List<string> Tokens(string query) =>
        Normalize(query).Split(' ', StringSplitOptions.RemoveEmptyEntries).Distinct().ToList();

    // Lowercase, accents off, punctuation to spaces, "&" as "and".
    private static string Normalize(string? text)
    {
        if (string.IsNullOrEmpty(text)) return "";
        var decomposed = text.Replace("&", " and ").ToLowerInvariant().Normalize(NormalizationForm.FormKD);
        var sb = new StringBuilder(decomposed.Length);
        foreach (var c in decomposed)
        {
            var cat = CharUnicodeInfo.GetUnicodeCategory(c);
            if (cat == UnicodeCategory.NonSpacingMark) continue;
            sb.Append(char.IsLetterOrDigit(c) ? c : ' ');
        }
        return string.Join(' ', sb.ToString().Split(' ', StringSplitOptions.RemoveEmptyEntries));
    }

    private static string? BigArtwork(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return null;
        return url.Replace("100x100bb", "600x600bb").Replace("100x100-75", "600x600-75");
    }
}

// Recent searches and the songs picked from them, shared by every paired device.
public sealed class SearchHistory
{
    private const int MaxQueries = 25;
    private const int MaxPicks = 15;
    private readonly object _gate = new();
    private readonly string _path = Path.Combine(Config.Dir, "search-history.json");
    private Data _data;

    public sealed class Data
    {
        public List<string> Queries { get; set; } = new();
        public List<TrackDto> Picks { get; set; } = new();
    }

    public SearchHistory()
    {
        _data = new Data();
        try
        {
            if (File.Exists(_path)) _data = Json.Deserialize<Data>(File.ReadAllText(_path)) ?? new Data();
        }
        catch (Exception ex)
        {
            Log.Warn("search history load failed: " + ex.Message);
        }
    }

    public Data Snapshot()
    {
        lock (_gate) return new Data { Queries = _data.Queries.ToList(), Picks = _data.Picks.ToList() };
    }

    public void Remember(string? query, TrackDto? pick)
    {
        lock (_gate)
        {
            query = string.Join(' ', (query ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
            if (query.Length > 120) query = query[..120];
            if (query.Length > 0)
            {
                _data.Queries.RemoveAll(q => string.Equals(q, query, StringComparison.OrdinalIgnoreCase));
                _data.Queries.Insert(0, query);
                if (_data.Queries.Count > MaxQueries) _data.Queries.RemoveRange(MaxQueries, _data.Queries.Count - MaxQueries);
            }
            pick = CleanPick(pick);
            if (pick is not null && pick.Title.Length > 0)
            {
                _data.Picks.RemoveAll(p =>
                    string.Equals(p.Title, pick.Title, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(p.Artist, pick.Artist, StringComparison.OrdinalIgnoreCase));
                _data.Picks.Insert(0, pick);
                if (_data.Picks.Count > MaxPicks) _data.Picks.RemoveRange(MaxPicks, _data.Picks.Count - MaxPicks);
            }
            Save();
        }
    }

    // A query removes that one search; no query clears everything.
    public void Forget(string? query)
    {
        lock (_gate)
        {
            if (string.IsNullOrWhiteSpace(query)) _data = new Data();
            else _data.Queries.RemoveAll(q => string.Equals(q, query.Trim(), StringComparison.OrdinalIgnoreCase));
            Save();
        }
    }

    // Picks come from a remote and are shown on every remote, so only known cover and
    // store addresses are kept; anything else is dropped rather than loaded as an image.
    private static TrackDto? CleanPick(TrackDto? pick)
    {
        if (pick is null) return null;
        static string Cut(string? s, int max) => string.IsNullOrEmpty(s) ? "" : s.Length <= max ? s : s[..max];
        return new TrackDto
        {
            Id = Cut(pick.Id, 120),
            Title = Cut(pick.Title, 300),
            Artist = Cut(pick.Artist, 300),
            Album = Cut(pick.Album, 300),
            Duration = double.IsFinite(pick.Duration) ? Math.Clamp(pick.Duration, 0, 86400) : 0,
            Art = SafeUrl(pick.Art, "mzstatic.com", "dzcdn.net", "deezer.com"),
            Url = SafeUrl(pick.Url, "music.apple.com", "itunes.apple.com", "deezer.com"),
        };
    }

    private static string? SafeUrl(string? url, params string[] hosts)
    {
        if (string.IsNullOrWhiteSpace(url) || url.Length > 2000) return null;
        // The host's own saved covers.
        if (System.Text.RegularExpressions.Regex.IsMatch(url, @"^/art/played/[0-9a-fA-F]{40}(\?[A-Za-z0-9=&]{0,60})?$")) return url;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps) return null;
        foreach (var host in hosts)
            if (uri.Host.Equals(host, StringComparison.OrdinalIgnoreCase) || uri.Host.EndsWith("." + host, StringComparison.OrdinalIgnoreCase))
                return url;
        return null;
    }

    private void Save()
    {
        try
        {
            Directory.CreateDirectory(Config.Dir);
            Config.WriteFileAtomic(_path, Json.Serialize(_data));
        }
        catch (Exception ex)
        {
            Log.Warn("search history save failed: " + ex.Message);
        }
    }
}
