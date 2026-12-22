using System.Diagnostics;
using System.Text.RegularExpressions;
using System.Drawing.Drawing2D;
using Microsoft.Win32;
using QRCoder;

namespace AppleMusicRemote;

public sealed class TrayApp : ApplicationContext
{
    private readonly Config _config;
    private readonly RemoteServer _server;
    private readonly SmtcService _smtc;
    private readonly UiaService _uia;
    private readonly NotifyIcon _icon;
    private readonly System.Windows.Forms.Timer _timer;
    private QrForm? _qr;
    private readonly SynchronizationContext? _ui;

    public TrayApp(Config config, RemoteServer server, SmtcService smtc, UiaService uia)
    {
        _config = config;
        _server = server;
        _smtc = smtc;
        _uia = uia;
        // Windows Forms only sets one up with the first control, which does not exist yet here:
        // left empty, "Paired" messages from the server had nowhere to go.
        _ui = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
        // The QR window shows a one-time code; once a device has used it, the code is dead.
        _server.Paired += name => _ui?.Post(_ =>
        {
            if (_qr is { IsDisposed: false }) _qr.Close();
            _icon?.ShowBalloonTip(4000, "Apple Music Remote", "Paired: " + name, ToolTipIcon.Info);
        }, null);

        var menu = new ContextMenuStrip();
        menu.Items.Add(new ToolStripMenuItem("Open remote", null, (_, _) => OpenRemote()) { Font = new Font(SystemFonts.MenuFont, FontStyle.Bold) });
        menu.Items.Add(new ToolStripMenuItem("Copy link", null, (_, _) => CopyLink()));
        menu.Items.Add(new ToolStripMenuItem("Copy pairing code", null, (_, _) => CopyPairCode()));
        menu.Items.Add(new ToolStripMenuItem("Show address", null, (_, _) => ShowAddress()));
        menu.Items.Add(new ToolStripMenuItem("Show QR code", null, (_, _) => ShowQr()));
        menu.Items.Add(new ToolStripSeparator());
        var pairItem = new ToolStripMenuItem("Pairing code: " + config.PairCode) { Enabled = false };
        menu.Items.Add(pairItem);
        // The code changes after every successful pairing, so refresh it on open. Opening
        // the menu shows the code, so that is also what lets codes work for 5 minutes.
        menu.Opening += (_, _) =>
        {
            _server.OpenPairing();
            pairItem.Text = "Pairing code: " + _config.PairCode + " (works 5 min)";
        };
        menu.Items.Add(new ToolStripMenuItem("Open Apple Music", null, (_, _) => _uia.LaunchApp()));
        menu.Items.Add(new ToolStripMenuItem("Paste Apple Music keys (for lyrics)", null, (_, _) => PasteAppleToken()));
        AppleLyricsApi.TokenRejected += () => _icon?.ShowBalloonTip(8000, "Apple Music Remote",
            "Apple refused your Apple Music keys (they expire every few months), so word-by-word lyrics may be missing. Copy fresh ones from music.apple.com and use \"Paste Apple Music keys\" in this menu.", ToolTipIcon.Warning);
        menu.Items.Add(new ToolStripSeparator());
        var autoStart = new ToolStripMenuItem("Start with Windows");
        autoStart.Click += (_, _) =>
        {
            ToggleAutoStart();
            autoStart.Checked = IsAutoStartEnabled();
        };
        autoStart.Checked = IsAutoStartEnabled();
        autoStart.CheckOnClick = false;
        menu.Items.Add(autoStart);
        menu.Items.Add(new ToolStripMenuItem("Open logs", null, (_, _) => OpenLogs()));
        var devices = new ToolStripMenuItem("Remove a paired device");
        devices.DropDownItems.Add(new ToolStripMenuItem("(loading)") { Enabled = false });
        devices.DropDownOpening += (_, _) =>
        {
            devices.DropDownItems.Clear();
            var paired = _server.PairedDevices();
            if (paired.Count == 0) devices.DropDownItems.Add(new ToolStripMenuItem("(no paired devices)") { Enabled = false });
            foreach (var (id, name) in paired)
                devices.DropDownItems.Add(new ToolStripMenuItem(name, null, (_, _) => RemoveDevice(id, name)));
        };
        menu.Items.Add(devices);
        menu.Items.Add(new ToolStripMenuItem("Unpair all devices...", null, (_, _) => UnpairAll()));
        menu.Items.Add(new ToolStripMenuItem("Exit", null, (_, _) => ExitApp()));

        _icon = new NotifyIcon
        {
            Icon = BuildIcon(),
            Visible = true,
            Text = "Apple Music Remote",
            ContextMenuStrip = menu,
        };
        _icon.DoubleClick += (_, _) => OpenRemote();

        _timer = new System.Windows.Forms.Timer { Interval = 2000 };
        _timer.Tick += (_, _) => UpdateTooltip();
        _timer.Start();
        UpdateTooltip();
    }

    private void UpdateTooltip()
    {
        try
        {
            var track = _smtc.Track;
            var text = track is null
                ? $"Apple Music Remote\n{_config.LanIp()}:{_config.Port}"
                : $"Apple Music Remote\n{track.Title} - {track.Artist}";
            if (text.Length > 120) text = text[..117] + "...";
            _icon.Text = text;
        }
        catch (Exception ex) { Log.WarnEvery("tray.tooltip", "tooltip update failed: " + ex.Message); }
    }

    // Opens the remote with a one-time pairing code rather than the key, so the key never
    // lands in the browser's history. A browser that is already paired ignores the code.
    private void OpenRemote()
    {
        _server.OpenPairing();
        try { Process.Start(new ProcessStartInfo(_server.LocalPairUrl) { UseShellExecute = true }); }
        catch (Exception ex) { MessageBox.Show(ex.Message, "Apple Music Remote"); }
    }

    // Links that leave this PC carry the one-time pairing code (works 5 minutes, once),
    // never the permanent key, so a glimpsed or forwarded link cannot be reused.
    private void CopyLink()
    {
        _server.OpenPairing();
        try { Clipboard.SetText(_server.PairUrl); }
        catch (Exception ex) { Log.Warn("copy link failed: " + ex.Message); }
    }

    // Takes the keys from the clipboard so they never have to be typed or shown anywhere.
    // Easiest: one "Copy as cURL" of an amp-api.music.apple.com request from the browser's
    // developer tools holds both. A single bare key, or a cookie line, also works.
    private void PasteAppleToken()
    {
        string text;
        try { text = Clipboard.GetText(); } catch { text = ""; }
        // Windows "cmd" style copies put ^ escapes everywhere; neither key uses that character.
        text = text.Replace("^", "").Trim().Trim('"', '\'');
        var dev = Regex.Match(text, @"authorization:\s*Bearer\s+(eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+)", RegexOptions.IgnoreCase);
        // Firefox copies cookie values URL-encoded (%2B for +, %2F for /, %3D for =).
        var user = Regex.Match(text, @"media-user-token\s*[:=]\s*([A-Za-z0-9+/=_.\-%]{60,})", RegexOptions.IgnoreCase);
        string? devValue = dev.Success ? dev.Groups[1].Value : null;
        string? userValue = user.Success ? Uri.UnescapeDataString(user.Groups[1].Value) : null;
        if (userValue is null)
        {
            // Never log the key. Only say whether its label was there and which character
            // ended the read, so a format this does not know can be fixed.
            var label = Regex.Match(text, @"media-user-token\s*[:=]\s*", RegexOptions.IgnoreCase);
            if (!label.Success) Log.Info("apple lyrics: paste had no media-user-token label");
            else
            {
                var rest = text[(label.Index + label.Length)..];
                var good = Regex.Match(rest, @"^[A-Za-z0-9+/=_.\-%]*").Length;
                var stop = good < rest.Length ? $"U+{(int)rest[good]:X4}" : "end of text";
                Log.Info($"apple lyrics: media-user-token label found but value read stopped after {good} characters at {stop}");
            }
        }
        if (devValue is null && userValue is null && !text.Contains(' ') && !text.Contains('\n'))
        {
            if (Regex.IsMatch(text, @"^eyJ[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+\.[A-Za-z0-9_\-]+$")) devValue = text;
            else if (text.Length >= 60 && Regex.IsMatch(text, @"^[A-Za-z0-9+/=_.\-%]+$")) userValue = text;
        }
        if (devValue is null && userValue is null)
        {
            _icon.ShowBalloonTip(7000, "Apple Music Remote",
                "No Apple Music keys found on the clipboard. Copy a request to amp-api.music.apple.com with \"Copy as cURL\" first.", ToolTipIcon.Warning);
            return;
        }
        if (devValue is not null) _config.AppleDeveloperToken = devValue;
        if (userValue is not null) _config.AppleMediaUserToken = userValue;
        _config.Save();
        try { Clipboard.Clear(); } catch { }
        Log.Info($"apple lyrics: keys pasted (authorization {(devValue is null ? "unchanged" : "updated")}, media-user-token {(userValue is null ? "unchanged" : "updated")})");
        var missing = string.IsNullOrWhiteSpace(_config.AppleDeveloperToken) ? "the authorization key"
            : string.IsNullOrWhiteSpace(_config.AppleMediaUserToken) ? "the media-user-token" : null;
        _icon.ShowBalloonTip(6000, "Apple Music Remote", missing is null
            ? "Keys saved. Word-by-word lyrics now come straight from Apple Music."
            : $"Saved, but {missing} is still missing. Copy it and use this menu item again.", missing is null ? ToolTipIcon.Info : ToolTipIcon.Warning);
    }

    private void UnpairAll()
    {
        var answer = MessageBox.Show(
            "Every paired iPad, phone and browser loses access straight away, including a lost or borrowed one.\n\n" +
            "You will need to pair each of your own devices again (Show QR code, or the address plus the new pairing code).\n\nUnpair all devices?",
            "Apple Music Remote", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
        if (answer != DialogResult.Yes) return;
        // The QR window shows a pairing code that is about to change.
        if (_qr is { IsDisposed: false }) _qr.Close();
        _server.UnpairAll();
        _icon.ShowBalloonTip(6000, "Apple Music Remote",
            "All devices unpaired. New pairing code: " + _config.PairCode, ToolTipIcon.Info);
        _server.OpenPairing();
    }

    private void RemoveDevice(string id, string name)
    {
        var older = id == RemoteServer.OlderDevicesId;
        var answer = MessageBox.Show(
            (older
                ? "Every device paired before December 2026 (they share one key) loses access straight away and has to pair again."
                : $"\"{name}\" loses access straight away and has to pair again to be used.") + "\n\nRemove it?",
            "Apple Music Remote", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
        if (answer != DialogResult.Yes) return;
        _server.RemoveDevice(id);
        _icon.ShowBalloonTip(4000, "Apple Music Remote", "Removed: " + name, ToolTipIcon.Info);
    }

    private void CopyPairCode()
    {
        _server.OpenPairing();
        try
        {
            Clipboard.SetText(_config.PairCode);
            _icon.ShowBalloonTip(2000, "Apple Music Remote", "Pairing code copied: " + _config.PairCode, ToolTipIcon.Info);
        }
        catch (Exception ex) { Log.Warn("copy pairing code failed: " + ex.Message); }
    }

    private string PairDeepLink()
    {
        var authority = new Uri(_server.BaseUrl).Authority;
        return $"amr://pair?host={Uri.EscapeDataString(authority)}&code={Uri.EscapeDataString(_config.PairCode)}";
    }

    private void ShowAddress()
    {
        _server.OpenPairing();
        var address = _server.BaseUrl;
        var message = $"Address: {address}\n\nPairing code: {_config.PairCode} (works for 5 minutes, once)\n\nA link that pairs straight away has been copied to your clipboard.";
        try { Clipboard.SetText(_server.PairUrl); } catch { }
        MessageBox.Show(message, "Apple Music Remote", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private void ShowQr()
    {
        _server.OpenPairing();
        if (_qr is { Visible: true }) { _qr.Activate(); return; }
        _qr = new QrForm(_server.BaseUrl, PairDeepLink(), _config.PairCode);
        _qr.Show();
    }

    private void OpenLogs()
    {
        try
        {
            Directory.CreateDirectory(Config.Dir);
            Process.Start(new ProcessStartInfo("explorer.exe", Config.Dir) { UseShellExecute = true });
        }
        catch (Exception ex) { Log.Warn("open logs folder failed: " + ex.Message); }
    }

    private void ToggleAutoStart()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", writable: true);
            if (key is null) return;
            if (IsAutoStartEnabled())
            {
                key.DeleteValue("AppleMusicRemote", throwOnMissingValue: false);
            }
            else
            {
                var exe = Environment.ProcessPath;
                if (string.IsNullOrEmpty(exe)) throw new InvalidOperationException("Windows did not say where this program is.");
                // --quiet: if the watchdog started it first, exit without an "already running" box.
                key.SetValue("AppleMusicRemote", $"\"{exe}\" --quiet");
            }
            _config.Save();
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not update startup entry: " + ex.Message, "Apple Music Remote");
        }
    }

    private static bool IsAutoStartEnabled()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run");
            return key?.GetValue("AppleMusicRemote") is not null;
        }
        catch (Exception ex) when (ex is System.Security.SecurityException or IOException or UnauthorizedAccessException) { Log.Warn("autostart read failed: " + ex.Message); return false; }
    }

    private void ExitApp()
    {
        _timer.Stop();
        _icon.Visible = false;
        try { File.WriteAllText(Config.ExitedFlag, ""); }
        catch (Exception ex) { Log.Warn("could not leave the exit note, so the watchdog will start the host again: " + ex.Message); }
        // Program.Main stops the server once the tray loop ends.
        ExitThread();
    }

    private static Icon BuildIcon()
    {
        var bitmap = new Bitmap(32, 32);
        using (var g = Graphics.FromImage(bitmap))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using var gradient = new LinearGradientBrush(new Rectangle(0, 0, 32, 32), Color.FromArgb(250, 45, 85), Color.FromArgb(255, 120, 150), 45f);
            g.FillEllipse(gradient, 0, 0, 31, 31);
            using var white = new SolidBrush(Color.White);
            g.FillEllipse(white, 8, 19, 6, 5);
            g.FillEllipse(white, 19, 16, 6, 5);
            g.FillRectangle(white, 13, 8, 2, 13);
            g.FillRectangle(white, 24, 5, 2, 13);
            g.FillRectangle(white, 13, 8, 13, 2);
        }
        return Icon.FromHandle(bitmap.GetHicon());
    }
}

public sealed class QrForm : Form
{
    public QrForm(string url, string deepLink, string code)
    {
        Text = "Pair your phone";
        Width = 420;
        Height = 580;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(22, 22, 26);
        ForeColor = Color.White;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        AutoScaleMode = AutoScaleMode.Dpi;
        TopMost = true;
        try
        {
            var exe = Environment.ProcessPath;
            if (!string.IsNullOrEmpty(exe)) Icon = Icon.ExtractAssociatedIcon(exe);
        }
        catch (Exception ex) { Log.Warn("window icon load failed: " + ex.Message); }

        var title = new Label
        {
            Text = "Scan this with the Remote app",
            Font = new Font("Segoe UI Semibold", 14f),
            ForeColor = Color.White,
            AutoSize = false,
            TextAlign = ContentAlignment.MiddleCenter,
            Height = 40,
            Dock = DockStyle.Top,
        };

        var link = new TextBox
        {
            Text = url,
            ReadOnly = true,
            Dock = DockStyle.Top,
            TextAlign = HorizontalAlignment.Center,
            Font = new Font("Consolas", 9f),
            BackColor = Color.FromArgb(34, 34, 40),
            ForeColor = Color.White,
            BorderStyle = BorderStyle.None,
            Height = 40,
        };

        var picture = new PictureBox
        {
            Dock = DockStyle.Fill,
            SizeMode = PictureBoxSizeMode.Zoom,
            BackColor = Color.White,
            Margin = new Padding(24),
        };

        try
        {
            using var generator = new QRCodeGenerator();
            using var data = generator.CreateQrCode(deepLink, QRCodeGenerator.ECCLevel.M);
            var png = new PngByteQRCode(data).GetGraphic(10);
            using var stream = new MemoryStream(png);
            picture.Image = Image.FromStream(stream);
        }
        catch (Exception ex) { Log.Warn("QR code render failed: " + ex.Message); }

        var hint = new Label
        {
            Text = $"Open the Remote app on your phone and scan the code,\nor use the address above with pairing code {code}.",
            Dock = DockStyle.Bottom,
            Height = 52,
            TextAlign = ContentAlignment.MiddleCenter,
            ForeColor = Color.FromArgb(180, 180, 190),
        };

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            Height = 44,
            FlowDirection = FlowDirection.LeftToRight,
            WrapContents = false,
            Padding = new Padding(8, 4, 8, 4),
            BackColor = Color.FromArgb(22, 22, 26),
        };

        var copyLink = new Button
        {
            Text = "Copy link",
            AutoSize = true,
            FlatStyle = FlatStyle.Flat,
            BackColor = Color.FromArgb(44, 44, 52),
            ForeColor = Color.White,
            Margin = new Padding(4),
        };
        copyLink.FlatAppearance.BorderColor = Color.FromArgb(70, 70, 80);
        copyLink.Click += (_, _) =>
        {
            try { Clipboard.SetText(url); } catch { }
        };

        var copyCode = new Button
        {
            Text = "Copy code",
            AutoSize = true,
            FlatStyle = FlatStyle.Flat,
            BackColor = Color.FromArgb(44, 44, 52),
            ForeColor = Color.White,
            Margin = new Padding(4),
        };
        copyCode.FlatAppearance.BorderColor = Color.FromArgb(70, 70, 80);
        copyCode.Click += (_, _) =>
        {
            try { Clipboard.SetText(code); } catch { }
        };

        var openBrowser = new Button
        {
            Text = "Open in browser",
            AutoSize = true,
            FlatStyle = FlatStyle.Flat,
            BackColor = Color.FromArgb(44, 44, 52),
            ForeColor = Color.White,
            Margin = new Padding(4),
        };
        openBrowser.FlatAppearance.BorderColor = Color.FromArgb(70, 70, 80);
        openBrowser.Click += (_, _) =>
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
            catch (Exception ex) { Log.Warn("open browser failed: " + ex.Message); }
        };

        buttons.Controls.Add(copyLink);
        buttons.Controls.Add(copyCode);
        buttons.Controls.Add(openBrowser);

        var body = new Panel { Dock = DockStyle.Fill, Padding = new Padding(24) };
        body.Controls.Add(picture);
        Controls.Add(body);
        Controls.Add(hint);
        Controls.Add(buttons);
        Controls.Add(link);
        Controls.Add(title);
    }
}
