"""Album of the day ("Álbum do dia"): one album drawn from the library each day, the same on every device.

The pick is kept in the database (kv "daily"), so it survives restarts and only changes when the local date
changes or someone asks for another one. Albums not heard in the last 30 days are preferred, and the recent
picks are not repeated while there are other albums to draw from.
"""
import datetime as dt
import random
import threading
import time

from . import db
from .state import albums, lock, tracks

KEY = "daily"
FRESH_DAYS = 30          # an album played in this many days is drawn only when every other one was too
_pick_lock = threading.Lock()


def _recently_played():
    """Album ids with a play in the last FRESH_DAYS days."""
    since = time.time() - FRESH_DAYS * 86400
    rows = db.query("SELECT DISTINCT track_id FROM plays WHERE played_at >= ?", (since,))
    with lock:
        return {tracks[tid]["album"] for (tid,) in rows if tid in tracks}


def _draw(avoid):
    """A random album id, preferring ones not in avoid (recent picks) and not played lately; None if empty."""
    with lock:
        ids = list(albums)
    if not ids:
        return None
    played = _recently_played()
    for pool in ([a for a in ids if a not in avoid and a not in played],
                 [a for a in ids if a not in avoid],
                 [a for a in ids if a != (avoid[-1] if avoid else None)],
                 ids):
        if pool:
            return random.choice(pool)


def daily(again=False):
    """{"date": "2026-12-22", "album": id or None}; again: draw a different album for today."""
    today = dt.date.today().isoformat()
    with _pick_lock:
        d = db.kv_get(KEY) or {}
        recent = [a for a in d.get("recent", []) if a in albums]
        cur = d.get("album")
        if not again and d.get("date") == today and cur in albums:
            return {"date": today, "album": cur}
        with lock:
            n = len(albums)
        aid = _draw(recent[-max(0, n // 2):] if n > 1 else [])
        if aid:
            recent = [a for a in recent if a != aid] + [aid]
        db.kv_set(KEY, {"date": today, "album": aid, "recent": recent[-365:]})
        return {"date": today, "album": aid}
