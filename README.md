# Apple Music Remote

A Spotify-Connect-style remote for the Microsoft Store **Apple Music** app on Windows, controlled from an Android app over your local network.

![The remote on an iPad, with lyrics beside the player](images/ipad.png)

<p>
  <img src="images/android-player.png" width="300" alt="The player on an Android phone">
  <img src="images/android-lyrics.png" width="300" alt="Lyrics on an Android phone">
</p>

## Install

[**Download apple-music-remote.zip**](https://github.com/goofery2735/apple-music-remote/releases/latest/download/apple-music-remote.zip), unzip it, then double-click **SETUP.bat**. It installs anything that's missing (it may ask for admin once), adds the shortcuts and starts the app. Running it again is safe, because it skips whatever is already done.

There's nothing to install first. SETUP installs .NET 10 (the Desktop and ASP.NET Core runtimes), adds a desktop shortcut, and adds a background task that restarts the host if it ever stops. When Windows Firewall asks, allow it on private networks. Then pair a device:

- **Android:** on the phone, [**download apple-music-remote.apk**](https://github.com/goofery2735/apple-music-remote/releases/latest/download/apple-music-remote.apk) and open it to install (allow installs from your browser if Android asks). Then open the app and tap **Find my PC** or scan the QR code from the tray icon.
- **iPad, iPhone or any browser:** open the address shown in the tray icon's menu, enter the pairing code, and on iOS use Share > **Add to Home Screen**.

## What it does

- Now playing: artwork, title, artist, position, play state
- Transport: play/pause, next, previous, seek, shuffle, repeat. Swipe the cover sideways to skip
- Volume: the Windows master level on the main screen, plus Apple Music's own mixer level in the output sheet
- Output: switch the Windows default playback device (speakers, headphones, HDMI, Bluetooth)
- Search the Apple Music catalog from the phone and play or queue a song
- Read Apple Music's **Up Next** queue
- Lyrics tab: word-by-word highlighting, the second singer of a duet on the right and background vocals in small type, when the song has them. Adlibs written in brackets are shown small too, and line-by-line lyrics that Apple has timed late are moved earlier when every other timing of the song on LRCLIB agrees. Shows a romanised line for Japanese, Chinese and Korean songs when Apple supplies one. The host reads the lyric files the Apple Music app itself saves on disk first, then (only if you paste your own Apple Music keys, see below) Apple's lyrics service, then free web services, so it never touches Apple Music's window
- A local fallback queue when Apple Music's UI cannot be driven

## How queueing works

There is no public API for controlling the Store app. The remote uses two separate mechanisms:

1. **Catalog lookup** uses Apple's public iTunes Search API (`itunes.apple.com/search`). No login, no Apple Developer account, no MusicKit token. It returns metadata, artwork, duration, and the `music.apple.com` link.
2. **Queueing and playback** happen inside Apple Music itself. The host drives the app with Windows UI Automation: it types the song into the app's search box, opens the row's `…` menu, and clicks **Play Next**, **Play Last**, or **Play**. The app is already signed in, so it performs the real queue insert against Apple with your session.

The host never sees your Apple ID or password. Queueing goes through the signed-in Apple Music app, not an Apple server API.

## What leaves your PC

- **Lyrics lookups.** For each song played, the title, artist, album and length are sent to these free lyrics sites: lrc.red, LyricsPlus (lyricsplus.binimum.org) and LRCLIB (lrclib.net). Results are cached on the PC, so a song is not looked up every time it plays. For line-by-line lyrics from Apple, LRCLIB is also asked for other timings of the song, by title and artist, to see if Apple's run late.
- **Covers and search.** Song names go to Apple's public iTunes Search API (itunes.apple.com) and, when that misses, Deezer's public search (api.deezer.com).
- **Apple's own lyrics (optional, off unless you turn it on).** The tray item **Paste Apple Music keys (for lyrics)** stores two values you copy from your own signed-in music.apple.com tab: the site's developer key and your `media-user-token`. The `media-user-token` is a sign-in token for your Apple Music account, so treat it like a password. The host keeps both encrypted with Windows' per-user protection (DPAPI) in `config.json` and sends them only to Apple's `amp-api.music.apple.com` to fetch word-timed lyrics. To remove them, delete `AppleMediaUserTokenProtected` and `AppleDeveloperTokenProtected` from `config.json` while the host is stopped.

Because Windows UI Automation needs a rendered window, queue and play actions can bring the Apple Music window forward and take a few seconds. Transport, volume, output switching, and now-playing do not touch the window.

If the automation fails, the track is kept in the app's local queue and the phone is told. Opening a `music.apple.com` link alone only navigates the app, it does not start playback, which is why links are not used as the queue mechanism.

## Requirements

- Windows 10 or 11 with the Microsoft Store Apple Music app
- .NET 10 Desktop Runtime and ASP.NET Core Runtime (SETUP installs both). The repo ships a ready-made host; you only need the .NET 10 SDK if you change the code and rebuild it (`dotnet build -c Release` in `host\AppleMusicRemote`)
- Android 8 or newer for the APK
- Both devices on the same Wi-Fi/LAN
- Windows Firewall allowing the host on private networks (the app prompts on first run; choose Allow)

## Run the host

```powershell
.\run-host.ps1
```

or

```powershell
dotnet run --project .\host\AppleMusicRemote
```

The app starts in the tray. Right-click the tray icon for the pairing address, pairing code, QR code, autostart, and logs. The host listens on port `8787` and broadcasts a discovery beacon on UDP `8788`.

**Android app only:** tap **Find my PC** to locate the host by its beacon, or scan the tray QR code. The QR encodes a deep link (`amr://pair?host=192.168.x.x:8787&code=...`) that fills in the address and pairing code for you. Browser users should skip discovery and open the address shown in the tray, then enter the pairing code.

## Build and install the Android app

`build-apk.ps1` needs PowerShell 7, so run it from `pwsh`, not Windows PowerShell.

```powershell
.\build-apk.ps1
adb install -r .\android\app\build\outputs\apk\debug\app-debug.apk
```

Or build and install in one step:

```powershell
.\build-apk.ps1 -Install
```

On first launch of the **Android app**, pair with the tray QR code or tap **Find my PC**. The APK bundles the phone UI, so it opens instantly and has no browser chrome. The same UI is served by the host at `http://<pc>:8787/` for browser use. The Japanese and Chinese romanisation dictionaries (`client/vendor`) are not bundled in the APK; the phone loads them from the PC when needed.

## iPad (and other wide screens)

Open `http://<pc>:8787/` in Safari, enter the pairing code once, then Share > **Add to Home Screen**. It launches fullscreen like an app. Home Screen apps keep their own storage on iOS, so pair again inside it the first time.

On screens at least 640px wide and wider than they are tall, the layout switches to two panes: artwork, song info and controls on the left, and the Up Next / Search / Output / Lyrics panel docked on the right with one tab always open. Other screens use the phone layout, where the same panels are tabs next to a Now Playing tab.

## Pairing and security

- Pairing uses the six-digit code shown in the tray. It works once, and only for 5 minutes after the tray menu, address box or QR window showed it. Five wrong codes from one address lock pairing for that address for a minute.
- Each paired device gets its own key, kept in `%LOCALAPPDATA%\AppleMusicRemote\config.json`. Every API and WebSocket request needs one. Tray > **Remove a paired device** takes one device's access away; **Unpair all devices** takes everyone's.
- The host only answers devices on a local network (home Wi-Fi ranges, Tailscale's 100.64.x.x range, and the PC itself). Requests from any other address are cut off.
- The discovery beacon carries the PC's name, address and port, plus a signature. Paired phones only follow a beacon signed with this PC's beacon key, so another device on the network cannot pretend to be your PC and collect the phone's key. A link that only names a new address never moves the saved key there either.
- Traffic is plain HTTP (browsers on iPad would refuse a home-made HTTPS certificate). On your home Wi-Fi that is fine; on shared Wi-Fi (school, cafe, hotel) anyone on that network could read the key in transit. Use Tailscale there, or remove the device and pair again when you are back home.
- Do not expose port 8787 to the internet. For remote access, put both devices on Tailscale and use the Tailscale IP.

## Settings

Edit `%LOCALAPPDATA%\AppleMusicRemote\config.json` while the host is stopped (tray > Exit), then start it again from the desktop shortcut. After Exit it stays closed until you do that, or until Windows starts it if **Start with Windows** is on:

- `QuickPlaylist`: the playlist the remote's shuffle button starts, by its name in your library. Empty means the button tells you to set one.
- `Outputs`: which playback devices the remote lists. Empty (`{}`) lists them all. To list only some, put part of each name and what it is (`headphones`, `speaker`, `display`, `bluetooth`, or empty to guess), for example `{ "USB Audio": "speaker", "AirPods": "headphones" }`.
- `TrayMondPath`: optional path to `Traymond2.exe` (a tray minimiser) used to hide Apple Music's window. Empty means use a running Traymond2 if there is one.
- `Port` (default `8787`) and `BeaconPort` (default `8788`). The watchdog reads `Port` too.

**Optional speed modes.** If the separate *Apple Music Labs* add-on is loaded into Apple Music, the remote notices its "nightcore" (1.25x) or "daycore" (0.85x) mode and keeps the lyrics in time. Without it nothing changes.

## Uninstall

Double-click **UNINSTALL.bat**. It closes the host and removes the background task, the startup entry and the desktop shortcut. After that you can delete the folder.

Your settings and paired devices stay in `%LOCALAPPDATA%\AppleMusicRemote`. Delete that folder too if you want them gone. .NET stays installed, because other programs may use it.

## Limitations

- Queue reads need Apple Music's window to be open; when it is closed, the UI tree is empty.
- Play/queue automation is tied to the current Apple Music UI. A future app update can break the selectors; they are isolated in `Uia.cs`.
- Output switching changes the Windows default device, so other apps on the default device follow it.
- Gapless playback and Apple's autoplay remain under Apple Music's control.
- The host is Windows-only.

## Layout

```
host/AppleMusicRemote/   .NET 10 tray app, media session, audio, UIA, server
client/                  shared phone UI
android/                 WebView shell APK
tools/mock-host.mjs      fake host for working on the UI
build-apk.ps1            Gradle build helper
```

## Working on the UI

No Windows host or phone needed. This serves `client/` with scripted tracks, a queue and a fake WebSocket; the pairing code is `123456`.

```powershell
node tools\mock-host.mjs
```

Then open `http://localhost:8799/?t=mock`. Add `&debug` to expose the spring and glass state as `window.__amr`. The hooks at the top of the script simulate dropped sockets, a revoked token and outside volume changes.

The motion comes from the spring presets in `client/app.js`. `pop` is the main one; surfaces, covers and sliders all read from those presets rather than CSS timing.

## Credits

- Lyrics: [lrc.red](https://lrc.red), [LyricsPlus](https://lyricsplus.binimum.org), [LRCLIB](https://lrclib.net).
- Romanisation: [kuromoji](https://github.com/takuyaa/kuromoji.js), [WanaKana](https://github.com/WaniKani/WanaKana), [pinyin-pro](https://github.com/zh-lx/pinyin-pro). Their licenses are in `client/vendor`.
- Host libraries: [NAudio](https://github.com/naudio/NAudio) and [QRCoder](https://github.com/codebude/QRCoder), both MIT.
- Fonts: Bricolage Grotesque and Hanken Grotesk (SIL Open Font License, in `client/fonts`).

This is an unofficial project. It is not made or supported by Apple.

## License

MIT, see `LICENSE`. The bundled libraries and fonts keep their own licenses.
