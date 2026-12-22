namespace AppleMusicRemote;

public sealed class QueueService
{
    private readonly List<QueueItemDto> _items = new();
    private readonly object _gate = new();
    private int _current = -1;
    private long _lastAdvanceTick;
    // Songs were saved here because Apple Music refused them, and none of them has played yet.
    private bool _waiting;

    public List<QueueItemDto> Snapshot()
    {
        lock (_gate)
        {
            return _items.Select((item) => new QueueItemDto
            {
                Key = item.Key,
                Track = item.Track,
                Section = item.Section,
            }).ToList();
        }
    }

    public QueueItemDto Add(TrackDto track, bool next)
    {
        var item = new QueueItemDto { Track = track };
        lock (_gate)
        {
            if (next && _current >= 0 && _current < _items.Count - 1) _items.Insert(_current + 1, item);
            else _items.Add(item);
            if (_current < 0 || _current + 2 == _items.Count) _waiting = true;
        }
        return item;
    }

    public bool Remove(string key)
    {
        lock (_gate)
        {
            var index = _items.FindIndex(i => i.Key == key);
            if (index < 0) return false;
            _items.RemoveAt(index);
            if (index < _current) _current--;
            else if (index == _current) _current = Math.Min(_current, _items.Count - 1);
            return true;
        }
    }

    public bool Move(string key, int to)
    {
        lock (_gate)
        {
            var from = _items.FindIndex(i => i.Key == key);
            if (from < 0) return false;
            to = Math.Clamp(to, 0, _items.Count - 1);
            if (from == to) return true;
            var item = _items[from];
            _items.RemoveAt(from);
            _items.Insert(to, item);
            if (_current == from) _current = to;
            else if (from < _current && to >= _current) _current--;
            else if (from > _current && to <= _current) _current++;
            return true;
        }
    }

    public void Clear()
    {
        lock (_gate)
        {
            _items.Clear();
            _waiting = false;
            _current = -1;
        }
    }

    public QueueItemDto? SetCurrent(string key)
    {
        lock (_gate)
        {
            var index = _items.FindIndex(i => i.Key == key);
            if (index < 0) return null;
            _current = index;
            _waiting = false;
            return _items[index];
        }
    }

    public bool TryAutoAdvance(TrackDto? playing, bool stopped, Func<TrackDto, Task<bool>> play)
    {
        if (playing is null || !stopped) return false;
        var now = Environment.TickCount64;
        if (now - _lastAdvanceTick < 4000) return false;

        QueueItemDto next;
        lock (_gate)
        {
            if (!_waiting)
            {
                if (_current < 0 || _current >= _items.Count) return false;
                var current = _items[_current];
                if (!TrackMatch.SameSong(current.Track, playing)) return false;
            }
            if (_current + 1 >= _items.Count) return false;
            next = _items[_current + 1];
            _current++;
            _waiting = false;
        }

        _lastAdvanceTick = now;
        _ = play(next.Track);
        return true;
    }
}
