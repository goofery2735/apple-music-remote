using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace AppleMusicRemote;

public sealed class LyricWordDto
{
    public double T { get; set; }
    public double E { get; set; }
    public string X { get; set; } = "";
    // Joined to the next piece with no space: the pieces are syllables of one word.
    public bool? J { get; set; }
}

public sealed class LyricLineDto
{
    public double T { get; set; }
    public double E { get; set; }
    public string Text { get; set; } = "";
    // 1 puts the line on the right: the second singer of a duet.
    public int? Side { get; set; }
    public List<LyricWordDto>? Words { get; set; }
    // Background vocals (adlibs) sung under this line.
    public LyricLineDto? Bg { get; set; }
    // The same line in Latin letters (romaji, pinyin, romanised Korean), when Apple has it.
    public LyricLineDto? Rom { get; set; }
}

public static class LyricsTiming
{
    public const string Word = "word";
    public const string Line = "line";
    public const string Plain = "plain"; // no timing
    public const string None = "none";
}

public sealed class LyricsDto
{
    // "word", "line", "plain" (no timing) or "none".
    public string Timing { get; set; } = LyricsTiming.None;
    public string? Source { get; set; }
    public bool Duet { get; set; }
    // Read from the file Apple Music itself saved: exactly what the app shows.
    public bool Local { get; set; }
    public List<string>? Writers { get; set; }
    public List<LyricLineDto> Lines { get; set; } = new();
    // Seconds every line was moved by, to line up with Apple's own line starts.
    public double? Aligned { get; set; }
    public DateTime SavedAt { get; set; }
    public int Matcher { get; set; }
}

// Lyrics come from free public services, over plain web requests. Nothing here touches
// Apple Music's window, so it is safe to run at any time, including during a game.
// Order: lrc.red and LyricsPlus carry Apple's own word-timed lyrics (with the singer and
// background-vocal marks); LRCLIB is the line-by-line fallback.
public sealed class LyricsService
{
    private readonly HttpClient _http;
    private readonly ConcurrentDictionary<string, (DateTime Until, LyricsDto Value)> _memory = new();
    private readonly ConcurrentDictionary<string, Lazy<Task<LyricsDto>>> _inflight = new();
    private readonly object _cacheGate = new();
    private readonly SemaphoreSlim _appleResolveWake = new(0, 1);

    private static readonly XNamespace Tt = "http://www.w3.org/ns/ttml";
    private static readonly XNamespace Ttm = "http://www.w3.org/ns/ttml#metadata";
    private static readonly XNamespace Xml = XNamespace.Xml;

    private readonly Config _config;
    private readonly AppleLyricsApi _appleApi;

    public LyricsService(Config config)
    {
        _config = config;
        _appleApi = new AppleLyricsApi(config);
        var handler = new HttpClientHandler { AutomaticDecompression = DecompressionMethods.All };
        _http = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(25) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("AppleMusicRemote/1.0");
        LoadAppleIds();
        _ = Task.Run(ResolveAppleIdsLoopAsync);
        WatchAppleFiles();
    }

    // Raised when Apple Music saves a lyric file, so a remote showing a website's copy
    // can switch to the real thing at once instead of on its next retry.
    public event Action? Changed;
    private readonly List<FileSystemWatcher> _appleWatchers = new();
    private System.Threading.Timer? _appleSavedTimer;

    private void WatchAppleFiles()
    {
        try
        {
            var packages = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages");
            foreach (var package in Directory.EnumerateDirectories(packages, "AppleInc.AppleMusicWin_*"))
            {
                var cache = Path.Combine(package, "AC", "INetCache");
                if (!Directory.Exists(cache)) continue;
                var watcher = new FileSystemWatcher(cache, "*lyrics*.json")
                {
                    IncludeSubdirectories = true,
                    NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size,
                };
                void Saved(object sender, FileSystemEventArgs e)
                {
                    // One file arrives as several events; wait for it to be finished.
                    lock (_appleWatchers)
                    {
                        _appleSavedTimer?.Dispose();
                        _appleSavedTimer = new System.Threading.Timer(_ =>
                        {
                            lock (_appleGate) _appleScanAt = DateTime.MinValue;
                            WakeAppleResolver();
                            NotifyChanged();
                        }, null, 500, Timeout.Infinite);
                    }
                }
                watcher.Created += Saved;
                watcher.Changed += Saved;
                watcher.Renamed += (sender, e) => Saved(sender, e);
                watcher.EnableRaisingEvents = true;
                _appleWatchers.Add(watcher);
            }
        }
        catch (Exception ex) { Log.Warn("lyrics: could not watch Apple Music's cache: " + ex.Message); }
    }

    private static string CacheDir => Path.Combine(Config.Dir, "lyrics");

    public async Task<LyricsDto> GetAsync(string title, string artist, string? album, double duration)
    {
        var cached = await GetCoreAsync(title, artist, album, duration);
        // The cached copy is shared with other requests that may be sending it right now,
        // so the romanisation passes below work on a copy of their own.
        var lyrics = Json.Deserialize<LyricsDto>(Json.Serialize(cached)) ?? cached;
        if (!ReferenceEquals(lyrics, cached)) AlignWithApple(lyrics, title, artist, album, duration);
        if (!ReferenceEquals(lyrics, cached)) await FixLateLinesAsync(lyrics, title, artist, album, duration);
        AddKoreanRomanisation(lyrics);
        TimeUntimedRomanisation(lyrics);
        return lyrics;
    }

    // ---------------------------------------------------------------- lining up with Apple
    //
    // Lyrics from elsewhere can be timed well but all early or late by the
    // same amount. Apple's own file says when each line really starts, so the two are matched by
    // their line starts. The same as lineOffset in am-lyrics/page/lyrics-fetch.js.
    private const double AlignMax = 10, AlignMin = 0.15;

    // The seconds to add to `lines` (0 when they agree already), or null when no single amount
    // explains the difference.
    internal static double? LineOffset(List<LyricLineDto> lines, List<LyricLineDto> apple)
    {
        static List<LyricLineDto> Usable(List<LyricLineDto> list) => list.Where(l => l.Text.Length > 0 && l.T > 0).ToList();
        static double Middle(List<double> values) => values.OrderBy(v => v).ElementAt(values.Count / 2);
        static double Settle(double value) => Math.Abs(value) < AlignMin ? 0 : Math.Round(value, 3);
        var mine = Usable(lines);
        var theirs = Usable(apple);

        // By text: the same line, the same number of times in both, each with its own partner.
        static Dictionary<string, List<double>> ByText(List<LyricLineDto> list) =>
            list.Select(l => (Key: Norm(l.Text), l.T)).Where(l => l.Key.Length > 0)
                .GroupBy(l => l.Key).ToDictionary(g => g.Key, g => g.Select(l => l.T).ToList());
        var known = ByText(theirs);
        var gaps = new List<double>();
        foreach (var (key, times) in ByText(mine))
            if (known.TryGetValue(key, out var others) && others.Count == times.Count)
                gaps.AddRange(times.Select((t, i) => others[i] - t));
        if (gaps.Count >= 4)
        {
            var offset = Middle(gaps);
            var agree = gaps.Where(gap => Math.Abs(gap - offset) <= 0.4).ToList();
            return agree.Count >= gaps.Count * 0.6 && Math.Abs(offset) <= AlignMax ? Settle(Middle(agree)) : null;
        }

        // By rhythm, for the same words written differently (simplified and traditional Chinese):
        // the shift that puts the most line starts on top of each other, if it clearly wins.
        var fewest = Math.Min(mine.Count, theirs.Count);
        if (fewest < 10) return null;
        List<double> Hits(double offset)
        {
            var found = new List<double>();
            var j = 0;
            foreach (var line in mine)
            {
                var t = line.T + offset;
                while (j + 1 < theirs.Count && Math.Abs(theirs[j + 1].T - t) <= Math.Abs(theirs[j].T - t)) j++;
                if (Math.Abs(theirs[j].T - t) <= 0.25) found.Add(theirs[j].T - line.T);
            }
            return found;
        }
        var steps = Enumerable.Range(-(int)AlignMax * 10, (int)AlignMax * 20 + 1).Select(i => (Offset: i / 10.0, Found: Hits(i / 10.0))).ToList();
        var best = steps.MaxBy(s => s.Found.Count);
        var rival = steps.Where(s => Math.Abs(s.Offset - best.Offset) > 0.6).Max(s => s.Found.Count);
        if (best.Found.Count < fewest * 0.7 || best.Found.Count < rival * 1.5) return null;
        return Settle(Middle(best.Found));
    }

    private static void Shift(LyricsDto lyrics, double by)
    {
        double Moved(double t) => Math.Max(0, Math.Round(t + by, 3));
        void Move(LyricLineDto? line)
        {
            if (line is null) return;
            if (line.T != 0 || line.E != 0) { line.T = Moved(line.T); line.E = Moved(line.E); }
            foreach (var word in line.Words ?? new()) { word.T = Moved(word.T); word.E = Moved(word.E); }
            Move(line.Bg);
            Move(line.Rom);
        }
        foreach (var line in lyrics.Lines) Move(line);
        lyrics.Aligned = by;
    }

    private void AlignWithApple(LyricsDto lyrics, string title, string artist, string? album, double duration)
    {
        if (lyrics.Timing is not (LyricsTiming.Word or LyricsTiming.Line) || lyrics.Source == "Apple Music") return;
        (artist, album) = ArtistText.SplitAlbum(artist, album);
        // Only a file that is surely this very recording, with times of its own.
        var apple = LocalFallback(title.Trim(), artist.Trim(), (album ?? "").Trim(), duration, sureOnly: true);
        if (apple?.Timing is not (LyricsTiming.Word or LyricsTiming.Line)) return;
        if (LineOffset(lyrics.Lines, apple.Lines) is not { } by || by == 0) return;
        Shift(lyrics, by);
        Log.Info($"lyrics: '{title}' from {lyrics.Source}: moved {by:+0.00;-0.00}s to line up with Apple's lines");
    }

    // ---------------------------------------------------------------- late Apple lines
    //
    // Apple's line by line files run late on some songs, all lines by about the same amount
    // ("Hello Alone" by a second). LRCLIB holds copies timed by other people. When every copy of
    // this recording says Apple is late, the lines are moved earlier by the smallest of their
    // answers, so they never end up early. One copy that disagrees, and nothing is moved.
    // The same as fixLateLines in am-lyrics/page/lyrics-fetch.js.
    private const double LateMin = 0.3, LateMax = 2;
    private readonly ConcurrentDictionary<string, Lazy<Task<(double By, int Copies)?>>> _late = new();

    // Null when the site did not answer: asked again next time.
    private async Task<(double By, int Copies)?> MeasureLateAsync(List<LyricLineDto> lines, string title, string artist, string album, double duration)
    {
        var own = lines.Select(l => Norm(l.Text)).Where(t => t.Length > 0).ToHashSet();
        var answers = new Dictionary<string, double>();
        async Task<bool> Ask(string name, string by)
        {
            using var doc = await GetJsonAsync($"https://lrclib.net/api/search?track_name={Uri.EscapeDataString(name)}" + (by.Length > 0 ? $"&artist_name={Uri.EscapeDataString(by)}" : ""));
            if (doc is null) return false;
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return true;
            foreach (var row in doc.RootElement.EnumerateArray())
            {
                var synced = Str(row, "syncedLyrics");
                if (synced.Length == 0 || answers.ContainsKey(synced) || Math.Abs(Num(row, "duration") - duration) > 1.5) continue;
                var copy = ParseLrc(synced, duration);
                // Singers are often written differently there, so the words show it is the same song.
                var shared = copy.Select(l => Norm(l.Text)).Where(own.Contains).Distinct().Count();
                if (shared < 4 || shared < own.Count / 2.0) continue;
                if (LineOffset(lines, copy) is { } offset) answers[synced] = offset;
            }
            return true;
        }
        if (!await Ask(BaseTitle(title), "") || !await Ask(BaseTitle(title), FirstArtist(artist))) return null;
        if (answers.Count == 0 && IsLatinTitle(title) && lines.Any(l => !IsLatinTitle(l.Text)))
            foreach (var name in await OriginalTitlesAsync(title, artist, album, duration, CancellationToken.None))
                if (!await Ask(name, "")) return null;
        var least = answers.Count > 0 ? answers.Values.Max() : 0;
        return (least <= -LateMin && least >= -LateMax ? least : 0, answers.Count);
    }

    private async Task FixLateLinesAsync(LyricsDto lyrics, string title, string artist, string? album, double duration)
    {
        if (lyrics.Timing != LyricsTiming.Line || lyrics.Source?.StartsWith("Apple Music", StringComparison.Ordinal) != true || duration <= 0) return;
        (artist, album) = ArtistText.SplitAlbum(artist, album);
        var key = string.Join('|', title, artist, album, Math.Round(duration), lyrics.Source);
        if (_late.Count > 50 && !_late.ContainsKey(key)) _late.Clear();
        var lines = Json.Deserialize<List<LyricLineDto>>(Json.Serialize(lyrics.Lines)) ?? new();
        var (name, singer, record) = (title.Trim(), artist.Trim(), (album ?? "").Trim());
        var job = _late.GetOrAdd(key, _ => new(() => MeasureLateAsync(lines, name, singer, record, duration))).Value;
        try
        {
            // Not known in time: the remote asks again a moment later.
            if (await Task.WhenAny(job, Task.Delay(1200)) != job) return;
            if (await job is not { } late) { _late.TryRemove(key, out var _); return; }
            if (late.By == 0) return;
            Shift(lyrics, late.By);
            Log.Info($"lyrics: '{title}' from {lyrics.Source}: Apple's lines run late, moved {late.By:0.00}s ({late.Copies} other timings agree)");
        }
        catch (Exception ex) { _late.TryRemove(key, out var _); Log.Warn("lyrics: late check failed: " + ex.Message); }
    }

    // ---------------------------------------------------------------- Korean, romanised by rule
    //
    // Hangul spells out its own sounds, so a line can be romanised from its letters when
    // the lyric file brings no Latin version of its own. This follows the Revised
    // Romanisation letter values and carries a final consonant over to a following vowel;
    // it does not apply the finer sound-change rules, so it is close rather than perfect.
    // Japanese kanji and Chinese characters cannot be done this way: they need a dictionary.
    private static readonly string[] KoInitial = { "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h" };
    private static readonly string[] KoMedial = { "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i" };
    private static readonly string[] KoFinal = { "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t" };
    // The same final consonant when a vowel follows and it is sounded in full.
    private static readonly string[] KoFinalLinked = { "", "g", "kk", "ks", "n", "nj", "n", "d", "r", "lg", "lm", "lb", "ls", "lt", "lp", "r", "m", "b", "ps", "s", "ss", "ng", "j", "ch", "k", "t", "p", "" };

    private static bool IsHangul(char c) => c >= 0xAC00 && c <= 0xD7A3;

    private static string RomaniseKorean(string text, bool vowelFollows = false)
    {
        var sb = new StringBuilder(text.Length * 3);
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (!IsHangul(c)) { sb.Append(c); continue; }
            var index = c - 0xAC00;
            var final = index % 28;
            sb.Append(KoInitial[index / 588]).Append(KoMedial[index / 28 % 21]);
            if (final == 0) continue;
            // A following syllable that opens with a vowel takes this consonant with it.
            var linked = i + 1 < text.Length
                ? IsHangul(text[i + 1]) && (text[i + 1] - 0xAC00) / 588 == 11
                : vowelFollows;
            sb.Append(linked ? KoFinalLinked[final] : KoFinal[final]);
        }
        return sb.ToString();
    }

    private static LyricLineDto? RomaniseKoreanLine(LyricLineDto line)
    {
        if (!line.Text.Any(IsHangul)) return null;
        if (line.Words is not { Count: > 0 }) return new LyricLineDto { T = line.T, E = line.E, Text = RomaniseKorean(line.Text) };
        var words = new List<LyricWordDto>(line.Words.Count);
        for (var i = 0; i < line.Words.Count; i++)
        {
            var word = line.Words[i];
            // Pieces of one word are joined, so the next piece decides how this one ends.
            var next = word.J == true && i + 1 < line.Words.Count ? line.Words[i + 1].X : "";
            var vowelFollows = next.Length > 0 && IsHangul(next[0]) && (next[0] - 0xAC00) / 588 == 11;
            words.Add(new LyricWordDto { T = word.T, E = word.E, J = word.J, X = RomaniseKorean(word.X, vowelFollows) });
        }
        return new LyricLineDto { T = line.T, E = line.E, Words = words, Text = Join(words) };
    }

    private static void AddKoreanRomanisation(LyricsDto lyrics)
    {
        foreach (var line in lyrics.Lines)
        {
            if (line.Rom is null) { line.Rom = RomaniseKoreanLine(line); continue; }
            // Apple sometimes ships Korean romanisation as one untimed line. Word-timed
            // lyrics need a time per word to animate, so borrow the Korean words' times.
            if (line.Words is { Count: > 0 } && line.Rom.Words is not { Count: > 0 } && line.Text.Any(IsHangul))
                line.Rom = TimeRomanText(line, line.Rom.Text) ?? RomaniseKoreanLine(line) ?? line.Rom;
        }
    }

    // Romaji, pinyin and the like often arrive as one untimed line (start and end 0),
    // which the remote can only show fully lit. Spread its words over the sung line by
    // syllable share: the Nth syllable of the Latin text lands where the Nth syllable of
    // the original is sung.
    private static void TimeUntimedRomanisation(LyricsDto lyrics)
    {
        if (lyrics.Timing != LyricsTiming.Word) return;
        foreach (var line in lyrics.Lines)
        {
            Fix(line);
            if (line.Bg is not null) Fix(line.Bg);
        }

        static void Fix(LyricLineDto line)
        {
            if (line.Rom is not { } rom || rom.Words is { Count: > 0 } || line.Words is not { Count: > 0 }) return;
            if (string.IsNullOrWhiteSpace(rom.Text)) return;
            line.Rom = SpreadRomanText(line, rom.Text) ?? rom;
        }
    }

    private static LyricLineDto? SpreadRomanText(LyricLineDto line, string romText)
    {
        var source = line.Words!.Where(w => w.E > w.T).Select(w => (w.T, w.E, Weight: SourceSyllables(w.X))).Where(w => w.Weight > 0).ToList();
        var total = source.Sum(w => w.Weight);
        if (total <= 0) return null;
        var tokens = romText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var weights = tokens.Select(t => (double)Math.Max(1, LatinSyllables(t))).ToList();
        var romTotal = weights.Sum();

        // Time at a share (0..1) of the original line's syllables.
        double TimeAt(double share)
        {
            var target = share * total;
            var before = 0.0;
            foreach (var (t, e, w) in source)
            {
                if (target <= before + w) return t + (e - t) * Math.Clamp((target - before) / w, 0, 1);
                before += w;
            }
            return source[^1].E;
        }

        var words = new List<LyricWordDto>(tokens.Length);
        var done = 0.0;
        for (var i = 0; i < tokens.Length; i++)
        {
            var start = TimeAt(done / romTotal);
            done += weights[i];
            words.Add(new LyricWordDto { T = Math.Round(start, 3), E = Math.Round(TimeAt(done / romTotal), 3), X = tokens[i] });
        }
        return new LyricLineDto { T = words[0].T, E = words[^1].E, Words = words, Text = Join(words) };
    }

    // Rough sung-syllable count of original text: kana one each (small ya/yu/yo and
    // vowels merge into the one before), kanji about two, Latin about one per two letters.
    private static double SourceSyllables(string text)
    {
        var n = 0.0;
        foreach (var c in text)
        {
            if ("ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ".Contains(c)) continue;
            if ((c >= 0x3041 && c <= 0x30FF) || IsHangul(c)) n += 1;
            else if ((c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF)) n += 2;
            else if (char.IsLetterOrDigit(c)) n += c < 0x250 ? 0.5 : 1;
        }
        return n;
    }

    // Syllables (morae) in a romanised word: one per vowel, a syllabic n, and a doubled
    // consonant ("tte" = small tsu).
    private static int LatinSyllables(string token)
    {
        var s = token.ToLowerInvariant();
        static bool Vowel(char c) => "aeiouāēīōūâêîôû".Contains(c);
        var n = 0;
        for (var i = 0; i < s.Length; i++)
        {
            var c = s[i];
            var next = i + 1 < s.Length ? s[i + 1] : '\0';
            if (Vowel(c)) n++;
            else if (c == 'n' && !Vowel(next) && next != 'y' && i > 0) n++;
            else if (char.IsLetter(c) && c == next && c != 'n') n++;
            else if (char.IsDigit(c)) n++;
        }
        return n;
    }

    // Apple spaces its Korean romanisation one syllable at a time ("u rin pi ryo"), and
    // keeps Latin words as they are. Each Korean piece takes one token per Hangul syllable
    // plus one per Latin word inside it. Returns null when the counts do not line up.
    private static LyricLineDto? TimeRomanText(LyricLineDto line, string romText)
    {
        var tokens = new List<string>();
        foreach (var raw in romText.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            // Punctuation on its own rides on the token before it.
            if (!raw.Any(char.IsLetterOrDigit) && tokens.Count > 0) tokens[^1] += raw;
            else tokens.Add(raw);
        }
        var words = new List<LyricWordDto>(line.Words!.Count);
        var at = 0;
        for (var i = 0; i < line.Words!.Count; i++)
        {
            var word = line.Words[i];
            var need = 0;
            var inLatin = false;
            foreach (var c in word.X)
            {
                if (IsHangul(c)) { need++; inLatin = false; }
                else if (char.IsLetterOrDigit(c)) { if (!inLatin) need++; inLatin = true; }
                else inLatin = false;
            }
            if (need == 0) continue;
            if (at + need > tokens.Count) return null;
            var x = string.Join(" ", tokens.Skip(at).Take(need));
            at += need;
            var next = i + 1 < line.Words.Count ? line.Words[i + 1].X : "";
            var joined = word.J == true && !word.X.Any(IsHangul) && !next.Any(IsHangul);
            words.Add(new LyricWordDto { T = word.T, E = word.E, J = joined ? true : null, X = x });
        }
        if (at != tokens.Count || words.Count == 0) return null;
        return new LyricLineDto { T = line.T, E = line.E, Words = words, Text = Join(words) };
    }

    private async Task<LyricsDto> GetCoreAsync(string title, string artist, string? album, double duration)
    {
        (artist, album) = ArtistText.SplitAlbum(artist, album);
        title = title.Trim();
        artist = artist.Trim();
        album = (album ?? "").Trim();
        if (title.Length == 0) return new LyricsDto();

        // The album is part of the key: YOASOBI's E-SIDE albums hold English versions with
        // the same title, artist and length as the Japanese songs, and must not share lyrics.
        var albumKey = AlbumKey(album);
        var key = Convert.ToHexString(SHA1.HashData(Encoding.UTF8.GetBytes(
            $"{Norm(title)}|{Norm(artist)}|{Math.Round(duration / 4)}" + (albumKey.Length > 0 ? "|" + albumKey : "")))).ToLowerInvariant();

        var inMemory = _memory.TryGetValue(key, out var hit) && DateTime.UtcNow < hit.Until;
        // Timing detail wins first. The app's copy can improve line timing to word
        // timing, but at the same level a successful remote result keeps its place.
        if (inMemory)
        {
            if (hit.Value.Timing == LyricsTiming.Word) return hit.Value;
            var local = LocalFallback(title, artist, album, duration);
            if (local is null || !PreferLyrics(hit.Value, local)) return hit.Value;
            RememberFetched(key, local, false);
            return local;
        }

        // Two devices asking for the same song share one lookup. Not tied to either request:
        // a remote that skips away must not cancel the fetch for the other one.
        return await _inflight.GetOrAdd(key, k => new Lazy<Task<LyricsDto>>(() => Task.Run(async () =>
        {
            try
            {
                var saved = ReadDisk(key);
                if (saved is not null && !saved.Local)
                {
                    var upgrade = saved.Timing == LyricsTiming.Word ? null : LocalFallback(title, artist, album, duration);
                    if (upgrade is not null && PreferLyrics(saved, upgrade)) saved = upgrade;
                    RememberFetched(key, saved, false);
                    return saved;
                }
                var found = await FetchAsync(title, artist, album, duration, improved => RememberFetched(key, improved, true));
                if (saved is not null && PreferLyrics(found, saved)) found = saved;
                if (found.Timing != LyricsTiming.Word)
                {
                    var local = LocalFallback(title, artist, album, duration);
                    if (local is not null && PreferLyrics(found, local)) found = local;
                }
                RememberFetched(key, found, false);
                Log.Info($"lyrics: '{title}' | '{artist}' | {duration:F0}s -> {found.Timing} from {found.Source ?? "nowhere"} ({found.Lines.Count} lines)");
                return found;
            }
            finally
            {
                _inflight.TryRemove(key, out _);
            }
        }))).Value;
    }

    private LyricsDto? LocalFallback(string title, string artist, string album, double duration, bool sureOnly = false)
    {
        try { return FromAppleMusic(title, artist, album, duration, sureOnly); }
        catch (Exception ex) { Log.Warn("lyrics: Apple Music file read failed: " + ex.Message); return null; }
    }

    private static bool HasLyrics(LyricsDto? value) => value is not null && value.Timing != LyricsTiming.None && value.Lines.Count > 0;

    private static bool PreferLyrics(LyricsDto current, LyricsDto candidate)
    {
        if (!HasLyrics(candidate)) return false;
        if (!HasLyrics(current)) return true;
        if (Rank(candidate.Timing) != Rank(current.Timing)) return Rank(candidate.Timing) > Rank(current.Timing);
        if (candidate.Local != current.Local) return !candidate.Local;
        return Quality(candidate) > Quality(current);
    }

    private void RememberFetched(string key, LyricsDto found, bool notify)
    {
        lock (_cacheGate)
        {
            // Never lose timing detail. At equal detail the remote lookup wins
            // over the app cache, regardless of which answer arrives later.
            if (_memory.TryGetValue(key, out var current) && DateTime.UtcNow < current.Until
                && !PreferLyrics(current.Value, found)) return;
            found.SavedAt = DateTime.UtcNow;
            found.Matcher = MatcherVersion;
            if (_memory.Count > 200) _memory.Clear();
            _memory[key] = (found.Local ? DateTime.UtcNow.AddSeconds(30)
                : DateTime.UtcNow.AddMinutes(found.Timing == LyricsTiming.None ? 3 : 360), found);
            if (found.Timing != LyricsTiming.None) WriteDisk(key, found);
        }
        if (notify) NotifyChanged();
    }

    private void NotifyChanged()
    {
        try { Changed?.Invoke(); } catch (Exception ex) { Log.WarnEvery("lyrics.changed", "lyrics change handler failed: " + ex.Message); }
    }

    // ---------------------------------------------------------------- Apple Music's own files
    //
    // While its lyrics view is open, the Apple Music app downloads each song's lyrics and
    // Windows keeps the answer as a file. Those files are the real thing: Apple's timing,
    // singers, background vocals and romanisation. Reading them needs no login and never
    // touches the app. A file only names its song by Apple's catalogue number, so the
    // store is asked once which song each number is, and the answer is remembered.

    private sealed class AppleId
    {
        public string Title { get; set; } = "";
        public string Artist { get; set; } = "";
        // Null = looked up before albums were recorded; the resolver fills it in later.
        public string? Album { get; set; }
        public double Duration { get; set; }
        public bool Known { get; set; }
        public DateTime TriedAt { get; set; }
    }

    private sealed record AppleFile(string Path, DateTime Written, string Id, double Length);

    private readonly object _appleGate = new();
    private Dictionary<string, AppleId> _appleIds = new();
    private readonly Dictionary<string, AppleFile> _appleFiles = new(StringComparer.OrdinalIgnoreCase);
    private DateTime _appleScanAt = DateTime.MinValue;
    private DateTime _appleBackoffUntil = DateTime.MinValue;

    private static string AppleIdsPath => Path.Combine(Config.Dir, "lyrics-apple-ids.json");

    private void LoadAppleIds()
    {
        try
        {
            if (File.Exists(AppleIdsPath))
                _appleIds = Json.Deserialize<Dictionary<string, AppleId>>(File.ReadAllText(AppleIdsPath)) ?? new();
        }
        catch { _appleIds = new(); }
    }

    private static readonly object AppleIdsSaveGate = new();

    private void SaveAppleIds()
    {
        try
        {
            Directory.CreateDirectory(Config.Dir);
            string json;
            lock (_appleGate) json = Json.Serialize(_appleIds);
            lock (AppleIdsSaveGate) Config.WriteFileAtomic(AppleIdsPath, json);
        }
        catch (Exception ex) { Log.Warn("lyrics: could not save Apple ids: " + ex.Message); }
    }

    private static string ReadShared(string path)
    {
        // The app may still be writing the file.
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        return reader.ReadToEnd();
    }

    private static string AppleTtml(string json)
    {
        using var doc = JsonDocument.Parse(json);
        if (!doc.RootElement.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Array || data.GetArrayLength() == 0) return "";
        var attributes = data[0].TryGetProperty("attributes", out var a) ? a : default;
        var ttml = Str(attributes, "ttmlLocalizations");
        return ttml.Length > 0 ? ttml : Str(attributes, "ttml");
    }

    private List<AppleFile> ScanAppleFiles()
    {
        lock (_appleGate)
        {
            if ((DateTime.UtcNow - _appleScanAt).TotalSeconds < 1.5) return _appleFiles.Values.ToList();
            _appleScanAt = DateTime.UtcNow;
            try
            {
                var packages = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages");
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var package in Directory.EnumerateDirectories(packages, "AppleInc.AppleMusicWin_*"))
                {
                    var cache = Path.Combine(package, "AC", "INetCache");
                    if (!Directory.Exists(cache)) continue;
                    foreach (var path in Directory.EnumerateFiles(cache, "*lyrics*.json", SearchOption.AllDirectories))
                    {
                        seen.Add(path);
                        var written = File.GetLastWriteTimeUtc(path);
                        if (_appleFiles.TryGetValue(path, out var known) && known.Written == written) continue;
                        try
                        {
                            var json = ReadShared(path);
                            using var doc = JsonDocument.Parse(json);
                            var id = Str(doc.RootElement.GetProperty("data")[0], "id");
                            if (id.Length == 0) continue;
                            var body = Regex.Match(AppleTtml(json), "<body[^>]*\\sdur=\"([^\"]+)\"");
                            var length = body.Success ? ParseTime(body.Groups[1].Value) : double.NaN;
                            _appleFiles[path] = new AppleFile(path, written, id, double.IsNaN(length) ? 0 : length);
                        }
                        catch { /* half-written or not lyrics; the next scan retries */ }
                    }
                }
                foreach (var gone in _appleFiles.Keys.Where(k => !seen.Contains(k)).ToList()) _appleFiles.Remove(gone);
            }
            catch (Exception ex) { Log.Warn("lyrics: Apple Music cache scan failed: " + ex.Message); }
            return _appleFiles.Values.ToList();
        }
    }

    // Asks the store which song a catalogue number is. Tries the home store, then others,
    // because a release sold only in Japan is unknown to other stores.
    // Returns true only when the song was identified, so remotes are told only about news.
    // A network failure is remembered like a miss (retried after 10 minutes) instead of
    // being retried every few seconds while the PC is offline.
    private async Task<bool> ResolveAppleIdAsync(string id)
    {
        if (DateTime.UtcNow < _appleBackoffUntil) return false;
        var entry = new AppleId { TriedAt = DateTime.UtcNow };
        foreach (var country in new[] { _config.Country, "US", "JP", "KR" }.Where(c => !string.IsNullOrWhiteSpace(c)).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(8));
                using var response = await _http.GetAsync($"https://itunes.apple.com/lookup?id={Uri.EscapeDataString(id)}&country={Uri.EscapeDataString(country)}", cts.Token);
                if (response.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
                {
                    _appleBackoffUntil = DateTime.UtcNow.AddSeconds(60);
                    return false;
                }
                if (!response.IsSuccessStatusCode) continue;
                using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cts.Token));
                if (!doc.RootElement.TryGetProperty("results", out var results) || results.ValueKind != JsonValueKind.Array) continue;
                foreach (var row in results.EnumerateArray())
                {
                    var name = Str(row, "trackName");
                    if (name.Length == 0) continue;
                    entry.Title = name;
                    entry.Artist = Str(row, "artistName");
                    entry.Album = Str(row, "collectionName");
                    entry.Duration = Num(row, "trackTimeMillis") / 1000;
                    entry.Known = true;
                    break;
                }
                if (entry.Known) break;
            }
            catch (Exception ex) when (ex is OperationCanceledException or HttpRequestException)
            {
                Log.Warn($"lyrics: store lookup for Apple id {id} failed ({ex.GetType().Name}), retrying in 10 minutes");
                break;
            }
            catch (JsonException) { }
        }
        lock (_appleGate) _appleIds[id] = entry;
        return entry.Known;
    }

    // Works through the files already on disk, slowly, so the store's lookup limit is
    // never reached. Newest first: those are the songs most likely to be played again.
    private void WakeAppleResolver()
    {
        try { _appleResolveWake.Release(); } catch (SemaphoreFullException) { }
    }

    private async Task ResolveAppleIdsLoopAsync()
    {
        await _appleResolveWake.WaitAsync(TimeSpan.FromSeconds(20));
        while (true)
        {
            var delay = TimeSpan.FromSeconds(60);
            try
            {
                string? next;
                var files = ScanAppleFiles();
                lock (_appleGate)
                    next = files.OrderByDescending(f => f.Written).Select(f => f.Id).Distinct()
                        .FirstOrDefault(id => !_appleIds.TryGetValue(id, out var e)
                            || (!e.Known && DateTime.UtcNow - e.TriedAt > TimeSpan.FromMinutes(10))
                            || (e.Known && e.Album is null && DateTime.UtcNow - e.TriedAt > TimeSpan.FromMinutes(10)));
                if (next is not null)
                {
                    var learned = await ResolveAppleIdAsync(next);
                    SaveAppleIds();
                    if (learned) NotifyChanged();
                    delay = TimeSpan.FromSeconds(6);
                }
            }
            catch (Exception ex) { Log.Warn("lyrics: Apple id resolve loop: " + ex.Message); }
            // A new lyric file can wake an idle resolver immediately. Keep a short
            // minimum between lookups even when several remotes are asking at once.
            await Task.Delay(TimeSpan.FromSeconds(2));
            await _appleResolveWake.WaitAsync(delay);
        }
    }

    private LyricsDto? FromAppleMusic(string title, string artist, string album, double duration, bool sureOnly)
    {
        var files = ScanAppleFiles();
        if (files.Count == 0) return null;

        // Identifying an unknown catalogue number needs the network. Do that in the
        // background, so even a slow store cannot hold up cached or online lyrics.
        WakeAppleResolver();

        AppleFile? best = null;
        var bestScore = -1.0;
        var bestLength = 0.0;
        var unknown = new List<AppleFile>();
        lock (_appleGate)
        {
            foreach (var file in files)
            {
                if (!_appleIds.TryGetValue(file.Id, out var entry)) continue;
                if (!entry.Known)
                {
                    // The store could not name it. Still usable if it was saved just now and
                    // runs exactly as long as the song that is playing.
                    if (duration > 0 && file.Length > 0 && Math.Abs(file.Length - duration) <= 2.5 && DateTime.UtcNow - file.Written < TimeSpan.FromMinutes(4))
                        unknown.Add(file);
                    continue;
                }
                if (!TitleMatches(title, entry.Title) || !ArtistMatches(artist, entry.Artist)) continue;
                // Same title on another album can be another language version (YOASOBI's
                // E-SIDE albums are English re-recordings). When both albums are known and
                // differ, skip the file: the web lookups, which know the album, cover it.
                var albumKnown = album.Length > 0 && !string.IsNullOrEmpty(entry.Album);
                var sameAlbum = albumKnown && AlbumMatches(album, entry.Album!);
                if (albumKnown && !sameAlbum) continue;
                var length = file.Length > 0 ? file.Length : entry.Duration;
                var score = (duration > 0 && length > 0 && DurationMatches(duration, length) ? 20 : 0)
                    + (sameAlbum ? 30 : 0)
                    + (Norm(entry.Title) == Norm(title) ? 4 : 0)
                    + (file.Written - DateTime.UtcNow).TotalDays / 1000;
                if (score > bestScore) { bestScore = score; best = file; bestLength = length; }
            }
        }
        // Named by the store and as long as the song, or it is not surely this recording.
        if (sureOnly && (best is null || !DurationMatches(duration, bestLength))) return null;
        best ??= unknown.Select(f => f.Id).Distinct().Count() == 1 ? unknown[0] : null;
        if (best is null) return null;

        var dto = ParseTtml(AppleTtml(ReadShared(best.Path)));
        if (dto is null) return null;
        dto = FixLiteralBreaks(dto);
        dto.Source = "Apple Music";
        dto.Local = true;
        return dto;
    }

    // Raise when a matching fix makes saved answers doubtful.
    private const int MatcherVersion = 5;

    private static LyricsDto? ReadDisk(string key)
    {
        try
        {
            var path = Path.Combine(CacheDir, key + ".json");
            if (!File.Exists(path)) return null;
            var dto = Json.Deserialize<LyricsDto>(File.ReadAllText(path));
            if (dto is null || dto.Lines.Count == 0) return null;
            // Word-timed lyrics are final. Anything less is looked up again after a week,
            // in case a better version has appeared.
            if (dto.Timing != LyricsTiming.Word && DateTime.UtcNow - dto.SavedAt > TimeSpan.FromDays(7)) return null;
            // Older versions could save another song's lyrics, from any source: look those up again.
            // So are answers without word timing (more places are asked for it since) and QQ Music's
            // (no longer used).
            if (dto.Matcher != MatcherVersion && !(dto.Matcher >= 3 && dto.Timing == LyricsTiming.Word && dto.Source?.StartsWith("QQ") != true)) return null;
            return FixLiteralBreaks(dto);
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { Log.WarnEvery("lyrics.disk." + key, $"lyrics cache read failed for {key}: {ex.Message}"); return null; }
    }

    private static void WriteDisk(string key, LyricsDto dto)
    {
        try
        {
            Directory.CreateDirectory(CacheDir);
            File.WriteAllText(Path.Combine(CacheDir, key + ".json"), Json.Serialize(dto));
        }
        catch (Exception ex) { Log.Warn("lyrics: could not save: " + ex.Message); }
    }

    private async Task<LyricsDto> FetchAsync(string title, string artist, string album, double duration, Action<LyricsDto> improved)
    {
        LyricsDto? best = null;
        var bestPriority = int.MaxValue;
        bool Consider(LyricsDto? candidate, int priority)
        {
            if (candidate is null || candidate.Lines.Count == 0) return false;
            candidate = FixLiteralBreaks(candidate);
            if (best is not null && (Rank(candidate.Timing) < Rank(best.Timing)
                || (Rank(candidate.Timing) == Rank(best.Timing) && priority >= bestPriority))) return false;
            best = candidate;
            bestPriority = priority;
            return true;
        }

        async Task<LyricsDto?> Try(Func<CancellationToken, Task<LyricsDto?>> source, CancellationToken token)
        {
            try { return await source(token); }
            catch (Exception ex) { Log.Warn("lyrics: source failed: " + ex.Message); return null; }
        }

        // All three start together. Give Apple's mirror a short head start in the
        // choice of result, without making every other source wait for its timeouts.
        var budget = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        var pending = new List<(Task<LyricsDto?> Task, int Priority)>
        {
            (Try(ct => FromAppleApiAsync(title, artist, album, duration, ct), budget.Token), -1),
            (Try(ct => FromLrcRedAsync(title, artist, album, duration, ct), budget.Token), 0),
            (Try(ct => FromLyricsPlusAsync(title, artist, album, duration, ct), budget.Token), 1),
            (Try(ct => FromLrcLibAsync(title, artist, album, duration, ct), budget.Token), 2),
        };
        Task grace = Task.Delay(Timeout.Infinite, budget.Token);
        while (pending.Count > 0)
        {
            var done = await Task.WhenAny(pending.Select(p => (Task)p.Task).Append(grace));
            if (done == grace) break;
            var entry = pending.First(p => p.Task == done);
            pending.Remove(entry);
            Consider(await entry.Task, entry.Priority);
            if (best?.Timing == LyricsTiming.Word && bestPriority <= 0) break;
            if (best is not null) grace = Task.Delay(best.Timing == LyricsTiming.Word ? 300 : 900);
        }
        // Return the first useful answer, then let slower services improve the saved
        // copy. Remotes are notified so line timing can upgrade to letter timing.
        async Task FinishAsync()
        {
            try
            {
                while (pending.Count > 0)
                {
                    var done = await Task.WhenAny(pending.Select(p => p.Task));
                    var entry = pending.First(p => p.Task == done);
                    pending.Remove(entry);
                    if (Consider(await entry.Task, entry.Priority) && best is not null) improved(best);
                }
            }
            catch (Exception ex) { Log.Warn("lyrics: background upgrade failed: " + ex.Message); }
            finally { budget.Dispose(); }
        }
        var first = best ?? new LyricsDto();
        _ = FinishAsync();
        return first;
    }

    // Apple's own lyrics from Apple Music's web service, when the user has pasted their
    // Apple Music token (tray menu). Same file the app saves, so no lyrics view is needed.
    private async Task<LyricsDto?> FromAppleApiAsync(string title, string artist, string album, double duration, CancellationToken ct)
    {
        if (!_appleApi.Enabled) return null;
        var json = await _appleApi.GetLyricsJsonAsync(title, artist, album, duration, TitleMatches, ArtistMatches, ct);
        if (json is null) return null;
        var dto = ParseTtml(AppleTtml(json));
        if (dto is null) return null;
        dto.Source = "Apple Music";
        return dto;
    }

    // Some lyric files write their line breaks as the two characters "\n" (as words of
    // their own, or inside a line's text), which squashed a whole verse into one line
    // (Pooka 'Perfect Star'). Split those into real lines. A word that then starts far
    // before the rest of its line (it soaked up an instrumental) is moved up against
    // the next word.
    private static bool IsLiteralBreak(string s) => s.Trim() is "\\n" or "/n" or "\\r\\n";

    internal static LyricsDto FixLiteralBreaks(LyricsDto dto)
    {
        if (!dto.Lines.Any(l => l.Text.Contains("\\n") || (l.Words?.Any(w => IsLiteralBreak(w.X)) ?? false))) return dto;
        var lines = new List<LyricLineDto>();
        foreach (var line in dto.Lines)
        {
            if (line.Words is { Count: > 0 } words)
            {
                var piece = new List<LyricWordDto>();
                void Flush()
                {
                    if (piece.Count == 0) return;
                    piece[^1].J = null;
                    PackStragglers(piece);
                    lines.Add(new LyricLineDto { T = piece[0].T, E = piece[^1].E, Text = Join(piece), Side = line.Side, Words = piece });
                    piece = new List<LyricWordDto>();
                }
                foreach (var w in words)
                {
                    if (IsLiteralBreak(w.X)) { Flush(); continue; }
                    piece.Add(w);
                }
                Flush();
                if (lines.Count > 0 && line.Bg is not null) lines[^1].Bg = line.Bg;
            }
            else if (line.Text.Contains("\\n"))
            {
                var parts = line.Text.Split("\\n").Select(p => p.Trim()).Where(p => p.Length > 0).ToList();
                if (parts.Count == 0) continue;
                var total = parts.Sum(p => p.Length);
                var span = Math.Max(0, line.E - line.T);
                double at = line.T;
                foreach (var p in parts)
                {
                    var len = span * p.Length / Math.Max(1, total);
                    lines.Add(new LyricLineDto { T = at, E = at + len, Text = p, Side = line.Side });
                    at += len;
                }
            }
            else lines.Add(line);
        }
        dto.Lines = lines;
        return dto;
    }

    private static void PackStragglers(List<LyricWordDto> words)
    {
        // Walk back from the end: a short word lasting several seconds is placed just
        // before the word after it, keeping at most 0.5 s of its length.
        for (var i = words.Count - 2; i >= 0; i--)
        {
            var w = words[i];
            var next = words[i + 1];
            if (w.X.Length > 6 || (w.E - w.T <= 2.5 && next.T - w.E <= 2.5)) continue;
            var end = next.T;
            w.E = end;
            w.T = end - 0.5;
        }
    }

    private static int Rank(string timing) => timing switch { LyricsTiming.Word => 3, LyricsTiming.Line => 2, LyricsTiming.Plain => 1, _ => 0 };
    private static int Quality(LyricsDto dto) => Rank(dto.Timing) * 10
        + (dto.Source == "Apple Music" ? 3
            : dto.Source?.Contains("lrc.red", StringComparison.OrdinalIgnoreCase) == true ? 2
            : dto.Source?.Contains("LyricsPlus", StringComparison.OrdinalIgnoreCase) == true ? 1 : 0);

    // ---------------------------------------------------------------- matching

    private static string Norm(string? text)
    {
        var s = (text ?? "").Normalize(NormalizationForm.FormKC).ToLowerInvariant();
        var sb = new StringBuilder(s.Length);
        foreach (var c in s)
            if (char.IsLetterOrDigit(c)) sb.Append(c);
        return sb.ToString();
    }

    // "Song (feat. Someone) [Remastered]" -> "Song": other catalogues word these extras differently.
    private static string BaseTitle(string title)
    {
        var s = Regex.Replace(title, @"\s*[\(\[][^\)\]]*\b(?:feat|featuring|ft|with|remaster(?:ed)?|version|ver|edit|explicit|clean|bonus|deluxe)\b[^\)\]]*[\)\]]", "", RegexOptions.IgnoreCase);
        s = Regex.Replace(s, @"\s+[\(\[]?(feat\.?|ft\.)\s.*$", "", RegexOptions.IgnoreCase);
        return s.Trim().Length > 0 ? s.Trim() : title;
    }

    private static string FirstArtist(string artist) => ArtistText.First(artist, dropAlbum: false, splitOnAnd: true);

    private static bool IsLatinTitle(string title) => !title.Any(c => char.IsLetter(c) && c > 'ɏ');

    private static bool TitleMatches(string want, string got)
    {
        var a = Norm(want);
        var b = Norm(got);
        if (a.Length == 0 || b.Length == 0) return false;
        if (a == b) return true;
        var c = Norm(BaseTitle(want));
        var d = Norm(BaseTitle(got));
        return c.Length > 0 && c == d;
    }

    private static bool ArtistMatches(string want, string got)
    {
        var a = Norm(want);
        var b = Norm(got);
        if (a.Length == 0 || b.Length == 0 || a == b) return true;
        return NameInside(want, got) || NameInside(got, want) || NameInside(got, FirstArtist(want));
    }

    // True when one name sits inside the other as whole words: "Eve" is in "Eve & Gwen Stefani" but
    // not in "Steve Lacy". Spacing and dots may differ ("AC/DC", "ACDC"). Chinese, Japanese and
    // Korean names have no spaces to go by, so there any overlap counts.
    private static bool NameInside(string whole, string part)
    {
        var wanted = Norm(part);
        if (wanted.Length == 0) return false;
        if (Regex.IsMatch(wanted, @"[\u1100-\u11ff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")) return Norm(whole).Contains(wanted);
        var words = Regex.Split(whole, @"[^\p{L}\p{N}]+").Select(Norm).Where(w => w.Length > 0).ToArray();
        for (var i = 0; i < words.Length; i++)
        {
            var run = "";
            for (var j = i; j < words.Length && run.Length < wanted.Length; j++) run += words[j];
            if (run == wanted) return true;
        }
        return false;
    }

    // A different cut of the same song (live, acoustic, extended) has different timing.
    private static bool DurationMatches(double want, double got) =>
        want <= 0 || got <= 0 || Math.Abs(want - got) <= 3.5;

    // What the extras in a title say about the recording: "Song (Acoustic Version)" -> acoustic.
    private static readonly string[] Cuts = ["live", "acoustic", "unplugged", "remix", "instrumental", "karaoke", "demo", "extended",
        "sped up", "slowed", "nightcore", "piano", "orchestral", "stripped", "radio edit", "taylor's version"];
    private static readonly string[] Languages = ["japanese", "korean", "english", "chinese", "mandarin", "cantonese", "spanish",
        "french", "german", "italian", "portuguese"];

    private static string Extras(string title, string[] words)
    {
        var parts = string.Join(" | ", Regex.Matches(title.ToLowerInvariant().Replace('\u2019', '\''), @"[(\[]([^)\]]*)[)\]]|\s-\s(.*)$")
            .Select(m => m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value));
        return string.Join(",", words.Where(word => Regex.IsMatch(parts, $@"\b{Regex.Escape(word)}\b")));
    }

    // "Song (Japanese Version)" and "Song" have different words, not just different timing.
    private static bool SameLanguage(string want, string got) => Extras(want, Languages) == Extras(got, Languages);

    // True when the timing cannot be trusted: the lengths are far apart, or the titles name
    // different recordings and the lengths do not say otherwise.
    private static bool OtherCut(string wantTitle, double wantLength, string gotTitle, double gotLength)
    {
        var known = wantLength > 0 && gotLength > 0;
        if (known && DurationMatches(wantLength, gotLength)) return false;
        return Extras(wantTitle, Cuts) != Extras(gotTitle, Cuts) || (known && Math.Abs(wantLength - gotLength) > 12);
    }

    // The words of another recording of the song are still right; its timing is not.
    private static LyricsDto Untime(LyricsDto dto)
    {
        if (dto.Timing == LyricsTiming.None) return dto;
        dto.Timing = LyricsTiming.Plain;
        dto.Duet = false;
        dto.Lines = dto.Lines.Where(l => l.Text.Length > 0).Select(l => new LyricLineDto
        {
            Text = l.Text,
            Rom = string.IsNullOrEmpty(l.Rom?.Text) ? null : new LyricLineDto { Text = l.Rom.Text },
        }).ToList();
        return dto;
    }

    // ---------------------------------------------------------------- lrc.red (Apple TTML)

    private static string AlbumKey(string album) => Norm(ArtistText.AlbumBase(album));

    internal static bool AlbumMatches(string want, string got)
    {
        var a = AlbumKey(want);
        var b = AlbumKey(got);
        return a.Length > 0 && b.Length > 0 && (a == b || a.Contains(b) || b.Contains(a));
    }

    private sealed record RedRow(string Title, string Artist, string Album, double Duration, string Timing, string Url);

    private async Task<List<RedRow>> AskLrcRedAsync(string query, CancellationToken cancellationToken)
    {
        var rows = new List<RedRow>();
        using var doc = await GetJsonAsync("https://lrc.red/api/v1?" + query, cancellationToken: cancellationToken);
        if (doc is null || !doc.RootElement.TryGetProperty("results", out var results) || results.ValueKind != JsonValueKind.Array) return rows;
        foreach (var row in results.EnumerateArray())
        {
            var link = Str(row, "lyricsUrl");
            var timing = Str(row, "timing_type");
            if (!link.StartsWith("https://", StringComparison.OrdinalIgnoreCase) || timing == LyricsTiming.None) continue;
            rows.Add(new RedRow(Str(row, "track_name"), Str(row, "artist_name"), Str(row, "album_name"), Num(row, "duration"), timing, link));
        }
        return rows;
    }

    // The same song's titles in the Japanese, Korean and Taiwanese stores, for a song the
    // home store shows in Latin letters. Empty when the store does not know the song.
    private async Task<List<string>> OriginalTitlesAsync(string title, string artist, string album, double duration, CancellationToken cancellationToken)
    {
        var names = new List<string>();
        var country = string.IsNullOrWhiteSpace(_config.Country) ? "US" : _config.Country;
        using var found = await GetJsonAsync($"https://itunes.apple.com/search?entity=song&limit=25&country={Uri.EscapeDataString(country)}&term={Uri.EscapeDataString(title + " " + FirstArtist(artist))}", 5, cancellationToken);
        if (found is null || !found.RootElement.TryGetProperty("results", out var results) || results.ValueKind != JsonValueKind.Array) return names;
        var id = results.EnumerateArray()
            .Where(r => TitleMatches(title, Str(r, "trackName")) && ArtistMatches(artist, Str(r, "artistName")))
            .Select(r => (Id: (long)Num(r, "trackId"), Album: AlbumMatches(album, Str(r, "collectionName")), Off: duration > 0 ? Math.Abs(Num(r, "trackTimeMillis") / 1000 - duration) : 0))
            .Where(r => r.Id > 0 && (r.Album || r.Off <= 4))
            .OrderByDescending(r => r.Album).ThenBy(r => r.Off).Select(r => r.Id).FirstOrDefault();
        if (id == 0) return names;
        var answers = await Task.WhenAll(new[] { "JP", "KR", "TW" }.Select(c =>
            GetJsonAsync($"https://itunes.apple.com/lookup?id={id}&country={c}", 5, cancellationToken)));
        foreach (var doc in answers)
        {
            if (doc is null) continue;
            using (doc)
            {
                if (!doc.RootElement.TryGetProperty("results", out var rows) || rows.ValueKind != JsonValueKind.Array) continue;
                foreach (var name in rows.EnumerateArray().Take(1).Select(r => Str(r, "trackName")))
                    if (name.Length > 0 && !IsLatinTitle(name) && !names.Contains(name)) names.Add(name);
            }
        }
        return names;
    }

    private async Task<LyricsDto?> FromLrcRedAsync(string title, string artist, string album, double duration, CancellationToken cancellationToken)
    {
        RedRow? pick = null;
        var seconds = duration > 0 ? $"&duration={Math.Round(duration).ToString(CultureInfo.InvariantCulture)}" : "";

        // Songs on the album itself come first. A song can share its title with another
        // version (YOASOBI's "Mister" is also the name of its English re-recording), and a
        // store may show a Japanese title in Latin letters, so the title alone is not
        // enough; the album tells the versions apart.
        if (album.Length > 0)
        {
            var onAlbum = (await AskLrcRedAsync($"artist={Uri.EscapeDataString(FirstArtist(artist))}&album={Uri.EscapeDataString(album)}{seconds}", cancellationToken))
                .Where(r => AlbumMatches(album, r.Album) && ArtistMatches(artist, r.Artist)).ToList();
            pick = onAlbum.Where(r => TitleMatches(title, r.Title) && SameLanguage(title, r.Title))
                .OrderBy(r => OtherCut(title, duration, r.Title, r.Duration)).ThenByDescending(r => r.Timing == LyricsTiming.Word).ThenBy(r => duration > 0 ? Math.Abs(r.Duration - duration) : 0).FirstOrDefault();
            // Only across scripts: two English titles that merely share a length are different
            // songs (Chicago's "Hard To Say I'm Sorry" 232 s took "Saturday In the Park" 233 s
            // from the same album).
            var otherScript = pick is null ? onAlbum.Where(r => IsLatinTitle(title) != IsLatinTitle(r.Title)).ToList() : [];
            if (otherScript.Count > 0)
            {
                // The album is there, but its titles are written in another script ("Yoru ni
                // kakeru" is listed as its Japanese title). The store knows the song under both.
                var names = IsLatinTitle(title) ? await OriginalTitlesAsync(title, artist, album, duration, cancellationToken) : [];
                pick = otherScript.FirstOrDefault(r => names.Any(n => TitleMatches(n, r.Title)));
                if (pick is null && names.Count == 0 && duration > 0)
                {
                    // Last resort: the length, only when a single song on the album comes close.
                    // "Yoru ni kakeru" (258 s, listed as 261) once took its 259 s neighbour's lyrics.
                    var near = otherScript.Where(r => r.Duration > 0 && Math.Abs(r.Duration - duration) <= 5).ToList();
                    if (near.Count == 1 && Math.Abs(near[0].Duration - duration) <= 1.2) pick = near[0];
                }
            }
        }

        if (pick is null)
        {
            var attempts = new List<(string Title, string Artist)> { (title, artist) };
            var loose = (BaseTitle(title), FirstArtist(artist));
            if (loose != attempts[0]) attempts.Add(loose);
            foreach (var (askTitle, askArtist) in attempts)
            {
                var bestScore = double.NegativeInfinity;
                foreach (var row in await AskLrcRedAsync($"track={Uri.EscapeDataString(askTitle)}&artist={Uri.EscapeDataString(askArtist)}{seconds}", cancellationToken))
                {
                    if (!TitleMatches(title, row.Title) || !ArtistMatches(artist, row.Artist) || !SameLanguage(title, row.Title)) continue;
                    // Another recording comes last: only its words can be used (see Untime). Right
                    // after a song change the remote may still hold the last song's length; it
                    // asks again when the right one arrives.
                    var score = (OtherCut(title, duration, row.Title, row.Duration) ? -50 : 0) + (row.Timing == LyricsTiming.Word ? 10 : 0)
                        + (Norm(row.Title) == Norm(title) ? 4 : 0)
                        + (AlbumMatches(album, row.Album) ? 15 : 0)
                        + (duration > 0 && row.Duration > 0 && DurationMatches(duration, row.Duration) ? 20 + 3.5 - Math.Abs(duration - row.Duration) : 0);
                    if (score > bestScore) { bestScore = score; pick = row; }
                }
                if (pick is not null) break;
            }
        }
        if (pick is null) return null;

        var ttml = await GetTextAsync(pick.Url, cancellationToken: cancellationToken);
        if (ttml is null) return null;
        var parsed = ParseTtml(ttml);
        if (parsed is null) return null;
        parsed.Source = "Apple Music (lrc.red)";
        // A title in another script says nothing about the cut, so only its length counts then.
        return OtherCut(title, duration, TitleMatches(title, pick.Title) ? pick.Title : title, pick.Duration) ? Untime(parsed) : parsed;
    }

    private static double ParseTime(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return double.NaN;
        var text = raw.Trim().TrimEnd('s');
        var parts = text.Split(':');
        double total = 0;
        foreach (var part in parts)
        {
            if (!double.TryParse(part, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) || !double.IsFinite(value)) return double.NaN;
            total = total * 60 + value;
        }
        return total;
    }

    private static string Role(XElement e) => (string?)e.Attribute(Ttm + "role") ?? "";

    public static LyricsDto? ParseTtml(string ttml)
    {
        XDocument doc;
        try { doc = XDocument.Parse(ttml, LoadOptions.PreserveWhitespace); }
        catch (System.Xml.XmlException ex) { Log.WarnEvery("lyrics.ttml", "TTML lyrics parse failed: " + ex.Message); return null; }
        if (doc.Root is null) return null;

        // Which singer goes on which side: the first person heard is on the left and a
        // second person is on the right. Groups ("everyone") stay on the left.
        var persons = new HashSet<string>();
        foreach (var agent in doc.Descendants(Ttm + "agent"))
        {
            var id = (string?)agent.Attribute(Xml + "id");
            if (id is not null && ((string?)agent.Attribute("type") ?? "person") == "person") persons.Add(id);
        }
        var sides = new Dictionary<string, int>();

        // Apple ships a Latin-letter version of Japanese, Chinese and Korean lines in the
        // file's header, keyed by line.
        var roman = new Dictionary<string, LyricLineDto>();
        var latin = doc.Descendants().Where(e => e.Name.LocalName == "transliteration")
            .Where(e => ((string?)e.Attribute(Xml + "lang") ?? "").Contains("-Latn", StringComparison.OrdinalIgnoreCase))
            .OrderBy(e => ((string?)e.Attribute(Xml + "lang") ?? "").Contains("jyutping", StringComparison.OrdinalIgnoreCase) ? 1 : 0)
            .FirstOrDefault();
        if (latin is not null)
        {
            foreach (var text in latin.Elements().Where(e => e.Name.LocalName == "text"))
            {
                var forKey = (string?)text.Attribute("for");
                if (forKey is null) continue;
                var romanMain = new List<LyricWordDto>();
                var romanBg = new List<LyricWordDto>();
                CollectWords(text, romanMain, romanBg, false);
                if (romanMain.Count > 0)
                    roman[forKey] = new LyricLineDto { T = romanMain[0].T, E = romanMain[^1].E, Words = romanMain, Text = Join(romanMain) };
                else
                {
                    var flat = Squash(VisibleText(text));
                    if (flat.Length > 0) roman[forKey] = new LyricLineDto { Text = flat };
                }
            }
        }

        var dto = new LyricsDto();
        var anyWords = false;
        var anyTimed = false;
        var plain = new List<string>();

        foreach (var p in doc.Descendants(Tt + "p"))
        {
            var begin = ParseTime((string?)p.Attribute("begin"));
            var end = ParseTime((string?)p.Attribute("end"));
            if (double.IsNaN(begin))
            {
                var text = Squash(VisibleText(p));
                if (text.Length > 0) plain.Add(text);
                continue;
            }
            anyTimed = true;

            var line = new LyricLineDto { T = begin, E = double.IsNaN(end) ? begin : end };
            var agentId = (string?)p.Attribute(Ttm + "agent")
                ?? (string?)p.Ancestors().Select(a => a.Attribute(Ttm + "agent")).FirstOrDefault(a => a is not null);
            if (agentId is not null && persons.Contains(agentId))
            {
                if (!sides.TryGetValue(agentId, out var side))
                {
                    side = sides.Count % 2;
                    sides[agentId] = side;
                }
                if (side == 1) line.Side = 1;
            }

            var main = new List<LyricWordDto>();
            var bg = new List<LyricWordDto>();
            CollectWords(p, main, bg, false);

            if (main.Count > 0)
            {
                anyWords = true;
                line.Words = main;
                line.Text = Join(main);
            }
            else
            {
                line.Text = Squash(VisibleText(p));
            }
            if (bg.Count > 0)
            {
                TrimBrackets(bg);
                if (bg.Count > 0) line.Bg = new LyricLineDto { T = bg[0].T, E = bg[^1].E, Words = bg, Text = Join(bg) };
            }
            if (line.Text.Length == 0 && line.Bg is null) continue;
            var lineKey = p.Attributes().FirstOrDefault(a => a.Name.LocalName == "key")?.Value;
            // A line that is already in Latin letters needs no second copy.
            if (lineKey is not null && roman.TryGetValue(lineKey, out var rom) && Norm(rom.Text) != Norm(line.Text)) line.Rom = rom;
            dto.Lines.Add(line);
        }

        if (!anyTimed)
        {
            if (plain.Count == 0) return null;
            var stamped = ParseStamped(plain);
            dto.Timing = stamped is null ? LyricsTiming.Plain : LyricsTiming.Line;
            dto.Lines = stamped ?? plain.Select(text => new LyricLineDto { Text = text }).ToList();
            dto.Duet = dto.Lines.Any(l => l.Side == 1);
        }
        else
        {
            dto.Lines = dto.Lines.OrderBy(l => l.T).ToList();
            dto.Timing = anyWords ? LyricsTiming.Word : LyricsTiming.Line;
            dto.Duet = sides.Count > 1 && dto.Lines.Any(l => l.Side == 1) && dto.Lines.Any(l => l.Side != 1);
            if (!dto.Duet) foreach (var l in dto.Lines) l.Side = null;
        }

        var writers = doc.Descendants().Where(e => e.Name.LocalName == "songwriter").Select(e => e.Value.Trim()).Where(v => v.Length > 0).Distinct().ToList();
        if (writers.Count > 0) dto.Writers = writers;
        return dto.Lines.Count > 0 ? dto : null;
    }

    // Some songs reach Apple as an .lrc text pasted in as plain words: "[02:24.66]..." with the
    // time in front of every line, the singer's name on a line of its own ("楠：") and the
    // credits on top. Returns the timed lines, or null for ordinary untimed lyrics. The same as
    // parseStamped in am-lyrics/page/lyrics-fetch.js.
    private static List<LyricLineDto>? ParseStamped(List<string> plain)
    {
        var text = string.Join('\n', plain);
        var all = ParseLrc(text, 0);
        if (all.Count < 5 || all.Count < plain.Count * 0.6) return null;
        // "[offset:500]" means every line comes half a second sooner.
        var offset = Regex.Match(text, @"^\[offset:\s*([+-]?\d+)\]", RegexOptions.IgnoreCase | RegexOptions.Multiline);
        if (offset.Success && double.TryParse(offset.Groups[1].Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var ms) && ms != 0)
            foreach (var line in all) { line.T = Math.Max(0, Math.Round(line.T - ms / 1000, 3)); line.E = Math.Max(0, Math.Round(line.E - ms / 1000, 3)); }
        // The title, then "words: someone", "music: someone" and so on, before anyone sings.
        static bool IsCredit(string line) => Regex.IsMatch(line, @"^[^:：]{1,12}[:：]\s*\S");
        var top = IsCredit(all[0].Text) ? 0 : 1;
        var first = top;
        while (first < all.Count && IsCredit(all[first].Text)) first++;
        if (first - top >= 2) all.RemoveRange(0, first);
        static string? Label(string line) => Regex.Match(line, @"^([^\s:：]{1,8})[:：]$") is { Success: true } m ? m.Groups[1].Value : null;
        static bool Together(string name) => Regex.IsMatch(name, "^(?:合|齐|齊|合唱|all|both|together)$", RegexOptions.IgnoreCase);
        var singers = all.Select(l => Label(l.Text)).OfType<string>().Where(name => !Together(name)).Distinct().ToList();
        var lines = new List<LyricLineDto>();
        var side = 0;
        foreach (var line in all)
        {
            if (Label(line.Text) is { } name) { side = singers.Count > 1 && !Together(name) ? singers.IndexOf(name) % 2 : 0; continue; }
            if (side == 1) line.Side = 1;
            lines.Add(line);
        }
        return lines.Count > 0 ? lines : null;
    }

    private static bool Skipped(XElement e)
    {
        var role = Role(e);
        return role is "x-translation" or "x-roman";
    }

    private static string VisibleText(XElement p)
    {
        var sb = new StringBuilder();
        void Walk(XNode node)
        {
            if (node is XText t) sb.Append(t.Value);
            else if (node is XElement e)
            {
                if (Skipped(e) || Role(e) == "x-bg") return;
                if (e.Name == Tt + "br") { sb.Append(' '); return; }
                foreach (var child in e.Nodes()) Walk(child);
            }
        }
        foreach (var node in p.Nodes()) Walk(node);
        return sb.ToString();
    }

    private static string Squash(string text) => Regex.Replace(text, @"\s+", " ").Trim();

    private static void CollectWords(XElement parent, List<LyricWordDto> main, List<LyricWordDto> bg, bool inBg)
    {
        foreach (var node in parent.Nodes())
        {
            if (node is XText text)
            {
                // White space between two timed pieces means a new word starts.
                var list = inBg ? bg : main;
                if (list.Count > 0 && text.Value.Length > 0 && char.IsWhiteSpace(text.Value[0])) list[^1].J = null;
                else if (list.Count > 0 && text.Value.Trim().Length > 0)
                {
                    // Loose text between spans (rare): keep it with the previous piece.
                    list[^1].X += text.Value.TrimEnd();
                    if (char.IsWhiteSpace(text.Value[^1])) list[^1].J = null;
                }
                continue;
            }
            if (node is not XElement e || e.Name != Tt + "span" || Skipped(e)) continue;
            var childBg = inBg || Role(e) == "x-bg";
            var begin = ParseTime((string?)e.Attribute("begin"));
            var hasTimedChildren = e.Elements(Tt + "span").Any(c => c.Attribute("begin") is not null);
            if (hasTimedChildren || double.IsNaN(begin))
            {
                var list = childBg ? bg : main;
                // A container ends the word before it.
                if (list.Count > 0) list[^1].J = null;
                CollectWords(e, main, bg, childBg);
                if (list.Count > 0) list[^1].J = null;
                continue;
            }
            var value = e.Value;
            if (value.Trim().Length == 0) continue;
            var end = ParseTime((string?)e.Attribute("end"));
            var word = new LyricWordDto
            {
                T = begin,
                E = double.IsNaN(end) ? begin + 0.3 : Math.Max(end, begin),
                X = value.Trim(),
                // Assume joined until white space proves otherwise.
                J = !char.IsWhiteSpace(value[^1]) ? true : null,
            };
            (childBg ? bg : main).Add(word);
        }
        if (!inBg && main.Count > 0) main[^1].J = null;
        if (bg.Count > 0) bg[^1].J = null;
    }

    private static string Join(List<LyricWordDto> words)
    {
        var sb = new StringBuilder();
        foreach (var word in words)
        {
            sb.Append(word.X);
            if (word.J != true) sb.Append(' ');
        }
        return sb.ToString().Trim();
    }

    // Apple writes background vocals as "(ooh, yeah)"; the small type already says that.
    private static void TrimBrackets(List<LyricWordDto> words)
    {
        if (words.Count == 0) return;
        if (words[0].X.StartsWith('(')) words[0].X = words[0].X[1..];
        if (words[^1].X.EndsWith(')')) words[^1].X = words[^1].X[..^1];
        words.RemoveAll(w => w.X.Length == 0);
    }

    // ---------------------------------------------------------------- LyricsPlus (Apple, Musixmatch)

    // How the singers sign their songs at home: "Mao Buyi, Mika Nakashima" -> "Mao Buyi, 中島美嘉".
    // The store's artist page keeps the Latin name, but the songs in the home store do not. Empty
    // when nobody is written differently there.
    private async Task<string> HomeArtistAsync(string artist)
    {
        static List<JsonElement> Rows(JsonDocument? doc) =>
            doc is not null && doc.RootElement.TryGetProperty("results", out var rows) && rows.ValueKind == JsonValueKind.Array ? rows.EnumerateArray().ToList() : [];
        var names = Regex.Split(artist, @"\s*[,&、]\s*").Where(n => n.Length > 0).Take(3).ToList();
        var country = string.IsNullOrWhiteSpace(_config.Country) ? "US" : _config.Country;
        var home = await Task.WhenAll(names.Select(async name =>
        {
            if (!IsLatinTitle(name)) return name;
            using var found = await GetJsonAsync($"https://itunes.apple.com/search?entity=musicArtist&limit=5&country={Uri.EscapeDataString(country)}&term={Uri.EscapeDataString(name)}", 5, CancellationToken.None);
            var id = Rows(found).Where(r => Norm(Str(r, "artistName")) == Norm(name)).Select(r => (long)Num(r, "artistId")).FirstOrDefault();
            if (id == 0) return name;
            foreach (var c in new[] { "JP", "KR", "TW" })
            {
                using var list = await GetJsonAsync($"https://itunes.apple.com/lookup?id={id}&entity=song&limit=5&country={c}", 5, CancellationToken.None);
                var signed = Rows(list).Where(r => (long)Num(r, "artistId") == id).Select(r => Str(r, "artistName"))
                    .FirstOrDefault(n => n.Length > 0 && !IsLatinTitle(n) && n.IndexOfAny([',', '&', '、']) < 0);
                if (signed is not null) return Regex.Replace(signed, @"\s+", "");
            }
            return name;
        }));
        var joined = string.Join(", ", home);
        return joined == string.Join(", ", names) ? "" : joined;
    }

    // It knows many Japanese, Korean and Chinese songs only by the names used at home: nothing
    // for "Yoru ni Kakeru", Apple's word timing for "夜に駆ける". With nothing word by word, ask again with the song's own title, then with the singers' own names.
    // That can take longer than the other sources get; remotes take it over when it arrives.
    private async Task<LyricsDto?> FromLyricsPlusAsync(string title, string artist, string album, double duration, CancellationToken cancellationToken)
    {
        var found = await AskLyricsPlusAsync(title, artist, album, duration, cancellationToken);
        if (found?.Timing == LyricsTiming.Word) return found;
        async Task<bool> TryAs(string name, string by)
        {
            var other = await AskLyricsPlusAsync(name, by, "", duration, CancellationToken.None);
            if (other is not null && (found is null || other.Timing == LyricsTiming.Word)) found = other;
            return found?.Timing == LyricsTiming.Word;
        }
        var latin = IsLatinTitle(title);
        var titles = latin ? await OriginalTitlesAsync(title, artist, album, duration, CancellationToken.None) : [title];
        if (titles.Count == 0) return found;
        if (latin) foreach (var name in titles) if (await TryAs(name, artist)) return found;
        var home = await HomeArtistAsync(artist);
        if (home.Length > 0) foreach (var name in titles) if (await TryAs(name, home)) return found;
        return found;
    }

    private async Task<LyricsDto?> AskLyricsPlusAsync(string title, string artist, string album, double duration, CancellationToken cancellationToken)
    {
        // Without QQ Music: each of its lines is a little early or late in its own way, and it puts
        // credits among the words.
        var query = $"title={Uri.EscapeDataString(title)}&artist={Uri.EscapeDataString(artist)}&source=apple,lyricsplus,deezer,musixmatch-word,musixmatch";
        if (album.Length > 0) query += $"&album={Uri.EscapeDataString(album)}";
        if (duration > 0) query += $"&duration={Math.Round(duration).ToString(CultureInfo.InvariantCulture)}";
        using var doc = await GetJsonAsync("https://lyricsplus.binimum.org/v2/lyrics/get?" + query, 8, cancellationToken);
        if (doc is null || !doc.RootElement.TryGetProperty("lyrics", out var rows) || rows.ValueKind != JsonValueKind.Array) return null;

        var meta = doc.RootElement.TryGetProperty("metadata", out var m) ? m : default;
        // This service answers with its closest guess, so check it is the same song. It does not
        // always say who sings or how long the song is; a line starting after our song has ended
        // also gives another song away.
        string gotTitle = "", names = "";
        double gotLength = 0;
        if (meta.ValueKind == JsonValueKind.Object)
        {
            gotTitle = Str(meta, "title");
            if (gotTitle.Length > 0 && (!TitleMatches(title, gotTitle) || !SameLanguage(title, gotTitle))) return null;
            names = meta.TryGetProperty("artists", out var artists) && artists.ValueKind == JsonValueKind.Array
                ? string.Join(", ", artists.EnumerateArray().Select(a => a.ValueKind == JsonValueKind.String ? a.GetString() : a.ValueKind == JsonValueKind.Object ? Str(a, "name") : ""))
                : Str(meta, "artist");
            if (names.Length > 0 && !ArtistMatches(artist, names)) return null;
            if (meta.TryGetProperty("totalDuration", out var total))
                gotLength = total.ValueKind == JsonValueKind.Number ? (total.GetDouble() > 10000 ? total.GetDouble() / 1000 : total.GetDouble())
                    : total.ValueKind == JsonValueKind.String ? ParseTime(total.GetString()) : 0;
            if (!double.IsFinite(gotLength)) gotLength = 0;
        }
        if (duration > 0 && rows.EnumerateArray().Any(row => Num(row, "time") / 1000 > duration + 3)) return null;
        // Same title but no proof of the artist, and the length is off: more likely another song.
        if (names.Length == 0 && duration > 0 && gotLength > 0 && !DurationMatches(duration, gotLength)) return null;

        var persons = new HashSet<string>();
        if (meta.ValueKind == JsonValueKind.Object && meta.TryGetProperty("agents", out var agents) && agents.ValueKind == JsonValueKind.Object)
            foreach (var agent in agents.EnumerateObject())
                if (Str(agent.Value, "type") is "person" or "") persons.Add(agent.Name);
        var sides = new Dictionary<string, int>();

        var dto = new LyricsDto { Source = "LyricsPlus" };
        var source = meta.ValueKind == JsonValueKind.Object ? Str(meta, "source") : "";
        if (Regex.IsMatch(source, @"\bqq\b", RegexOptions.IgnoreCase)) return null;
        if (source.Contains("Apple", StringComparison.OrdinalIgnoreCase)) dto.Source = "Apple Music (LyricsPlus)";
        else if (source.Length > 0) dto.Source = source + " (LyricsPlus)";
        var anyWords = false;
        var wordType = Str(doc.RootElement, "type") == "Word";
        double last = 0;

        foreach (var row in rows.EnumerateArray())
        {
            var start = Num(row, "time") / 1000;
            var length = Num(row, "duration") / 1000;
            var line = new LyricLineDto { T = start, E = start + length, Text = Squash(Str(row, "text")) };
            last = Math.Max(last, line.E);

            if (row.TryGetProperty("element", out var element) && element.ValueKind == JsonValueKind.Object)
            {
                var singer = Str(element, "singer");
                if (singer.Length > 0 && persons.Contains(singer))
                {
                    if (!sides.TryGetValue(singer, out var side))
                    {
                        side = sides.Count % 2;
                        sides[singer] = side;
                    }
                    if (side == 1) line.Side = 1;
                }
            }

            if (row.TryGetProperty("syllabus", out var syllables) && syllables.ValueKind == JsonValueKind.Array)
            {
                var main = new List<LyricWordDto>();
                var bg = new List<LyricWordDto>();
                foreach (var s in syllables.EnumerateArray())
                {
                    var raw = Str(s, "text");
                    if (raw.Trim().Length == 0) continue;
                    var t = Num(s, "time") / 1000;
                    var word = new LyricWordDto
                    {
                        T = t,
                        E = t + Math.Max(0, Num(s, "duration") / 1000),
                        X = raw.Trim(),
                        J = char.IsWhiteSpace(raw[^1]) ? null : true,
                    };
                    var isBg = s.TryGetProperty("isBackground", out var b) && b.ValueKind == JsonValueKind.True;
                    (isBg ? bg : main).Add(word);
                }
                if (main.Count > 0) main[^1].J = null;
                if (bg.Count > 0) bg[^1].J = null;
                if (main.Count > 0 && wordType)
                {
                    anyWords = true;
                    line.Words = main;
                    line.Text = Join(main);
                }
                if (bg.Count > 0)
                {
                    TrimBrackets(bg);
                    if (bg.Count > 0) line.Bg = new LyricLineDto { T = bg[0].T, E = bg[^1].E, Words = bg, Text = Join(bg) };
                }
            }
            if (line.Text.Length == 0 && line.Bg is null) continue;
            dto.Lines.Add(line);
        }
        if (dto.Lines.Count == 0) return null;

        var timed = dto.Lines.Any(l => l.T > 0 || l.E > 0);
        dto.Timing = !timed ? LyricsTiming.Plain : anyWords ? LyricsTiming.Word : LyricsTiming.Line;
        dto.Duet = sides.Count > 1 && dto.Lines.Any(l => l.Side == 1) && dto.Lines.Any(l => l.Side != 1);
        if (!dto.Duet) foreach (var l in dto.Lines) l.Side = null;
        if (meta.ValueKind == JsonValueKind.Object && meta.TryGetProperty("songWriters", out var w) && w.ValueKind == JsonValueKind.Array)
        {
            var writers = w.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString() ?? "").Where(x => x.Length > 0).ToList();
            if (writers.Count > 0) dto.Writers = writers;
        }
        return OtherCut(title, duration, gotTitle.Length > 0 ? gotTitle : title, gotLength) ? Untime(dto) : dto;
    }

    // ---------------------------------------------------------------- LRCLIB (line by line)

    // The timed lines of an .lrc text. The last one ends with the song.
    private static List<LyricLineDto> ParseLrc(string synced, double duration)
    {
        var lines = new List<LyricLineDto>();
        foreach (var raw in synced.Split('\n'))
        {
            // A repeated line can carry all its times at once: [00:10.00][01:20.00]text
            var match = Regex.Match(raw, @"^\s*((?:\[\d+:\d+(?:\.\d+)?\]\s*)+)(.*)$");
            if (!match.Success) continue;
            foreach (Match at in Regex.Matches(match.Groups[1].Value, @"\[(\d+):(\d+(?:\.\d+)?)\]"))
                lines.Add(new LyricLineDto
                {
                    T = int.Parse(at.Groups[1].Value, CultureInfo.InvariantCulture) * 60 + double.Parse(at.Groups[2].Value, CultureInfo.InvariantCulture),
                    Text = match.Groups[2].Value.Trim(),
                });
        }
        lines = lines.OrderBy(l => l.T).ToList();
        // A line lasts until the next one starts. Empty lines only mark a pause.
        for (var i = 0; i < lines.Count; i++)
            lines[i].E = i + 1 < lines.Count ? lines[i + 1].T : (duration > 0 ? duration : lines[i].T + 5);
        lines.RemoveAll(l => l.Text.Length == 0);
        return lines;
    }

    private async Task<LyricsDto?> FromLrcLibAsync(string title, string artist, string album, double duration, CancellationToken cancellationToken)
    {
        JsonElement? pick = null;
        JsonDocument? keep = null;
        JsonDocument? exactDoc = null;
        // A transcription in Latin letters of a Japanese, Korean or Chinese song is a
        // different thing from its lyrics; when both exist, the song's own script wins.
        static bool OwnScript(string text) => text.Any(c => c >= 0x0370);
        try
        {
            keep = await GetJsonAsync($"https://lrclib.net/api/search?track_name={Uri.EscapeDataString(BaseTitle(title))}&artist_name={Uri.EscapeDataString(FirstArtist(artist))}", cancellationToken: cancellationToken);
            if (keep is not null && keep.RootElement.ValueKind == JsonValueKind.Array)
            {
                var bestScore = double.NegativeInfinity;
                foreach (var row in keep.RootElement.EnumerateArray())
                {
                    var gotDuration = Num(row, "duration");
                    if (!TitleMatches(title, Str(row, "trackName")) || !ArtistMatches(artist, Str(row, "artistName"))
                        || !SameLanguage(title, Str(row, "trackName"))) continue;
                    var timed = Str(row, "syncedLyrics");
                    var text = timed.Length > 0 ? timed : Str(row, "plainLyrics");
                    if (text.Length == 0) continue;
                    var score = (OtherCut(title, duration, Str(row, "trackName"), gotDuration) ? -50 : 0)
                        + (timed.Length > 0 ? 10 : 0)
                        + (OwnScript(text) ? 6 : 0)
                        + (duration > 0 && gotDuration > 0 && DurationMatches(duration, gotDuration) ? 20 + 3.5 - Math.Abs(duration - gotDuration) : 0);
                    if (score > bestScore) { bestScore = score; pick = row; }
                }
            }
            if (pick is null && duration > 0)
            {
                var exact = $"https://lrclib.net/api/get?track_name={Uri.EscapeDataString(title)}&artist_name={Uri.EscapeDataString(artist)}"
                    + (album.Length > 0 ? $"&album_name={Uri.EscapeDataString(album)}" : "")
                    + $"&duration={Math.Round(duration).ToString(CultureInfo.InvariantCulture)}";
                exactDoc = await GetJsonAsync(exact, cancellationToken: cancellationToken);
                if (exactDoc is not null && exactDoc.RootElement.ValueKind == JsonValueKind.Object && exactDoc.RootElement.TryGetProperty("id", out _))
                    pick = exactDoc.RootElement;
            }
            if (pick is null) return null;

            var dto = new LyricsDto { Source = "LRCLIB" };
            var synced = Str(pick.Value, "syncedLyrics");
            if (synced.Length > 0)
            {
                dto.Lines = ParseLrc(synced, duration);
                if (dto.Lines.Count > 0)
                {
                    dto.Timing = LyricsTiming.Line;
                    var gotTitle = Str(pick.Value, "trackName");
                    return OtherCut(title, duration, gotTitle.Length > 0 ? gotTitle : title, Num(pick.Value, "duration")) ? Untime(dto) : dto;
                }
            }
            var plain = Str(pick.Value, "plainLyrics");
            if (plain.Length == 0) return null;
            dto.Lines = plain.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0).Select(l => new LyricLineDto { Text = l }).ToList();
            dto.Timing = LyricsTiming.Plain;
            return dto.Lines.Count > 0 ? dto : null;
        }
        finally
        {
            keep?.Dispose();
            exactDoc?.Dispose();
        }
    }

    // ---------------------------------------------------------------- plumbing

    private static string Str(JsonElement parent, string name) => parent.Str(name);

    private static double Num(JsonElement parent, string name) => parent.Num(name);

    private async Task<JsonDocument?> GetJsonAsync(string url, int timeoutSeconds = 10, CancellationToken cancellationToken = default)
    {
        var text = await GetTextAsync(url, timeoutSeconds, cancellationToken);
        if (text is null) return null;
        try { return JsonDocument.Parse(text); }
        catch (JsonException ex) { Log.WarnEvery("lyrics.json." + new Uri(url).Host, $"lyrics JSON from {new Uri(url).Host} was unreadable: {ex.Message}"); return null; }
    }

    private async Task<string?> GetTextAsync(string url, int timeoutSeconds = 10, CancellationToken cancellationToken = default)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        try
        {
            using var response = await _http.GetAsync(url, cts.Token);
            if (!response.IsSuccessStatusCode) return null;
            var text = await response.Content.ReadAsStringAsync(cts.Token);
            // Lyrics are small. Anything huge is not lyrics.
            return text.Length > 2_000_000 ? null : text;
        }
        catch (OperationCanceledException) { return null; }
        catch (HttpRequestException) { return null; }
    }
}
