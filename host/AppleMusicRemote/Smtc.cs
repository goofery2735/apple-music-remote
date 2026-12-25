using Windows.Media.Control;
using Windows.Storage.Streams;

namespace AppleMusicRemote;

public sealed class SmtcService
{
    private GlobalSystemMediaTransportControlsSessionManager? _manager;
    private GlobalSystemMediaTransportControlsSession? _session;
    private string _lastTrackKey = "";
    private readonly SemaphoreSlim _refreshGate = new(1, 1);
    // Title/artist/cover are only re-read when Windows says they changed, with a 5 s
    // safety check (logs from 2026-12-07 to 12-10 show the event never missed a song).
    // Reading them 4x a second was the costliest part of a refresh.
    private const long PropsSafetyMs = 5000;
    private volatile bool _propsDirty = true;
    private long _propsAt;

    public bool Connected { get; private set; }
    public bool Playing { get; private set; }
    public string Status { get; private set; } = "Closed";
    public TrackDto? Track { get; private set; }
    public TimeSpan Position { get; private set; }
    public TimeSpan Duration { get; private set; }
    public DateTimeOffset PositionStamp { get; private set; } = DateTimeOffset.Now;
    public double Rate { get; private set; } = 1;
    private readonly LabsPlaybackRate _labsRate = new();
    private readonly PlaybackRateClock _rateClock = new(DateTimeOffset.Now);
    private double ReportLead => ReportLag * Rate;
    public bool Shuffle { get; private set; }
    public string Repeat { get; private set; } = RepeatMode.Off;
    public byte[]? Artwork { get; private set; }
    public long TrackVersion { get; private set; }

    public double PositionSeconds
    {
        get
        {
            double value;
            lock (_clockGate)
            {
                if (Playing && _gateArmed) value = _gateFrom;
                else if (_awaitingTrackTimeline) value = Playing ? Math.Max(0, ClockSeconds(DateTimeOffset.Now) - ClockSeconds(_trackTransitionAt)) : 0;
                else if (Playing && _offsetKnown) value = ClockSeconds(DateTimeOffset.Now) + (_offsetLow + _offsetHigh) / 2 + ReportLead;
                else if (!Playing && _heldPosition >= 0) value = _heldPosition;
                else
                {
                    value = Position.TotalSeconds;
                    if (Playing) value += ClockSeconds(DateTimeOffset.Now) - ClockSeconds(PositionStamp) + ReportLead;
                }
            }
            var max = Duration.TotalSeconds;
            if (max > 0) value = Math.Min(value, max);
            return Math.Max(0, value);
        }
    }

    // Apple Music reports its position in whole seconds, about once a second, so a report
    // of "104" means "somewhere from 104.0 up to 105.0". Read as exact, the position ran
    // up to a second behind the music, which is plain to see once lyrics follow it.
    // The reports arrive a little further apart than a second, so each one says something
    // new: the real position minus the clock is one fixed number while a song plays, and
    // every report narrows the range that number can be in.
    //
    // On top of that, each once-a-second report is one tick old: the music is a further
    // second on from what the whole-second reading alone implies. Measured:
    // at a pause Apple Music reported 206 s when the reading above gave 205.44 s, a song
    // 339.06 s long ended when it gave 338.53 s, and lyrics driven by it ran about a
    // second late. A report made at a pause is fresh, so the lag only applies in play.
    // Calibrated the same evening: four pauses, each taken once the whole-second reading was
    // locked to 0.011 s, put the lag between 0.82 and 1.10 s.
    private const double ReportLag = 0.96;
    private readonly object _clockGate = new();
    private double _offsetLow;
    private double _offsetHigh;
    private bool _offsetKnown;
    private double _heldPosition = -1;
    private long _reportPosition = -1;
    private long _reportStamp = -1;
    private (double Seconds, DateTimeOffset Stamp) _lastReport = (-1, DateTimeOffset.MinValue);

    // Apple Music's own latest position report, untouched by the clock estimate.
    // Used to check that a seek really moved the music.
    public (double Seconds, DateTimeOffset Stamp) LastReport
    {
        get { lock (_clockGate) return _lastReport; }
    }
    private bool _clockWasPlaying;
    private bool _clockSettledLogged;
    private double _clockAnchor = double.NaN;
    private DateTimeOffset _resumeReportsAfter = DateTimeOffset.MinValue;
    private bool _startAnchorClaimed;
    private bool _awaitingTrackTimeline;
    private DateTimeOffset _trackTransitionAt;

    private bool _provisionalStart;
    private DateTimeOffset _zeroStamp = DateTimeOffset.MinValue;

    // Goes up whenever the position is worked out afresh rather than refined, so remotes
    // know to follow a correction straight away instead of smoothing it over seconds.
    public long ClockRev { get; private set; }
    public string? SeekId { get; private set; }
    private bool _seekGuard;
    private bool _seekZeroPending;
    private DateTimeOffset _seekAppliedAt;
    private DateTimeOffset _seekReportsAfter;
    private DateTimeOffset _seekExpiresAt;

    public (double Position, long Revision, string? SeekId, double Rate, bool Buffering) ClockSnapshot()
    {
        lock (_clockGate) return (PositionSeconds, ClockRev, SeekId, Rate, Playing && _gateArmed);
    }

    // ---------------------------------------------------------------- sound gate
    //
    // After a seek, a skip or a resume Apple Music says "playing" at once but can take well
    // over a second to buffer (host.log: a seek landed 1.56 s after the command,
    // a skip 1.18 s after its first 0). Guessing a fixed delay ran lyrics ahead, then they
    // jumped back. Instead the position is held still and the clock starts the moment
    // Apple Music's own sound comes back. When the music never went quiet (an instant seek,
    // one song running into the next) the gate steps aside and the usual estimate stands.
    private const double GateSilence = 0.0001;
    private const double GateSound = 0.0005;
    private const double GateNoGap = 0.4;
    private const double GateDeadline = 3.5;
    // A jump or a resume is back within a second. Not heard by then, the sound was missed: go
    // on with the estimate rather than leave the lyrics standing still.
    private const double GateDeadlineShort = 1.2;
    private bool _gateArmed;
    private double _gateFrom;
    private string _gateKind = "";
    private DateTimeOffset _gateArmedAt;
    private bool _gateSilent;
    private int _gateId;
    private DateTimeOffset _gateTrackReleaseAt = DateTimeOffset.MinValue;

    // Call with _clockGate held.
    private void ArmGate(string kind, double from, DateTimeOffset at)
    {
        _gateArmed = true;
        _gateFrom = Math.Max(0, from);
        _gateKind = kind;
        _gateArmedAt = at;
        _gateSilent = false;
        var id = ++_gateId;
        ClockRev++;
        _ = Task.Run(() => GateLoop(id));
    }

    private async Task GateLoop(int id)
    {
        while (true)
        {
            var peak = AppleSound.Peak();
            string? outcome = null;
            lock (_clockGate)
            {
                if (id != _gateId || !_gateArmed) return;
                var now = DateTimeOffset.Now;
                var elapsed = (now - _gateArmedAt).TotalSeconds;
                if (!Playing) { _gateArmed = false; return; }
                if (double.IsNaN(peak))
                {
                    if (elapsed > GateNoGap) outcome = DropGate($"cannot hear Apple Music after {elapsed:F2}s");
                }
                else if (peak < GateSilence) _gateSilent = true;
                else if (peak > GateSound && _gateSilent) outcome = ReleaseGate(now, elapsed);
                else if (!_gateSilent && elapsed > GateNoGap) outcome = DropGate($"no gap in the sound after {elapsed:F2}s, kept the estimate");
                if (outcome is null && elapsed > (_gateKind == "track" ? GateDeadline : GateDeadlineShort)) outcome = DropGate($"still quiet after {elapsed:F2}s, kept the estimate");
            }
            if (outcome is not null)
            {
                Log.Info(outcome);
                try { Changed?.Invoke(); } catch (Exception ex) { Log.WarnEvery("smtc.changed", "media change handler failed: " + ex.Message); }
                return;
            }
            await Task.Delay(15);
        }
    }

    private string DropGate(string why)
    {
        _gateArmed = false;
        ClockRev++;
        return $"clock: sound gate ({_gateKind}): {why}";
    }

    private string ReleaseGate(DateTimeOffset onset, double elapsed)
    {
        _gateArmed = false;
        var offset = _gateFrom - ClockSeconds(onset) - ReportLead;
        _offsetLow = offset - 0.15;
        _offsetHigh = offset + 0.15;
        _offsetKnown = true;
        _provisionalStart = false;
        _awaitingTrackTimeline = false;
        _learnKind = null;
        _heldPosition = -1;
        _clockWasPlaying = true;
        _clockSettledLogged = false;
        _resumeReportsAfter = onset.AddSeconds(ReportLag + 0.3);
        if (_gateKind == "track") _gateTrackReleaseAt = onset;
        ClockRev++;
        return $"clock: sound gate ({_gateKind}) released after {elapsed:F2}s at {_gateFrom:F1}s";
    }

    private void SetPlaybackRate(double rate, DateTimeOffset at)
    {
        lock (_clockGate)
        {
            var oldLead = ReportLead;
            if (!_rateClock.SetRate(rate, at)) return;
            Rate = _rateClock.Rate;
            // Preserve the displayed point when the report-lag compensation changes.
            var shift = oldLead - ReportLead;
            _offsetLow += shift;
            _offsetHigh += shift;
            if (!double.IsNaN(_clockAnchor)) _clockAnchor += shift;
            _resumeReportsAfter = at.AddSeconds(ReportLag + 0.3);
            _clockSettledLogged = false;
            ClockRev++;
        }
    }

    // The scrubber knows the requested fraction more precisely than Windows'
    // next whole-second report. Anchor at the actual slider operation, not when
    // the phone sent it or after hiding the window again.
    public void AnchorSeek(double seconds, DateTimeOffset appliedAt, string? seekId = null)
    {
        lock (_clockGate)
        {
            seconds = Math.Max(0, seconds);
            var offset = seconds - ClockSeconds(appliedAt) - ReportLead;
            if (Playing)
            {
                // Apple Music rebuffers after the slider moves, so the music lands a little
                // later than the slider. Use the delay learned from earlier seeks, with a range
                // the following ticks can tighten without a visible jump.
                var landed = offset - _seekLatency;
                _offsetLow = landed - 0.25;
                _offsetHigh = landed + 0.25;
                StartLearning("seek", offset, appliedAt);
            }
            else
            {
                _offsetLow = offset - 0.06;
                _offsetHigh = offset + 0.06;
                _learnKind = null;
            }
            _offsetKnown = Playing;
            _heldPosition = Playing ? -1 : seconds;
            _clockWasPlaying = Playing;
            _clockAnchor = double.NaN;
            _clockSettledLogged = false;
            _provisionalStart = false;
            _awaitingTrackTimeline = false;
            _zeroStamp = DateTimeOffset.MinValue;
            _resumeReportsAfter = DateTimeOffset.MinValue;
            _seekGuard = true;
            _seekZeroPending = seconds < 1;
            _seekAppliedAt = appliedAt;
            _seekReportsAfter = appliedAt.AddSeconds(ReportLag + 0.3);
            _seekExpiresAt = appliedAt.AddSeconds(3);
            SeekId = seekId;
            ClockRev++;
            if (Playing) ArmGate("seek", seconds, appliedAt);
        }
    }

    private bool HoldSeekAnchor(double seconds, DateTimeOffset stamp, bool playing, bool fresh, bool whole, DateTimeOffset now)
    {
        if (playing != _clockWasPlaying)
        {
            var held = _clockWasPlaying && _offsetKnown
                ? ClockSeconds(now) + (_offsetLow + _offsetHigh) / 2 + ReportLead : Math.Max(0, _heldPosition);
            if (playing)
            {
                var offset = held - ClockSeconds(now) - ReportLead;
                _offsetLow = offset - 0.06;
                _offsetHigh = offset + 0.06;
                _heldPosition = -1;
                _seekReportsAfter = now.AddSeconds(ReportLag + 0.3);
            }
            else _heldPosition = held;
            _offsetKnown = playing;
            _clockWasPlaying = playing;
            ClockRev++;
        }
        var low = seconds - ClockSeconds(stamp) - 0.02;
        var high = seconds - ClockSeconds(stamp) + (whole ? 1 : 0) + 0.02;
        var compatible = playing ? Math.Max(_offsetLow, low) <= Math.Min(_offsetHigh, high)
            : _heldPosition >= seconds - 0.02 && _heldPosition <= seconds + (whole ? 1 : 0) + 0.02;
        if (fresh && stamp > _seekAppliedAt && (!playing || stamp >= _seekReportsAfter) && compatible)
        {
            _seekGuard = false;
            return false;
        }
        if (now < _seekExpiresAt) return true;
        _seekGuard = false;
        // Paused: keep the held point. Throwing it away would make the
        // next play read a report from before the pause, so the paused time would count as
        // played and lyrics would run seconds ahead. Fresh reports still correct it below.
        if (!playing) { ClockRev++; return false; }
        // A failed/externally changed seek must eventually follow the actual player.
        _offsetKnown = false;
        _heldPosition = -1;
        ClockRev++;
        return false;
    }

    private double ClockSeconds(DateTimeOffset at) => _rateClock.At(at);

    // How long Apple Music takes to really move after a seek or a play, learned from the
    // clock locks that follow them (it differs by PC and connection). Starts from a guess.
    private double _seekLatency = 0.2;
    private double _resumeLatency = 0.1;
    private string? _learnKind;
    private double _learnRaw;
    private DateTimeOffset _learnAt;

    private void StartLearning(string kind, double rawOffset, DateTimeOffset at)
    {
        _learnKind = kind;
        _learnRaw = rawOffset;
        _learnAt = at;
    }

    private void FinishLearning(double exact, DateTimeOffset now)
    {
        if (_learnKind is null) return;
        var kind = _learnKind;
        _learnKind = null;
        if ((now - _learnAt).TotalSeconds > 60) return;
        var delay = _learnRaw - exact;
        // Outside this the lock is about something else (another seek, a skip inside the song).
        if (delay < -0.3 || delay > 1.2) { Log.Info($"clock: {kind} delay {delay:F2}s ignored"); return; }
        if (kind == "seek") _seekLatency = Math.Clamp(_seekLatency * 0.6 + delay * 0.4, 0, 0.8);
        else _resumeLatency = Math.Clamp(_resumeLatency * 0.6 + delay * 0.4, 0, 0.8);
        Log.Info($"clock: {kind} landed {delay:F2}s after the command; now expecting seek {_seekLatency:F2}s, play {_resumeLatency:F2}s");
    }

    // A song starting reports 0, and then usually 0 again about 1.2 to 2 s later.
    // Measured from the host log: the music starts within half a second
    // of the FIRST 0 (it is a fresh report, not one tick old like the rest), and the
    // repeat is one tick old, the music then being 0.24 to 0.35 s past it plus ReportLag.
    // Reading the first 0 as one tick old put songs about 1.25 s ahead until the repeat
    // arrived. A further repeat means the song was still loading, so each one restarts it.
    private void StartAnchor(double d, DateTimeOffset stamp, bool trackChanged)
    {
        var sinceZero = (stamp - _zeroStamp).TotalSeconds;
        var repeat = sinceZero > 0.4 && sinceZero < 3.5;
        if (sinceZero > 0 || _zeroStamp == DateTimeOffset.MinValue) _zeroStamp = stamp;
        if (repeat)
        {
            _offsetLow = d + 0.16 * Rate;
            _offsetHigh = d + 0.40 * Rate;
            _provisionalStart = false;
        }
        else
        {
            // The music starts 0 to 0.4 s after this report (0.02, 0.05 and 0.52 s in the
            // three measured starts), and no tick lag applies yet.
            _offsetLow = d - ReportLead - 0.4 * Rate;
            _offsetHigh = d - ReportLead;
            _provisionalStart = true;
        }
        if (!repeat || !_offsetKnown || Math.Abs(d - _clockAnchor) > 0.01)
        {
            _clockSettledLogged = false;
            ClockRev++;
        }
        _offsetKnown = true;
        _clockAnchor = repeat ? d : d - 1.25 * Rate;
        _startAnchorClaimed = trackChanged;
    }

    // TEMPORARY song-start trace (2026-12-18): every report and the published position for
    // the first 12 s of a song, to find why lyrics run ahead, then behind, then settle.
    private DateTimeOffset _traceUntil;
    private long _traceLastReport = -1;
    private DateTimeOffset _traceStarted;
    private void TraceSongStart(bool trackChanged)
    {
        var now = DateTimeOffset.Now;
        if (trackChanged) { _traceUntil = now.AddSeconds(12); _traceStarted = now; _traceLastReport = -1; }
        if (now > _traceUntil) return;
        var key = Position.Ticks ^ PositionStamp.Ticks;
        if (key == _traceLastReport && !trackChanged) return;
        _traceLastReport = key;
        Log.Info($"songstart +{(now - _traceStarted).TotalSeconds:F2}s report {Position.TotalSeconds:F2} stamp {(now - PositionStamp).TotalSeconds:F2}s old playing={Playing} -> publish {PositionSeconds:F2} rev {ClockRev}{(trackChanged ? " NEW TRACK" : "")}");
    }

    private void UpdateClock(TimeSpan position, DateTimeOffset stamp, bool playing, bool trackChanged)
    {
        const double Slack = 0.02;
        lock (_clockGate)
        {
            var now = DateTimeOffset.Now;
            var hadReport = _reportPosition >= 0;
            var fresh = position.Ticks != _reportPosition || stamp.Ticks != _reportStamp;
            if (trackChanged) { _seekGuard = false; _seekZeroPending = false; SeekId = null; _learnKind = null; }
            // A new title for a song whose 0 was already seen must not throw that start away.
            var precedingStart = _offsetKnown && !_startAnchorClaimed && !double.IsNaN(_clockAnchor) && position.TotalSeconds < 5;
            if (trackChanged && !precedingStart)
            {
                _offsetKnown = false;
                _heldPosition = -1;
                _clockSettledLogged = false;
                _clockAnchor = double.NaN;
                _provisionalStart = false;
                // A 0 from the song before is not this song's first 0.
                _zeroStamp = DateTimeOffset.MinValue;
                // The title can arrive before the new timeline. Do not publish the
                // previous song's minute mark as the new song's starting position.
                if (hadReport && !fresh && position.TotalSeconds > 5)
                {
                    _awaitingTrackTimeline = true;
                    _trackTransitionAt = now;
                }
            }
            if (trackChanged && precedingStart) _startAnchorClaimed = true;
            if (trackChanged && playing && !precedingStart) ArmGate("track", 0, now);
            else if (trackChanged) { _gateArmed = false; _gateId++; }

            if (_awaitingTrackTimeline)
            {
                if (!fresh) { _clockWasPlaying = playing; return; }
                _awaitingTrackTimeline = false;
                _offsetKnown = false;
            }
            _reportPosition = position.Ticks;
            _reportStamp = stamp.Ticks;
            _lastReport = (position.TotalSeconds, stamp);
            var whole = position.Ticks % TimeSpan.TicksPerSecond == 0;
            var seconds = position.TotalSeconds;
            if (_seekGuard && HoldSeekAnchor(seconds, stamp, playing, fresh, whole, now)) return;
            if (seconds > 0) _seekZeroPending = false;

            if (!playing)
            {
                if (_clockWasPlaying)
                {
                    // Just paused: keep the best guess of where the music stopped.
                    var guess = _offsetKnown ? ClockSeconds(now) + (_offsetLow + _offsetHigh) / 2 + ReportLead : double.NaN;
                    _heldPosition = !fresh && !double.IsNaN(guess) ? guess : !whole ? seconds
                        : double.IsNaN(guess) ? seconds + 0.5
                        : Math.Clamp(guess, seconds, seconds + 1);
                }
                else if (fresh)
                {
                    // Moved while paused (a seek): nothing better than the middle of the second.
                    // A delayed pause acknowledgement can update only the stamp.
                    // Retain the fraction when the held point fits the fresh second.
                    if (!whole || _heldPosition < seconds || _heldPosition > seconds + 1)
                        _heldPosition = whole ? seconds + 0.5 : seconds;
                }
                _offsetKnown = false;
                _clockWasPlaying = false;
                return;
            }

            var d = seconds - ClockSeconds(stamp);
            var low = d - Slack;
            var high = (whole ? d + 1 : d) + Slack;
            // Play pressed with no held point and only a report from before the pause: that
            // report is where the music is, not where it was some seconds ago.
            if (!_clockWasPlaying && _heldPosition < 0 && !fresh && hadReport) _heldPosition = whole ? seconds + 0.5 : seconds;
            // The first report after play is fresh: the music is in that second. A held
            // point just outside it (the report at the pause can be a tick old, and at a
            // song start Apple Music keeps reporting 0 for a while) must not be thrown away:
            // the report then reads as a tick old and puts lyrics ~2 s ahead for several
            // seconds (measured at 0.95x). Pull the held point into that second.
            if (!_clockWasPlaying && _heldPosition >= 0 && fresh && whole
                && Math.Abs(_heldPosition - (seconds + 0.5)) < 3)
                _heldPosition = Math.Clamp(_heldPosition, seconds, seconds + 1);
            var resuming = !_clockWasPlaying && _heldPosition >= 0 && _heldPosition >= seconds - Slack && _heldPosition <= seconds + 1 + Slack;

            // The song's start was already pinned to its first sound; the repeat 0 that
            // follows is older news and must not move it.
            if (position.Ticks == 0 && !_gateArmed && (now - _gateTrackReleaseAt).TotalSeconds < 3.5)
            {
                _heldPosition = -1;
                _clockWasPlaying = true;
                return;
            }
            if (!resuming && !_seekZeroPending && position.Ticks == 0 && (fresh || !_offsetKnown))
            {
                StartAnchor(d, stamp, trackChanged);
            }
            else if (resuming)
            {
                // Resumed from a pause: carry on from where the music was held.
                // The timeline stamp can still be from before the pause. Anchor the
                // held position to this resume, so time spent paused is never added.
                var carried = _heldPosition - ReportLead - ClockSeconds(now);
                // The music restarts a moment after Windows says "playing". Start from the
                // learned delay with a range wide enough for the next ticks to tighten it
                // smoothly instead of declaring a jump.
                var resumeAt = carried - _resumeLatency;
                _offsetLow = resumeAt - 0.25;
                _offsetHigh = resumeAt + 0.25;
                StartLearning("resume", carried, now);
                _offsetKnown = true;
                _provisionalStart = false;
                _resumeReportsAfter = now.AddSeconds(ReportLag + 0.3);
                ClockRev++;
                ArmGate("resume", position.Ticks == 0 ? 0 : _heldPosition, now);
            }
            else if (!_offsetKnown)
            {
                _offsetLow = low;
                _offsetHigh = high;
                _offsetKnown = true;
                _provisionalStart = false;
                ClockRev++;
            }
            else if (fresh && _provisionalStart && (Math.Max(_offsetLow, low) > Math.Min(_offsetHigh, high)))
            {
                // The song was already further in than its single 0 suggested. Trust this
                // report instead of meeting the guess half way.
                _offsetLow = low;
                _offsetHigh = high;
                _provisionalStart = false;
                ClockRev++;
            }
            else if (fresh)
            {
                _provisionalStart = false;
                // Immediately after resume the timeline can still describe the paused
                // position. Let those reports settle, but accept a real seek at once.
                var reportDrift = d + 0.5 - (_offsetLow + _offsetHigh) / 2;
                if (stamp < _resumeReportsAfter && Math.Abs(reportDrift) < 2.5)
                {
                    _heldPosition = -1;
                    _clockWasPlaying = true;
                    return;
                }
                var newLow = Math.Max(_offsetLow, low);
                var newHigh = Math.Min(_offsetHigh, high);
                if (newLow <= newHigh)
                {
                    // A tightened range can move the best guess backwards; tell remotes so
                    // their smoothing (which only ever moves forward) does not hide it.
                    if (Math.Abs((newLow + newHigh) - (_offsetLow + _offsetHigh)) / 2 > 0.05) ClockRev++;
                    _offsetLow = newLow;
                    _offsetHigh = newHigh;
                }
                else if (newLow - newHigh < 0.12)
                {
                    // Reports wobble by a few hundredths of a second; meet in the middle.
                    var mid = (newLow + newHigh) / 2;
                    _offsetLow = mid - 0.01;
                    _offsetHigh = mid + 0.01;
                }
                else
                {
                    // The position jumped (a seek, or the song restarted): start over.
                    Log.Info($"clock: jump of {d - (_offsetLow + _offsetHigh) / 2:F2}s at {seconds:F0}s, anchor {(double.IsNaN(_clockAnchor) ? "none" : (d - _clockAnchor).ToString("F2"))}");
                    _offsetLow = low;
                    _offsetHigh = high;
                    _clockSettledLogged = false;
                    _clockAnchor = double.NaN;
                    ClockRev++;
                }
            }

            if (!_clockSettledLogged && _offsetHigh - _offsetLow < 0.1)
            {
                _clockSettledLogged = true;
                var exact = (_offsetLow + _offsetHigh) / 2;
                Log.Info($"clock: exact at {seconds:F0}s, {exact - d:F2}s past the report, start anchor off by {(double.IsNaN(_clockAnchor) ? "n/a" : (exact - _clockAnchor).ToString("F2"))}");
                FinishLearning(exact, now);
            }
            _heldPosition = -1;
            _clockWasPlaying = true;
        }
    }

    // Raised when Windows reports a new track, play/pause change or session change, so the
    // poll loop can refresh at once instead of waiting for its next tick.
    public event Action? Changed;
    private GlobalSystemMediaTransportControlsSession? _hooked;
    private bool _managerHooked;
    private volatile bool _rehook;

    private void HookEvents()
    {
        if (_manager is not null && !_managerHooked)
        {
            _manager.SessionsChanged += (_, _) => { _rehook = true; _propsDirty = true; Changed?.Invoke(); };
            _managerHooked = true;
        }
        // GetSessions can hand back a fresh wrapper each call, so only re-subscribe when the
        // session list changed or the Apple Music session appeared or went away.
        if (!_rehook && (_hooked is null) == (_session is null)) return;
        _rehook = false;
        if (_hooked is not null)
        {
            try
            {
                _hooked.MediaPropertiesChanged -= OnMediaPropertiesChanged;
                _hooked.PlaybackInfoChanged -= OnPlaybackInfoChanged;
            }
            catch { }
        }
        _hooked = _session;
        if (_session is null) return;
        try
        {
            _session.MediaPropertiesChanged += OnMediaPropertiesChanged;
            _session.PlaybackInfoChanged += OnPlaybackInfoChanged;
        }
        catch { _hooked = null; }
    }

    private void OnMediaPropertiesChanged(GlobalSystemMediaTransportControlsSession sender, MediaPropertiesChangedEventArgs args)
    {
        _propsDirty = true;
        Changed?.Invoke();
    }
    private void OnPlaybackInfoChanged(GlobalSystemMediaTransportControlsSession sender, PlaybackInfoChangedEventArgs args) => Changed?.Invoke();

    public async Task RefreshAsync()
    {
        // Poll and command paths both refresh; overlapping runs can pair a new track with old art.
        await _refreshGate.WaitAsync();
        try
        {
            await OnPoolThread();
            _manager ??= await GlobalSystemMediaTransportControlsSessionManager.RequestAsync();
            await OnPoolThread();
            var sessions = _manager.GetSessions();
            _session = sessions.FirstOrDefault(s =>
                s.SourceAppUserModelId?.Contains("AppleMusic", StringComparison.OrdinalIgnoreCase) == true);
            HookEvents();

            if (_session is null)
            {
                _propsDirty = true;
                Connected = false;
                Playing = false;
                Status = "Closed";
                Duration = TimeSpan.Zero;
                UpdateClock(TimeSpan.Zero, DateTimeOffset.Now, false, true);
                return;
            }

            // Read the title first, then sample the clock. Awaiting metadata after a
            // timeline read could otherwise pair a new title with an older position.
            GlobalSystemMediaTransportControlsSessionMediaProperties? props = null;
            var propsTick = Environment.TickCount64;
            var propsByTimer = !_propsDirty;
            if (_propsDirty || _propsAt == 0 || propsTick - _propsAt >= PropsSafetyMs)
            {
                _propsDirty = false;
                _propsAt = propsTick;
                props = await _session.TryGetMediaPropertiesAsync();
                await OnPoolThread();
            }
            var playback = _session.GetPlaybackInfo();
            var timeline = _session.GetTimelineProperties();

            _refreshFailures = 0;
            Connected = true;
            Status = playback.PlaybackStatus.ToString();
            SetPlaybackRate(_labsRate.Read(playback.PlaybackRate ?? 1), DateTimeOffset.Now);
            Playing = playback.PlaybackStatus == GlobalSystemMediaTransportControlsSessionPlaybackStatus.Playing;
            Position = timeline.Position;
            PositionStamp = timeline.LastUpdatedTime == default ? DateTimeOffset.Now : timeline.LastUpdatedTime;
            var duration = timeline.EndTime - timeline.StartTime;
            if (duration > TimeSpan.Zero) Duration = duration;
            Shuffle = playback.IsShuffleActive ?? false;
            Repeat = playback.AutoRepeatMode switch
            {
                Windows.Media.MediaPlaybackAutoRepeatMode.Track => RepeatMode.One,
                Windows.Media.MediaPlaybackAutoRepeatMode.List => RepeatMode.All,
                _ => RepeatMode.Off,
            };

            var trackChanged = props is not null && $"{props.Title}\u001f{props.Artist}\u001f{props.AlbumTitle}" != _lastTrackKey;
            UpdateClock(Position, PositionStamp, Playing, trackChanged);
            TraceSongStart(trackChanged);
            if (props is not null)
            {
                var key = $"{props.Title}\u001f{props.Artist}\u001f{props.AlbumTitle}";
                if (key != _lastTrackKey)
                {
                    if (propsByTimer && _lastTrackKey.Length > 0) Log.Info("smtc: song change found by the 5 s safety check (no Windows event)");
                    _lastTrackKey = key;
                    // Never carry the previous track's duration into a new track.
                    if (duration <= TimeSpan.Zero) Duration = TimeSpan.Zero;
                    // Between songs Apple Music reports the placeholder title "Not Playing"
                    // with no artist. Treating it as a song looked up a real track called
                    // "Not Playing" and showed its cover and lyrics. It means: no song.
                    if (string.IsNullOrWhiteSpace(props.Artist) &&
                        string.Equals((props.Title ?? "").Trim(), "Not Playing", StringComparison.OrdinalIgnoreCase))
                    {
                        Track = null;
                        Artwork = null;
                        TrackVersion++;
                        return;
                    }
                    var outgoingAlbum = Track is null ? "" : AlbumKey(Track.Artist, Track.Album);
                    Track = new TrackDto
                    {
                        Id = "smtc:" + StableHash(key),
                        Title = props.Title ?? "",
                        Artist = props.Artist ?? "",
                        Album = props.AlbumTitle ?? "",
                        Duration = Duration.TotalSeconds,
                    };
                    if (Artwork is { Length: > 0 } outgoing && !ArtworkUnsure && !_recentCovers.Any(c => SameBytes(c.Bytes, outgoing)))
                    {
                        _recentCovers.Add((outgoingAlbum, outgoing));
                        if (_recentCovers.Count > 5) _recentCovers.RemoveAt(0);
                    }
                    var stale = _recentCovers.ToArray();
                    Artwork = null;
                    ArtworkUnsure = false;
                    TrackVersion++;
                    // On a skip Windows usually hands over the new title with an earlier song's cover
                    // (with fast skips, one from two or three songs back).
                    // Serving that made the remote show the wrong cover. Leave it empty (the server
                    // then uses the store cover) and let SettleArtworkAsync wait for the real one;
                    // a same-album song keeps it later.
                    var first = await ReadThumbnailAsync(props);
                    Artwork = stale.Any(c => SameBytes(first, c.Bytes)) ? null : first;
                    _ = SettleArtworkAsync(TrackVersion, key, stale);
                }
                else if (Track is not null && Duration.TotalSeconds > 0 && Math.Abs(Track.Duration - Duration.TotalSeconds) > 1)
                {
                    Track.Duration = Duration.TotalSeconds;
                }
            }
        }
        catch (Exception ex)
        {
            Log.WarnEvery("smtc.refresh", $"media session refresh failed: {Describe(ex)}");
            // Windows trips now and then, mostly right as a song changes. Keep what is known and
            // read everything again on the next check; only several failures in a row mean it is gone.
            _propsDirty = true;
            if (++_refreshFailures < 3) return;
            Connected = false;
            Playing = false;
            Status = "Closed";
        }
        finally
        {
            _refreshGate.Release();
        }
    }

    private int _refreshFailures;

    // Reading a cover (or any other Windows media call) can carry on afterwards on a thread
    // where Windows refuses the session: RPC_E_WRONG_THREAD, 0x8001010E. That made the check
    // right after a song change fail. Moving to a pool thread first avoids it.
    private static System.Runtime.CompilerServices.ConfiguredTaskAwaitable OnPoolThread() =>
        Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding);

    // Windows' media errors often have no text, so the type and code are what identify them.
    private static string Describe(Exception ex) => $"{ex.GetType().Name} 0x{ex.HResult:X8} {ex.Message}".TrimEnd();

    // When a song ends on its own, Windows announces the new title before the new cover is ready,
    // so the first read can be empty or still the last song's cover. Look again for a few seconds.
    // Covers of the last few songs, so a stale cover Windows hands over is recognised.
    private readonly List<(string Album, byte[] Bytes)> _recentCovers = new();

    /// <summary>The cover on show may still be an earlier song's: good enough to look at, never saved.</summary>
    public bool ArtworkUnsure { get; private set; }

    // Apple Music reports the artist as "Artist — Album" and often leaves the album itself empty.
    private static string AlbumKey(string? artist, string? album) =>
        (!string.IsNullOrWhiteSpace(album) ? album : (artist ?? "").Split(" — ", 2) is [_, var tail] ? tail : "").Trim().ToLowerInvariant();

    private async Task SettleArtworkAsync(long version, string key, (string Album, byte[] Bytes)[] previous)
    {
        try
        {
            var since = System.Diagnostics.Stopwatch.StartNew();
            for (var attempt = 0; attempt < 8; attempt++)
            {
                await Task.Delay(attempt < 3 ? 350 : 900);
                await _refreshGate.WaitAsync();
                try
                {
                    await OnPoolThread();
                    if (TrackVersion != version || _session is null) return;
                    var props = await _session.TryGetMediaPropertiesAsync();
                    await OnPoolThread();
                    if (props is null) continue;
                    if ($"{props.Title}\u001f{props.Artist}\u001f{props.AlbumTitle}" != key) return;
                    var fresh = await ReadThumbnailAsync(props);
                    if (fresh is not { Length: > 0 }) continue;
                    var current = Artwork;
                    var match = previous.FirstOrDefault(c => SameBytes(fresh, c.Bytes));
                    if (match.Bytes is not null)
                    {
                        // Still the last song's cover: either Windows is slow or it is the same album.
                        // After 2.5 s with nothing new, take it as the same album.
                        // The album name settles it when there is one: another album's cover is only
                        // taken after the last look, and marked so that it is never saved as this song's.
                        var album = AlbumKey(Track?.Artist, Track?.Album);
                        var sameAlbum = album.Length > 0 && album == match.Album;
                        var known = album.Length > 0 && match.Album.Length > 0;
                        if (current is null && since.Elapsed.TotalSeconds >= 2.5 && (sameAlbum || !known || attempt == 7))
                        {
                            Artwork = fresh;
                            ArtworkUnsure = !sameAlbum;
                            TrackVersion++;
                            return;
                        }
                        continue;
                    }
                    if (SameBytes(fresh, current)) return;
                    Artwork = fresh;
                    ArtworkUnsure = false;
                    TrackVersion++;
                    return;
                }
                finally
                {
                    _refreshGate.Release();
                }
            }
        }
        catch (Exception ex)
        {
            Log.WarnEvery("smtc.artwork", "artwork read failed: " + ex.Message);
        }
    }

    private static bool SameBytes(byte[]? a, byte[]? b) =>
        a is { Length: > 0 } && b is { Length: > 0 } && a.AsSpan().SequenceEqual(b);

    private static async Task<byte[]?> ReadThumbnailAsync(GlobalSystemMediaTransportControlsSessionMediaProperties props)
    {
        try
        {
            // Asking for the cover can itself fail while a song is changing, so it belongs in here.
            var reference = props.Thumbnail;
            if (reference is null) return null;
            using var stream = await reference.OpenReadAsync();
            var size = stream.Size;
            if (size == 0 || size > 8 * 1024 * 1024) return null;
            using var reader = new DataReader(stream);
            await reader.LoadAsync((uint)size);
            var bytes = new byte[(int)size];
            reader.ReadBytes(bytes);
            return IsPlaceholder(bytes) ? null : bytes;
        }
        catch (Exception ex)
        {
            Log.WarnEvery("smtc.thumbnail", "cover not ready: " + Describe(ex));
            return null;
        }
    }

    // For songs uploaded to the library, Apple Music hands Windows a tiny blank PNG instead of
    // the cover (about 3 KB; real covers are JPEGs of tens of KB). Treat it as no cover so the
    // store lookup runs and the blank is never saved as the song's cover.
    private static bool IsPlaceholder(byte[] bytes) =>
        bytes.Length < 8 * 1024 && bytes.Length > 8 &&
        bytes[0] == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47;

    private static string StableHash(string input)
    {
        var bytes = System.Security.Cryptography.SHA1.HashData(System.Text.Encoding.UTF8.GetBytes(input));
        return Convert.ToHexString(bytes)[..16].ToLowerInvariant();
    }

    private async Task<bool> Run(Func<GlobalSystemMediaTransportControlsSession, Task<bool>> action)
    {
        try
        {
            if (_session is null) await RefreshAsync();
            await OnPoolThread();
            if (_session is null) return false;
            return await action(_session);
        }
        catch (Exception ex)
        {
            Log.WarnEvery("smtc.command", "media command failed: " + ex.Message);
            return false;
        }
    }

    public Task<bool> PlayAsync() => Run(async s => await s.TryPlayAsync());
    public Task<bool> PauseAsync() => Run(async s => await s.TryPauseAsync());
    public Task<bool> ToggleAsync() => Run(async s => await s.TryTogglePlayPauseAsync());
    public Task<bool> NextAsync() => Run(async s => await s.TrySkipNextAsync());
    public Task<bool> PreviousAsync() => Run(async s => await s.TrySkipPreviousAsync());
    public Task<bool> StopAsync() => Run(async s => await s.TryStopAsync());
    public Task<bool> SeekAsync(double seconds, string? seekId = null) => Run(async s =>
    {
        var before = DateTimeOffset.Now;
        var ok = await s.TryChangePlaybackPositionAsync((long)(Math.Max(0, seconds) * TimeSpan.TicksPerSecond));
        var after = DateTimeOffset.Now;
        if (ok) AnchorSeek(seconds, before + TimeSpan.FromTicks((after - before).Ticks / 2), seekId);
        return ok;
    });
    public Task<bool> SetShuffleAsync(bool on) => Run(async s => await s.TryChangeShuffleActiveAsync(on));
    public Task<bool> SetRepeatAsync(string mode)
    {
        var value = mode switch
        {
            RepeatMode.One => Windows.Media.MediaPlaybackAutoRepeatMode.Track,
            RepeatMode.All => Windows.Media.MediaPlaybackAutoRepeatMode.List,
            _ => Windows.Media.MediaPlaybackAutoRepeatMode.None,
        };
        return Run(async s => await s.TryChangeAutoRepeatModeAsync(value));
    }

    public string DescribeControls()
    {
        if (_session is null) return "no session";
        try
        {
            var c = _session.GetPlaybackInfo().Controls;
            return $"play={c.IsPlayEnabled} pause={c.IsPauseEnabled} next={c.IsNextEnabled} prev={c.IsPreviousEnabled} stop={c.IsStopEnabled} seek={c.IsPlaybackPositionEnabled} shuffle={c.IsShuffleEnabled} repeat={c.IsRepeatEnabled}";
        }
        catch (Exception ex) { return "controls error: " + ex.Message; }
    }
}
