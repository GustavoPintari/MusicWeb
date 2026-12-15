"""Retrospective ("Retrospectiva"): a week, a month or a year of listening, from the play history.

Times are in the phone's local time zone. Radio is not part of the history, so it is not here either.
"""
import datetime as dt
from collections import Counter

from . import db
from .i18n import name
from .state import lock, tracks


def week_id(day):
    """ISO week of a date, e.g. "2026-W50" (weeks start on Monday)."""
    y, w, _ = day.isocalendar()
    return f"{y}-W{w:02d}"


def periods():
    """Weeks, months and years that have plays, newest first:
    {"weeks": [{"id": "2026-W50", "start": "2026-12-07", "plays": n}], "months": [{"id": "2026-10", ...}], "years": ...}."""
    rows = db.query("SELECT date(played_at, 'unixepoch', 'localtime') AS d, COUNT(*) FROM plays GROUP BY d")
    weeks, months, years = Counter(), Counter(), Counter()
    for d, n in rows:
        day = dt.date.fromisoformat(d)
        weeks[week_id(day)] += n
        months[d[:7]] += n
        years[d[:4]] += n

    def start(wid):
        y, w = wid.split("-W")
        return dt.date.fromisocalendar(int(y), int(w), 1).isoformat()
    return {"weeks": [{"id": w, "start": start(w), "plays": n} for w, n in sorted(weeks.items(), reverse=True)],
            "months": [{"id": m, "plays": n} for m, n in sorted(months.items(), reverse=True)],
            "years": [{"id": y, "plays": n} for y, n in sorted(years.items(), reverse=True)]}


def _bounds(period):
    """(start, end, previous start) in unix time for "YYYY", "YYYY-MM" or "YYYY-Www" (local time)."""
    if "-W" in period:
        y, w = period.split("-W")
        start = dt.datetime.combine(dt.date.fromisocalendar(int(y), int(w), 1), dt.time())
        end, prev = start + dt.timedelta(days=7), start - dt.timedelta(days=7)
    elif len(period) == 4:
        y = int(period)
        start, end, prev = dt.datetime(y, 1, 1), dt.datetime(y + 1, 1, 1), dt.datetime(y - 1, 1, 1)
    else:
        y, m = map(int, period.split("-"))
        start = dt.datetime(y, m, 1)
        end = dt.datetime(y + (m == 12), m % 12 + 1, 1)
        prev = dt.datetime(y - (m == 1), (m - 2) % 12 + 1, 1)
    return start.timestamp(), end.timestamp(), prev.timestamp()


def _cover(tid):
    with lock:
        t = tracks.get(tid)
        return t["album"] if t else None


def _dur(tid, dur):
    """Stored length, or the current one for plays recorded before lengths were stored."""
    if dur:
        return dur
    with lock:
        it = tracks.get(tid)
    return it["dur"] if it else 0


def retro(period):
    try:
        start, end, prev = _bounds(period)
    except (ValueError, IndexError):
        return {"ok": False}
    rows = db.query("SELECT track_id, played_at, title, artist, album, dur FROM plays "
                    "WHERE played_at >= ? AND played_at < ? ORDER BY played_at", (start, end))
    before = db.query("SELECT track_id, dur FROM plays WHERE played_at >= ? AND played_at < ?", (prev, start))
    known_artists = {a for (a,) in db.query("SELECT DISTINCT lower(artist) FROM plays WHERE played_at < ? AND artist != ''",
                                            (start,))}
    seconds = 0
    by_track, by_artist, by_album = Counter(), Counter(), Counter()
    artist_secs, info, album_cover = Counter(), {}, {}
    hours, weekdays, days = [0] * 24, [0] * 7, set()
    for tid, at, title, artist, album, dur in rows:
        d = _dur(tid, dur)
        seconds += d
        when = dt.datetime.fromtimestamp(at)
        hours[when.hour] += 1
        weekdays[when.weekday()] += 1               # 0 = Monday
        days.add(when.date())
        by_track[tid] += 1
        info[tid] = (title, artist, album)          # latest names win
        if artist:
            key = artist.lower()
            by_artist[key] += 1
            artist_secs[key] += d
            info.setdefault(("artist", key), artist)
        if album and album != "YouTube":            # plays of YouTube videos (removed feature) have no album
            by_album[(album, artist)] += 1
            album_cover.setdefault((album, artist), _cover(tid))
    # longest run of consecutive days with music
    streak = best = 0
    for day in sorted(days):
        streak = streak + 1 if day - dt.timedelta(days=1) in days else 1
        best = max(best, streak)
    prev_secs = sum(_dur(tid, dur) for tid, dur in before)
    top_tracks = []
    for tid, n in by_track.most_common(5):
        title, artist, album = info[tid]
        with lock:
            available = tid in tracks
        top_tracks.append({"id": tid, "title": title, "artist": name(artist), "album": name(album), "count": n,
                           "cover": _cover(tid), "available": available})
    return {
        "ok": True, "period": period,
        "plays": len(rows), "seconds": seconds, "tracks": len(by_track), "artists": len(by_artist),
        "albums": len(by_album), "days": len(days), "streak": best,
        "new_artists": len(set(by_artist) - known_artists),
        "previous": {"plays": len(before), "seconds": prev_secs},
        "top_tracks": top_tracks,
        "top_artists": [{"artist": name(info[("artist", k)]), "count": n, "seconds": artist_secs[k]}
                        for k, n in by_artist.most_common(5)],
        "top_albums": [{"album": name(al), "artist": name(ar), "count": n, "cover": album_cover[(al, ar)]}
                       for (al, ar), n in by_album.most_common(5)],
        "hours": hours, "weekdays": weekdays,
    }
