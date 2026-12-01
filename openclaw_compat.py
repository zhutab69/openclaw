"""Compatibility helpers for OpenClaw config and session storage layouts.

OpenClaw 2026.7.x keeps agents in ``agents.list`` (an array of objects with an
``id`` field) and stores sessions as ``agents/<id>/sessions/sessions.json`` plus
one ``<sessionId>.jsonl`` transcript per session.

OpenClaw 2026.11.x keeps agents in ``agents.entries`` (an object keyed by agent
id; entries carry no ``id`` field) and stores sessions in the per-agent SQLite
database ``agents/<id>/agent/openclaw-agent.sqlite`` (tables ``session_nodes``
and ``transcript_events``). Some transcript events are stored zstd-compressed,
and bodies of inactive transcripts move to cold archives under ``sessions/cold/``.

Every helper here works with both layouts, so callers do not need to know
which OpenClaw version is installed. SQLite is always opened read-only: the
gateway owns writes to its databases.
"""

import json
import os
import sqlite3

try:  # Python 3.14+
    from compression import zstd as _zstd
except Exception:  # pragma: no cover - older interpreters
    _zstd = None


# ---------------------------------------------------------------------------
# Agents
# ---------------------------------------------------------------------------

def agent_refs(cfg):
    """Return [(agent_id, entry_dict)] in config order.

    ``entry_dict`` is the live object inside ``cfg``; mutating it changes the
    config. Works for both ``agents.entries`` and ``agents.list``.
    """
    agents = (cfg or {}).get("agents") or {}
    entries = agents.get("entries")
    if isinstance(entries, dict):
        return [(aid, e) for aid, e in entries.items() if isinstance(e, dict) and aid]
    lst = agents.get("list")
    if isinstance(lst, list):
        return [(a.get("id"), a) for a in lst if isinstance(a, dict) and a.get("id")]
    return []


def agent_list(cfg):
    """Return a list of agent dicts, each guaranteed to have an ``id`` key.

    The dicts are shallow copies, safe to read; use :func:`agent_refs` or
    :func:`agent_entry` to modify the config.
    """
    out = []
    for aid, entry in agent_refs(cfg):
        item = dict(entry)
        item["id"] = aid
        out.append(item)
    return out


def agent_entry(cfg, agent_id):
    """Return the live config dict for ``agent_id``, or None."""
    for aid, entry in agent_refs(cfg):
        if aid == agent_id:
            return entry
    return None


def uses_entries(cfg):
    """True when the config uses the 11.x ``agents.entries`` layout."""
    return isinstance(((cfg or {}).get("agents") or {}).get("entries"), dict)


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------

def agent_db_path(agent_root):
    """``agent_root`` is ``<openclaw-home>/agents/<agentId>``."""
    return os.path.join(agent_root, "agent", "openclaw-agent.sqlite")


def _open_ro(db_path):
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
    con.row_factory = sqlite3.Row
    return con


def _has_table(con, name):
    return con.execute(
        "select 1 from sqlite_master where type='table' and name=?", (name,)
    ).fetchone() is not None


def session_storage(agent_root):
    """Return ``"files"`` (7.x layout) or ``"sqlite"`` (11.x layout)."""
    if os.path.isfile(os.path.join(agent_root, "sessions", "sessions.json")):
        return "files"
    db = agent_db_path(agent_root)
    if os.path.isfile(db):
        try:
            con = _open_ro(db)
            try:
                if _has_table(con, "session_nodes"):
                    return "sqlite"
            finally:
                con.close()
        except sqlite3.Error:
            pass
    return "files"


def read_sessions(agent_root):
    """Return ``{sessionKey: entry}`` in the shape of the old sessions.json."""
    if session_storage(agent_root) == "files":
        p = os.path.join(agent_root, "sessions", "sessions.json")
        try:
            with open(p, "r", encoding="utf-8-sig") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}
    out = {}
    try:
        con = _open_ro(agent_db_path(agent_root))
        try:
            rows = con.execute(
                "select session_key, current_session_id, entry_json, updated_at, status "
                "from session_nodes where archived_at is null"
            ).fetchall()
        finally:
            con.close()
    except sqlite3.Error:
        return out
    for r in rows:
        try:
            entry = json.loads(r["entry_json"]) if r["entry_json"] else {}
        except Exception:
            entry = {}
        if not isinstance(entry, dict):
            entry = {}
        entry.setdefault("sessionId", r["current_session_id"])
        entry.setdefault("updatedAt", r["updated_at"])
        if r["status"] and "status" not in entry:
            entry["status"] = r["status"]
        out[r["session_key"]] = entry
    return out


def decode_event(event_json, event_zstd):
    """Decode one transcript_events row into a dict (same shape as a jsonl line)."""
    raw = event_json
    if raw is None and event_zstd is not None and _zstd is not None:
        try:
            raw = _zstd.decompress(bytes(event_zstd)).decode("utf-8")
        except Exception:
            raw = None
    if not raw:
        return None
    try:
        obj = json.loads(raw)
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


def _read_cold_events(con, agent_root, session_id):
    """Event bodies moved to cold storage: {seq: event_json}.

    OpenClaw 11.x extracts inactive transcripts (default: 30 days idle) into
    zstd JSONL archives under ``sessions/cold/`` (or inline ``archive_blob``)
    and clears the row bodies. Archive records of kind "event" carry the
    original row (``seq``, ``event_json``).
    """
    out = {}
    if _zstd is None:
        return out
    sources = []
    for sql in ("select archive_name, archive_blob from session_transcript_cold_archives "
                "where session_id=? order by archived_at desc",
                "select archive_name, archive_blob from session_transcript_cold_archive_chunks "
                "where session_id=? order by chunk_index"):
        try:
            sources.extend(con.execute(sql, (session_id,)).fetchall())
        except sqlite3.Error:
            pass
    for name, blob in sources:
        data = bytes(blob) if blob is not None else None
        if data is None and name:
            try:
                with open(os.path.join(agent_root, "sessions", "cold", os.path.basename(name)), "rb") as f:
                    data = f.read()
            except OSError:
                data = None
        if data is None:
            continue
        try:
            text = _zstd.decompress(data).decode("utf-8")
        except Exception:
            continue
        for line in text.splitlines():
            try:
                rec = json.loads(line)
            except Exception:
                continue
            row = rec.get("row") if isinstance(rec, dict) and rec.get("kind") == "event" else None
            if not isinstance(row, dict) or not isinstance(row.get("seq"), int) or row["seq"] in out:
                continue
            body = row.get("event_json")
            if not isinstance(body, str) and isinstance(row.get("event_zstd"), str):
                import base64
                obj = decode_event(None, base64.b64decode(row["event_zstd"]))
                body = json.dumps(obj, ensure_ascii=False) if obj is not None else None
            if isinstance(body, str):
                out[row["seq"]] = body
    return out


def read_events(agent_root, session_id, last=None):
    """Return transcript events of one session, oldest first.

    For the file layout this parses ``sessions/<sessionId>.jsonl``. ``last``
    limits the result to the newest N events.
    """
    if not session_id:
        return []
    events = []
    if session_storage(agent_root) == "files":
        p = os.path.join(agent_root, "sessions", f"{session_id}.jsonl")
        try:
            with open(p, "r", encoding="utf-8") as f:
                lines = f.readlines()
        except Exception:
            return []
        if last:
            lines = lines[-last:]
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if isinstance(obj, dict):
                events.append(obj)
        return events
    try:
        con = _open_ro(agent_db_path(agent_root))
        try:
            sql = ("select seq, event_json, event_zstd from transcript_events "
                   "where session_id=? order by seq desc")
            params = [session_id]
            if last:
                sql += " limit ?"
                params.append(int(last))
            rows = con.execute(sql, params).fetchall()
            cold = None
            for r in reversed(rows):
                obj = decode_event(r["event_json"], r["event_zstd"])
                if obj is None and r["event_json"] is None and r["event_zstd"] is None:
                    if cold is None:
                        cold = _read_cold_events(con, agent_root, session_id)
                    obj = decode_event(cold.get(r["seq"]), None)
                if obj is not None:
                    events.append(obj)
        finally:
            con.close()
    except sqlite3.Error:
        return []
    return events


if __name__ == "__main__":  # self-check: python openclaw_compat.py <home> [agentId]
    import sys
    home = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.environ["USERPROFILE"], ".openclaw")
    with open(os.path.join(home, "openclaw.json"), "r", encoding="utf-8-sig") as f:
        cfg = json.load(f)
    agents = agent_list(cfg)
    print("layout:", "entries" if uses_entries(cfg) else "list", "agents:", [a["id"] for a in agents])
    aid = sys.argv[2] if len(sys.argv) > 2 else "main"
    root = os.path.join(home, "agents", aid)
    sessions = read_sessions(root)
    print("storage:", session_storage(root), "sessions:", len(sessions))
    main = sessions.get(f"agent:{aid}:main") or {}
    evs = read_events(root, main.get("sessionId"), last=50)
    print("agent:%s:main" % aid, "sessionId:", main.get("sessionId"), "last events:", len(evs),
          "types:", sorted({e.get("type") for e in evs if e.get("type")}))
    print("zstd available:", _zstd is not None)
