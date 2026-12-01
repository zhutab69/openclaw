"""Pre-shutdown memory flush: extract key info from active sessions and append to daily memory.

Called by OpenClaw.ps1 Cleanup function before killing processes.
Reads the current main session's recent messages and writes a summary
to workspace/memory/YYYY-MM-DD.md so startupContext can load it next time.

Works with both session layouts (see openclaw_compat): sessions.json + .jsonl
files (OpenClaw 7.x) and the per-agent SQLite database (OpenClaw 11.x).
"""
import json, os, time
from datetime import datetime

from openclaw_compat import read_events, read_sessions

HOME = os.environ["USERPROFILE"]
MAIN_AGENT_ROOT = os.path.join(HOME, ".openclaw", "agents", "main")
MAIN_SESSION_KEY = "agent:main:main"
MEMORY_DIR = os.path.join(HOME, ".openclaw", "workspace", "memory")


def get_active_session_id():
    """Find the current main session id."""
    entry = read_sessions(MAIN_AGENT_ROOT).get(MAIN_SESSION_KEY) or {}
    return entry.get("sessionId") or None


def extract_recent_summary(events):
    """Build a summary from the newest transcript events."""
    if not events:
        return None

    summaries = []

    for obj in events:
        try:
            msg_type = obj.get("type", "")
            if msg_type != "message":
                continue
            message = obj.get("message", {})
            role = message.get("role", "")
            content = message.get("content", "")

            # Extract text content
            if isinstance(content, list):
                text_parts = []
                for part in content:
                    if isinstance(part, dict) and part.get("type") == "text":
                        text_parts.append(part.get("text", "")[:200])
                text = " ".join(text_parts)
            elif isinstance(content, str):
                text = content[:200]
            else:
                continue

            if not text or len(text) < 10:
                continue

            # Only include user and assistant messages
            if role in ("user", "assistant"):
                prefix = "👤" if role == "user" else "🤖"
                summaries.append(f"{prefix} {text[:150]}")
        except (AttributeError, KeyError):
            continue

    return summaries[-20:]  # Keep last 20 meaningful messages


def flush_to_daily_memory(summaries):
    """Append session summary to today's daily memory file."""
    if not summaries:
        return False

    os.makedirs(MEMORY_DIR, exist_ok=True)
    today = datetime.now().strftime("%Y-%m-%d")
    memory_file = os.path.join(MEMORY_DIR, f"{today}.md")

    timestamp = datetime.now().strftime("%H:%M:%S")
    section = f"\n\n## Session Flush ({timestamp})\n\n"
    section += "Recent conversation before shutdown:\n\n"
    for s in summaries:
        section += f"- {s}\n"

    try:
        with open(memory_file, "a", encoding="utf-8") as f:
            f.write(section)
        return True
    except Exception:
        return False


def main():
    session_id = get_active_session_id()
    events = read_events(MAIN_AGENT_ROOT, session_id, last=50) if session_id else []
    if not events:
        print("[memory-flush] no active session found, skipping")
        return

    summaries = extract_recent_summary(events)
    if not summaries:
        print("[memory-flush] no recent messages to flush")
        return

    if flush_to_daily_memory(summaries):
        print(f"[memory-flush] flushed {len(summaries)} messages to daily memory")
    else:
        print("[memory-flush] failed to write memory file")


if __name__ == "__main__":
    main()
