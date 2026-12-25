using System.Diagnostics;
using NAudio.CoreAudioApi;

namespace AppleMusicRemote;

// Reads how loud Apple Music is right now. Apple Music plays through its helper process
// AMPLibraryAgent, which has more than one audio session (most of them idle), so this takes
// the loudest of all its sessions on every active output. Used to tell when the music has
// really started again after a seek, a skip or a resume, instead of guessing a delay.
public static class AppleSound
{
    private static readonly object Gate = new();
    private static MMDeviceEnumerator? _enumerator;
    private static List<AudioMeterInformation> _meters = new();
    private static DateTime _metersAt = DateTime.MinValue;

    private static bool IsApple(string name) =>
        name.Equals("AMPLibraryAgent", StringComparison.OrdinalIgnoreCase)
        || name.Equals("AppleMusic", StringComparison.OrdinalIgnoreCase);

    private static void Refresh()
    {
        var meters = new List<AudioMeterInformation>();
        _enumerator ??= new MMDeviceEnumerator();
        foreach (var device in _enumerator.EnumerateAudioEndPoints(DataFlow.Render, DeviceState.Active))
        {
            try
            {
                var sessions = device.AudioSessionManager.Sessions;
                for (var i = 0; i < sessions.Count; i++)
                {
                    var session = sessions[i];
                    string name;
                    try { name = Process.GetProcessById((int)session.GetProcessID).ProcessName; }
                    catch { continue; }
                    if (IsApple(name)) meters.Add(session.AudioMeterInformation);
                }
            }
            catch { /* a device can vanish mid-scan */ }
        }
        _meters = meters;
        _metersAt = DateTime.UtcNow;
    }

    private static double Loudest()
    {
        double peak = 0;
        foreach (var meter in _meters)
        {
            try { peak = Math.Max(peak, meter.MasterPeakValue); }
            catch { _metersAt = DateTime.MinValue; }
        }
        return peak;
    }

    // Loudest Apple Music session, 0 to 1. NaN when Apple Music has no session at all,
    // so callers can tell "silent" from "cannot hear it".
    public static double Peak()
    {
        lock (Gate)
        {
            try
            {
                if (_meters.Count == 0 || DateTime.UtcNow - _metersAt > TimeSpan.FromSeconds(5)) Refresh();
                if (_meters.Count == 0) return double.NaN;
                var peak = Loudest();
                // Apple Music can open a new session for a jump or a new song. The ones known so
                // far then stay silent, so while it is quiet, look for new ones often.
                if (peak <= 0 && DateTime.UtcNow - _metersAt > TimeSpan.FromMilliseconds(150))
                {
                    Refresh();
                    if (_meters.Count == 0) return double.NaN;
                    peak = Loudest();
                }
                return peak;
            }
            catch
            {
                _meters = new();
                return double.NaN;
            }
        }
    }
}
