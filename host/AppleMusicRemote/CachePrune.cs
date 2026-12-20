namespace AppleMusicRemote;

/// <summary>
/// Keeps the saved covers and lyrics folders from growing forever.
/// Runs a minute after start and then once a day; only the oldest files beyond the cap
/// go, so songs played recently keep their cover and lyrics.
/// </summary>
internal static class CachePrune
{
    private static readonly (string Folder, string Pattern, int MaxFiles)[] Folders =
    {
        ("covers", "*.jpg", 1500),
        // Full-size copies (about 300 KB each, ~450 MB): kept for as many songs as the small ones.
        // Only 400 used to be kept, so most songs served their 320 px copy as the big cover
        // and it sharpened visibly when the PC's own cover arrived.
        (Path.Combine("covers", "big"), "*.jpg", 1500),
        ("lyrics", "*.json", 2000),
    };

    public static void Start()
    {
        _ = Task.Run(async () =>
        {
            await Task.Delay(TimeSpan.FromMinutes(1));
            while (true)
            {
                foreach (var (folder, pattern, max) in Folders) Prune(Path.Combine(Config.Dir, folder), pattern, max);
                await Task.Delay(TimeSpan.FromDays(1));
            }
        });
    }

    private static void Prune(string dir, string pattern, int maxFiles)
    {
        try
        {
            if (!Directory.Exists(dir)) return;
            var files = new DirectoryInfo(dir).GetFiles(pattern);
            var removed = 0;
            var failed = 0;
            foreach (var file in files.OrderByDescending(f => f.LastWriteTimeUtc).Skip(maxFiles))
            {
                try { file.Delete(); removed++; } catch { failed++; }
            }
            if (failed > 0) Log.Warn($"cache prune: {Path.GetFileName(dir)} could not delete {failed} files");
            Log.Info($"cache prune: {Path.GetFileName(dir)} has {files.Length - removed} files (cap {maxFiles}), removed {removed}");
        }
        catch (Exception ex)
        {
            Log.Warn($"cache prune: {dir} failed: {ex.Message}");
        }
    }
}
