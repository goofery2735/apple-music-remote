using System.Runtime.InteropServices;
using NAudio.CoreAudioApi;

namespace AppleMusicRemote;

public sealed class AudioService : IDisposable
{
    // Created on a background (MTA) thread. Made on the tray's UI thread (STA), every call
    // from the poll loop was marshalled to that thread and waited its turn: ~35 ms per
    // volume read and over a second per device list.
    private readonly MMDeviceEnumerator _enumerator = Task.Run(() => new MMDeviceEnumerator()).GetAwaiter().GetResult();
    public string? LastError { get; private set; }

    /// <summary>Raised when Windows switches the default output or a device comes or goes.
    /// Lets the remotes update at once instead of waiting up to 10 s for the next device re-read.</summary>
    public event Action? DevicesChanged;
    private readonly DeviceWatcher _watcher;

    // The default output, kept between reads: fetching it costs ~35 ms each time and the
    // state build asked for it three times a second. Re-fetched after Windows
    // reports a device change (at most every 2 s) and every 30 s as a safety net.
    private readonly object _defaultGate = new();
    private MMDevice? _default;
    private long _defaultAt;
    private volatile bool _defaultDirty = true;

    // Counts of Windows' device callbacks, for the host's once-a-minute stats line.
    private int _evState, _evAdded, _evRemoved, _evDefault;

    public string TakeEventCounts()
    {
        var text = $"state {Interlocked.Exchange(ref _evState, 0)}, added {Interlocked.Exchange(ref _evAdded, 0)}, " +
                   $"removed {Interlocked.Exchange(ref _evRemoved, 0)}, default {Interlocked.Exchange(ref _evDefault, 0)}";
        return text;
    }

    // NAudio's FriendlyName costs ~45 ms of CPU per read (ID and
    // volume reads cost under 1 ms), and the remote re-read every name about once a
    // second: that was most of the host's quarter-core. Names are kept by device ID.
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, (string Name, long At)> _names = new();

    private string NameOf(MMDevice device)
    {
        var id = device.ID;
        var now = Environment.TickCount64;
        if (_names.TryGetValue(id, out var hit) && now - hit.At < 600_000) return hit.Name;
        var name = device.FriendlyName;
        _names[id] = (name, now);
        return name;
    }

    private MMDevice DefaultDevice()
    {
        lock (_defaultGate)
        {
            var now = Environment.TickCount64;
            if (_default is null || now - _defaultAt > 30_000 || (_defaultDirty && now - _defaultAt > 2_000))
            {
                _defaultDirty = false;
                var fresh = _enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
                // The old one is not disposed here: another thread may still be reading
                // it (volume, name), and a disposed device throws, which showed up as the
                // remote's output name and icon blanking for a moment. The GC frees it.
                _default = fresh;
                _defaultAt = now;
            }
            return _default;
        }
    }

    private void DropDefault()
    {
        lock (_defaultGate) { _defaultAt = 0; _defaultDirty = true; }
    }

    // The cached default device's COM wrapper sometimes goes bad between reads
    // ("Unable to cast ... IMMDevice", E_NOINTERFACE, about 20 times a day). A fresh
    // device read straight away works, so one failure costs a re-fetch, not a wrong
    // value. Only a second failure in a row reaches the caller.
    private T ReadDefault<T>(Func<MMDevice, T> read)
    {
        try { return read(DefaultDevice()); }
        catch
        {
            DropDefault();
            return read(DefaultDevice());
        }
    }

    private double _lastVolume;
    private bool _lastMute;

    // Config "Outputs": part of an output's name -> its kind. Empty lists every output.
    private readonly Dictionary<string, string> _only;

    public AudioService(Dictionary<string, string>? only = null)
    {
        _only = only ?? new();
        _watcher = new DeviceWatcher(kind =>
        {
            switch (kind)
            {
                case 's': Interlocked.Increment(ref _evState); break;
                case 'a': Interlocked.Increment(ref _evAdded); break;
                case 'r': Interlocked.Increment(ref _evRemoved); break;
                default: Interlocked.Increment(ref _evDefault); break;
            }
            _defaultDirty = true;
            // A device that comes back may have been renamed.
            if (kind is 'a' or 's') _names.Clear();
            DevicesChanged?.Invoke();
        });
        try { Task.Run(() => _enumerator.RegisterEndpointNotificationCallback(_watcher)).GetAwaiter().GetResult(); }
        catch (Exception ex) { Log.Warn("audio: could not watch device changes: " + ex.Message); }
    }

    // Windows calls these on its own thread; they only raise the event, never touch devices.
    private sealed class DeviceWatcher : NAudio.CoreAudioApi.Interfaces.IMMNotificationClient
    {
        private readonly Action<char> _changed;
        public DeviceWatcher(Action<char> changed) => _changed = changed;
        private void Fire(char kind) { try { _changed(kind); } catch (Exception ex) { Log.WarnEvery("audio.changed", "audio change handler failed: " + ex.Message); }  }
        public void OnDeviceStateChanged(string deviceId, DeviceState newState) => Fire('s');
        public void OnDeviceAdded(string pwstrDeviceId) => Fire('a');
        public void OnDeviceRemoved(string deviceId) => Fire('r');
        public void OnDefaultDeviceChanged(DataFlow flow, Role role, string defaultDeviceId)
        {
            if (flow == DataFlow.Render) Fire('d');
        }
        public void OnPropertyValueChanged(string pwstrDeviceId, PropertyKey key) { }
    }

    public List<DeviceDto> GetDevices()
    {
        var result = new List<DeviceDto>();
        try
        {
            var defaultId = GetDefaultId();
            foreach (var device in _enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
            {
                try
                {
                    var name = NameOf(device);
                    result.Add(new DeviceDto
                    {
                        Id = device.ID,
                        Name = name,
                        IsDefault = device.ID == defaultId,
                        Kind = GuessKind(name),
                    });
                }
                finally
                {
                    device.Dispose();
                }
            }
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("audio enumerate failed: " + ex.Message);
        }
        // With "Outputs" set, the remotes list only those (no virtual cables and the like).
        // If none of them is plugged in, show the full list rather than an empty one.
        var mine = new List<DeviceDto>();
        foreach (var d in result)
        {
            if (ChosenKind(d.Name) is not { } kind) continue;
            if (kind.Length > 0) d.Kind = kind;
            mine.Add(d);
        }
        if (mine.Count > 0) result = mine;
        return result.OrderByDescending(d => d.IsDefault).ThenBy(d => d.Name).ToList();
    }

    private string? ChosenKind(string name)
    {
        foreach (var (part, kind) in _only)
            if (part.Length > 0 && name.Contains(part, StringComparison.OrdinalIgnoreCase)) return kind ?? "";
        return null;
    }

    private string? _lastDefaultName, _lastDefaultId;

    public string? GetDefaultId()
    {
        try
        {
            return _lastDefaultId = ReadDefault(d => d.ID);
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            DropDefault();
            Log.WarnEvery("audio.defaultid", "audio: default output read failed (kept the last one): " + ex.Message);
            return _lastDefaultId;
        }
    }

    public string? GetDefaultName()
    {
        try
        {
            var name = ReadDefault(NameOf);
            if (!string.IsNullOrWhiteSpace(name)) _lastDefaultName = name;
            return name;
        }
        catch (Exception ex)
        {
            DropDefault();
            Log.WarnEvery("audio.defaultname", "audio: default output name read failed (kept the last one): " + ex.Message);
            return _lastDefaultName;
        }
    }

    public bool SetDefault(string deviceId)
    {
        try
        {
            var type = Type.GetTypeFromCLSID(new Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9"));
            if (type is null) throw new InvalidOperationException("policy config class not registered");
            var raw = Activator.CreateInstance(type) ?? throw new InvalidOperationException("policy config activation failed");
            var config = (IPolicyConfig)raw;
            var failures = new List<int>();
            foreach (var role in new[] { 0, 1, 2 })
            {
                var hr = config.SetDefaultEndpoint(deviceId, role);
                if (hr != 0) failures.Add(hr);
            }
            Marshal.ReleaseComObject(raw);
            if (failures.Count > 0)
            {
                LastError = "SetDefaultEndpoint hr=" + string.Join(",", failures.Select(f => "0x" + f.ToString("X8")));
                Log.Warn(LastError);
                return false;
            }
            DropDefault();
            Log.Info("default output -> " + deviceId);
            return true;
        }
        catch (Exception ex)
        {
            LastError = ex.Message;
            Log.Warn("set default failed: " + ex.Message);
            return false;
        }
    }

    public double GetSystemVolume()
    {
        try
        {
            return _lastVolume = ReadDefault(d => (double)d.AudioEndpointVolume.MasterVolumeLevelScalar);
        }
        // A failed read used to report 0, which flashed the remote's volume to zero.
        catch { DropDefault(); return _lastVolume; }
    }

    public void SetSystemVolume(double value)
    {
        try
        {
            using var device = _enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            device.AudioEndpointVolume.MasterVolumeLevelScalar = (float)Math.Clamp(value, 0, 1);
        }
        catch (Exception ex) { LastError = ex.Message; }
    }

    public bool GetSystemMute()
    {
        try
        {
            return _lastMute = ReadDefault(d => d.AudioEndpointVolume.Mute);
        }
        catch { DropDefault(); return _lastMute; }
    }

    public void SetSystemMute(bool mute)
    {
        try
        {
            using var device = _enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            device.AudioEndpointVolume.Mute = mute;
        }
        catch (Exception ex) { LastError = ex.Message; }
    }

    public double? GetAppVolume(int processId)
    {
        if (processId <= 0) return null;
        try
        {
            using var device = _enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            var sessions = device.AudioSessionManager.Sessions;
            for (var i = 0; i < sessions.Count; i++)
            {
                var session = sessions[i];
                try
                {
                    if ((SafePid(session) == processId || IsAppleSession(session)) && session.SimpleAudioVolume is not null)
                        return session.SimpleAudioVolume.Volume;
                }
                catch (Exception ex) { Log.WarnEvery("audio.session.read", "audio session volume read failed: " + ex.Message); }
                finally { session.Dispose(); }
            }
        }
        catch (Exception ex) { LastError = ex.Message; }
        return null;
    }

    public bool SetAppVolume(int processId, double value)
    {
        if (processId <= 0) return false;
        // Apple Music can own several sessions, and only one of them is the one playing.
        var applied = false;
        try
        {
            using var device = _enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            var sessions = device.AudioSessionManager.Sessions;
            for (var i = 0; i < sessions.Count; i++)
            {
                var session = sessions[i];
                try
                {
                    if ((SafePid(session) == processId || IsAppleSession(session)) && session.SimpleAudioVolume is not null)
                    {
                        session.SimpleAudioVolume.Volume = (float)Math.Clamp(value, 0, 1);
                        applied = true;
                    }
                }
                catch (Exception ex) { Log.WarnEvery("audio.session.write", "audio session volume set failed: " + ex.Message); }
                finally { session.Dispose(); }
            }
        }
        catch (Exception ex) { LastError = ex.Message; }
        return applied;
    }

    public string DumpSessions()
    {
        var sb = new System.Text.StringBuilder();
        try
        {
            using var device = _enumerator.GetDefaultAudioEndpoint(DataFlow.Render, Role.Multimedia);
            var sessions = device.AudioSessionManager.Sessions;
            for (var i = 0; i < sessions.Count; i++)
            {
                var session = sessions[i];
                try
                {
                    sb.AppendLine($"  pid={session.GetProcessID} name='{session.DisplayName}' state={session.State} volume={session.SimpleAudioVolume?.Volume:0.00} apple={IsAppleSession(session)}");
                }
                catch (Exception ex) { sb.AppendLine("  session error: " + ex.Message); }
                finally { session.Dispose(); }
            }
        }
        catch (Exception ex) { sb.AppendLine("  enumerate error: " + ex.Message); }
        return sb.ToString();
    }

    private static int SafePid(AudioSessionControl session)
    {
        try { return (int)session.GetProcessID; } catch { return -1; }
    }

    private static bool IsAppleSession(AudioSessionControl session)
    {
        try
        {
            var name = session.DisplayName ?? "";
            return name.Contains("Apple Music", StringComparison.OrdinalIgnoreCase) ||
                   name.Contains("AppleMusic", StringComparison.OrdinalIgnoreCase);
        }
        catch { return false; }
    }

    private static string GuessKind(string name)
    {
        var n = name.ToLowerInvariant();
        if (n.Contains("headphone") || n.Contains("headset") || n.Contains("earbud") || n.Contains("airpod")) return "headphones";
        if (n.Contains("hdmi") || n.Contains("display") || n.Contains("tv")) return "display";
        if (n.Contains("bluetooth") || n.Contains("wireless") || n.Contains("bt")) return "bluetooth";
        return "speaker";
    }

    public void Dispose()
    {
        try { _enumerator.UnregisterEndpointNotificationCallback(_watcher); } catch { }
        _enumerator.Dispose();
    }

    [ComImport]
    [Guid("F8679F50-850A-41CF-9C72-430F290290C8")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPolicyConfig
    {
        [PreserveSig] int GetMixFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, out IntPtr ppFormat);
        [PreserveSig] int GetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, [MarshalAs(UnmanagedType.Bool)] bool bDefault, out IntPtr ppFormat);
        [PreserveSig] int ResetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName);
        [PreserveSig] int SetDeviceFormat([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr pEndpointFormat, IntPtr mixFormat);
        [PreserveSig] int GetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, [MarshalAs(UnmanagedType.Bool)] bool bDefault, out long pmftDefaultPeriod, out long pmftMinimumPeriod);
        [PreserveSig] int SetProcessingPeriod([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, ref long pmftPeriod);
        [PreserveSig] int GetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, out IntPtr pMode);
        [PreserveSig] int SetShareMode([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr mode);
        [PreserveSig] int GetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr key, out IntPtr pv);
        [PreserveSig] int SetPropertyValue([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, IntPtr key, IntPtr pv);
        [PreserveSig] int SetDefaultEndpoint([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, int role);
        [PreserveSig] int SetEndpointVisibility([MarshalAs(UnmanagedType.LPWStr)] string pszDeviceName, [MarshalAs(UnmanagedType.Bool)] bool bVisible);
    }
}
