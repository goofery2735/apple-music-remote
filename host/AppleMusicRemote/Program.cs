using System.Runtime.InteropServices;
using System.Text;

namespace AppleMusicRemote;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        var probe = args.Any(a => a.Equals("--probe", StringComparison.OrdinalIgnoreCase));
        var console = args.Any(a => a.Equals("--console", StringComparison.OrdinalIgnoreCase)) || probe;
        var urlIndex = Array.FindIndex(args, a => a.Equals("--url", StringComparison.OrdinalIgnoreCase));

        if (console) AllocConsole();

        if (urlIndex >= 0 && urlIndex + 1 < args.Length)
        {
            Launcher.OpenUrl(args[urlIndex + 1]);
            return;
        }

        using var mutex = new Mutex(true, @"Global\AppleMusicRemote", out var created);
        if (!created && !probe)
        {
            // The startup entry and the watchdog can both start it at logon; only a
            // launch by hand (desktop shortcut) needs to be told it is already running.
            var quiet = args.Any(a => a.Equals("--quiet", StringComparison.OrdinalIgnoreCase));
            if (!quiet) MessageBox.Show("Apple Music Remote is already running. Use the tray icon.", "Apple Music Remote");
            return;
        }

        // Log unhandled exceptions: the host once exited with nothing logged.
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            Log.Warn($"FATAL unhandled exception (terminating={e.IsTerminating}): {e.ExceptionObject}");
        TaskScheduler.UnobservedTaskException += (_, e) =>
        {
            Log.Warn("unobserved task exception: " + e.Exception);
            e.SetObserved();
        };
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, e) => Log.Warn("UI thread exception (kept running): " + e.Exception);
        AppDomain.CurrentDomain.ProcessExit += (_, _) => Log.Info($"process exiting (exit code {Environment.ExitCode})");
        Microsoft.Win32.SystemEvents.SessionEnding += (_, e) => Log.Info("Windows session ending: " + e.Reason);

        var config = Config.Load();
        var smtc = new SmtcService();
        var audio = new AudioService(config.Outputs);
        var uia = new UiaService();
        uia.TrayMondPath = config.TrayMondPath;
        var catalog = new CatalogService(config);
        var queue = new QueueService();

        if (probe)
        {
            RunProbe(smtc, audio, uia, catalog).GetAwaiter().GetResult();
            return;
        }

        try { File.Delete(Config.ExitedFlag); }
        catch (Exception ex) { Log.Warn("could not remove the exit note: " + ex.Message); }

        var server = new RemoteServer(config, smtc, audio, uia, catalog, queue);
        try
        {
            server.StartAsync().GetAwaiter().GetResult();
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not start the remote server: " + ex.Message, "Apple Music Remote");
            return;
        }

        if (!console) HideConsole();
        CachePrune.Start();

        ApplicationConfiguration.Initialize();
        Application.Run(new TrayApp(config, server, smtc, uia));
        Log.Info("tray loop ended (Exit chosen or the app was told to close)");
        server.StopAsync().GetAwaiter().GetResult();
        audio.Dispose();
    }

    private static async Task RunProbe(SmtcService smtc, AudioService audio, UiaService uia, CatalogService catalog)
    {
        Console.OutputEncoding = Encoding.UTF8;
        Console.WriteLine("=== SMTC ===");
        await smtc.RefreshAsync();
        Console.WriteLine($"connected={smtc.Connected} playing={smtc.Playing} status={smtc.Status}");
        Console.WriteLine($"track={smtc.Track?.Title} | {smtc.Track?.Artist} | {smtc.Track?.Album}");
        Console.WriteLine($"position={smtc.PositionSeconds:0.0}s duration={smtc.Duration.TotalSeconds:0.0}s");
        Console.WriteLine("controls: " + smtc.DescribeControls());
        Console.WriteLine($"artwork bytes={smtc.Artwork?.Length ?? 0}");

        Console.WriteLine();
        Console.WriteLine("=== AUDIO ===");
        Console.WriteLine("default: " + audio.GetDefaultName());
        foreach (var device in audio.GetDevices())
            Console.WriteLine($"  {(device.IsDefault ? "*" : " ")} [{device.Kind}] {device.Name}");
        Console.WriteLine($"system volume={audio.GetSystemVolume():0.00} muted={audio.GetSystemMute()}");
        var pid = uia.AppleMusicPid;
        Console.WriteLine($"app volume (pid {pid})={audio.GetAppVolume(pid)?.ToString("0.00") ?? "n/a"}");
        Console.WriteLine("sessions:");
        Console.WriteLine(audio.DumpSessions());

        Console.WriteLine();
        Console.WriteLine("=== UIA ===");
        Console.WriteLine(uia.DumpSummary());

        Console.WriteLine();
        Console.WriteLine("=== CATALOG ===");
        var results = await catalog.SearchAsync("daydream tayori", 3);
        Console.WriteLine($"results={results.Count} error={catalog.LastError ?? "none"}");
        foreach (var track in results)
            Console.WriteLine($"  {track.Title} | {track.Artist} | {track.Url} | {track.Art}");
    }

    [DllImport("kernel32.dll")]
    private static extern bool AllocConsole();

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int command);

    private static void HideConsole()
    {
        var handle = GetConsoleWindow();
        if (handle != IntPtr.Zero) ShowWindow(handle, 0);
    }
}
