import fs from "fs";
import path from "path";
import zlib from "zlib";

/**
 * Compatibility layer for the two OpenClaw layouts this dashboard runs against.
 *
 * OpenClaw 2026.7.x
 *   - agents in `agents.list` (array of objects with `id`)
 *   - sessions in `agents/<id>/sessions/sessions.json` + `<sessionId>.jsonl`
 *
 * OpenClaw 2026.11.x
 *   - agents in `agents.entries` (object keyed by agent id; entries carry no `id`)
 *   - sessions in `agents/<id>/agent/openclaw-agent.sqlite`
 *     (`session_nodes` = sessions.json, `transcript_events` = jsonl lines;
 *     some events are stored zstd-compressed in `event_zstd`, and bodies of
 *     inactive transcripts move to cold archives under `sessions/cold/`)
 *
 * Callers keep their existing parsing: transcripts are handed back as jsonl text
 * and the session index in the sessions.json shape. SQLite is opened read-only;
 * the gateway owns all writes to its databases.
 */

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

export function usesAgentEntries(config: any): boolean {
  const entries = config?.agents?.entries;
  return !!entries && typeof entries === "object" && !Array.isArray(entries);
}

/** Agents in config order; each item is a shallow copy guaranteed to have `id`. */
export function getAgentList(config: any): any[] {
  if (usesAgentEntries(config)) {
    return Object.entries(config.agents.entries)
      .filter(([id, a]) => !!id && !!a && typeof a === "object")
      .map(([id, a]) => ({ ...(a as Record<string, unknown>), id }));
  }
  const list = config?.agents?.list;
  return Array.isArray(list) ? list.filter((a: any) => a && typeof a.id === "string" && a.id) : [];
}

/** The live config object for `agentId` (mutating it changes `config`), or null. */
export function getAgentEntry(config: any, agentId: string): Record<string, any> | null {
  if (usesAgentEntries(config)) {
    const entry = config.agents.entries[agentId];
    return entry && typeof entry === "object" ? entry : null;
  }
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((a: any) => a && a.id === agentId) || null;
}

// ---------------------------------------------------------------------------
// Session storage
// ---------------------------------------------------------------------------

export type SessionStorage = "files" | "sqlite";

type Db = { prepare(sql: string): { all(...p: unknown[]): any[]; get(...p: unknown[]): any }; close(): void };

let DatabaseSyncCtor: any = undefined;
function getDatabaseSync(): any {
  if (DatabaseSyncCtor !== undefined) return DatabaseSyncCtor;
  try {
    const getBuiltin = (process as any).getBuiltinModule;
    DatabaseSyncCtor = getBuiltin ? getBuiltin("node:sqlite")?.DatabaseSync ?? null : null;
  } catch {
    DatabaseSyncCtor = null;
  }
  return DatabaseSyncCtor;
}

export function agentDbPath(agentRoot: string): string {
  return path.join(agentRoot, "agent", "openclaw-agent.sqlite");
}

function withDb<T>(agentRoot: string, fallback: T, fn: (db: Db) => T): T {
  const Ctor = getDatabaseSync();
  const dbPath = agentDbPath(agentRoot);
  if (!Ctor || !fs.existsSync(dbPath)) return fallback;
  let db: Db | null = null;
  try {
    db = new Ctor(dbPath, { readOnly: true }) as Db;
    return fn(db);
  } catch {
    return fallback;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** "files" when sessions.json exists (7.x), "sqlite" when the agent DB holds sessions (11.x). */
export function sessionStorage(agentRoot: string): SessionStorage {
  if (fs.existsSync(path.join(agentRoot, "sessions", "sessions.json"))) return "files";
  const hasNodes = withDb(agentRoot, false, (db) =>
    !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='session_nodes'").get());
  return hasNodes ? "sqlite" : "files";
}

/** Session index in the sessions.json shape: `{ sessionKey: entry }`. */
export function readSessionIndex(agentRoot: string): Record<string, any> {
  if (sessionStorage(agentRoot) === "files") {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(agentRoot, "sessions", "sessions.json"), "utf-8"));
      return data && typeof data === "object" ? data : {};
    } catch {
      return {};
    }
  }
  return withDb(agentRoot, {} as Record<string, any>, (db) => {
    const out: Record<string, any> = {};
    const rows = db.prepare(
      "SELECT session_key, current_session_id, entry_json, updated_at, status FROM session_nodes WHERE archived_at IS NULL"
    ).all();
    for (const r of rows) {
      let entry: any = {};
      try { entry = r.entry_json ? JSON.parse(r.entry_json) : {}; } catch { entry = {}; }
      if (!entry || typeof entry !== "object") entry = {};
      if (entry.sessionId == null) entry.sessionId = r.current_session_id;
      if (entry.updatedAt == null) entry.updatedAt = r.updated_at;
      if (entry.status == null && r.status) entry.status = r.status;
      out[r.session_key] = entry;
    }
    return out;
  });
}

function decodeEvent(eventJson: string | null, eventZstd: Uint8Array | null): string | null {
  if (eventJson) return eventJson;
  if (!eventZstd) return null;
  const decompress = (zlib as any).zstdDecompressSync;
  if (typeof decompress !== "function") return null;
  try {
    return decompress(Buffer.from(eventZstd)).toString("utf-8");
  } catch {
    return null;
  }
}

/**
 * Event bodies moved to cold storage. OpenClaw 11.x extracts inactive
 * transcripts (default: 30 days idle) into zstd JSONL archives under
 * `sessions/cold/` (or inline `archive_blob`) and clears the row bodies;
 * archive records of kind "event" carry the original row (`seq`, `event_json`).
 */
function readColdEvents(db: Db, agentRoot: string, sessionId: string): Map<number, string> {
  const out = new Map<number, string>();
  const decompress = (zlib as any).zstdDecompressSync;
  if (typeof decompress !== "function") return out;
  const load = (blob: Uint8Array | null, name: string | null): string | null => {
    let buf: Buffer | null = blob ? Buffer.from(blob) : null;
    if (!buf && name) {
      const p = path.join(agentRoot, "sessions", "cold", path.basename(name));
      try { buf = fs.readFileSync(p); } catch { buf = null; }
    }
    if (!buf) return null;
    try { return decompress(buf).toString("utf-8"); } catch { return null; }
  };
  const sources: Array<{ archive_name: string | null; archive_blob: Uint8Array | null }> = [];
  for (const sql of [
    "SELECT archive_name, archive_blob FROM session_transcript_cold_archives WHERE session_id = ? ORDER BY archived_at DESC",
    "SELECT archive_name, archive_blob FROM session_transcript_cold_archive_chunks WHERE session_id = ? ORDER BY chunk_index",
  ]) {
    try { sources.push(...db.prepare(sql).all(sessionId)); } catch { /* table absent */ }
  }
  for (const src of sources) {
    const text = load(src.archive_blob, src.archive_name);
    if (!text) continue;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec: any;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec?.kind !== "event" || !rec.row || typeof rec.row.seq !== "number" || out.has(rec.row.seq)) continue;
      let body: string | null = typeof rec.row.event_json === "string" ? rec.row.event_json : null;
      if (!body && typeof rec.row.event_zstd === "string") {
        body = decodeEvent(null, Buffer.from(rec.row.event_zstd, "base64"));
      }
      if (body) out.set(rec.row.seq, body);
    }
  }
  return out;
}

function readTranscriptFromDb(db: Db, agentRoot: string, sessionId: string): string {
  const rows = db.prepare(
    "SELECT seq, event_json, event_zstd FROM transcript_events WHERE session_id = ? ORDER BY seq"
  ).all(sessionId);
  let cold: Map<number, string> | null = null;
  const lines: string[] = [];
  for (const r of rows) {
    let line = decodeEvent(r.event_json, r.event_zstd);
    if (!line && r.event_json == null && r.event_zstd == null) {
      if (!cold) cold = readColdEvents(db, agentRoot, sessionId);
      line = cold.get(Number(r.seq)) ?? null;
    }
    if (line) lines.push(line.replace(/\r?\n/g, " "));
  }
  return lines.join("\n");
}

/**
 * One transcript, readable on demand.
 * `name` mirrors the old file name so callers can keep their filename filters:
 * in the file layout it is the real file name (including `.trajectory.jsonl`
 * etc.); in the SQLite layout it is `<sessionId>.jsonl`.
 */
export interface TranscriptSource {
  sessionId: string;
  name: string;
  mtimeMs: number;
  read(): string;
  readAsync(): Promise<string>;
}

/** All transcript sources of an agent (file layout: every `*.jsonl` in sessions/). */
export function listTranscriptSources(agentRoot: string): TranscriptSource[] {
  const sessionsDir = path.join(agentRoot, "sessions");
  if (sessionStorage(agentRoot) === "files") {
    let names: string[] = [];
    try { names = fs.readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl")); } catch { return []; }
    const out: TranscriptSource[] = [];
    for (const name of names) {
      const filePath = path.join(sessionsDir, name);
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(filePath).mtimeMs; } catch { continue; }
      out.push({
        sessionId: name.slice(0, -".jsonl".length),
        name,
        mtimeMs,
        read: () => fs.readFileSync(filePath, "utf-8"),
        readAsync: () => fs.promises.readFile(filePath, "utf-8"),
      });
    }
    return out;
  }
  const sessions = withDb(agentRoot, [] as Array<{ session_id: string; m: number }>, (db) =>
    db.prepare("SELECT session_id, MAX(created_at) AS m FROM transcript_events GROUP BY session_id").all());
  return sessions.map((s) => {
    const read = () => withDb(agentRoot, "", (db) => readTranscriptFromDb(db, agentRoot, s.session_id));
    return {
      sessionId: s.session_id,
      name: `${s.session_id}.jsonl`,
      mtimeMs: Number(s.m) || 0,
      read,
      readAsync: async () => read(),
    };
  });
}

/** Transcript text (jsonl) of one session, or null when it does not exist. */
export function readTranscript(agentRoot: string, sessionId: string): string | null {
  if (!sessionId) return null;
  if (sessionStorage(agentRoot) === "files") {
    const filePath = path.join(agentRoot, "sessions", `${sessionId}.jsonl`);
    try { return fs.readFileSync(filePath, "utf-8"); } catch { return null; }
  }
  const text = withDb(agentRoot, "", (db) => readTranscriptFromDb(db, agentRoot, sessionId));
  return text || null;
}

/**
 * Whether the agent has a session store at all: the `sessions/` directory on
 * 7.x, the session tables on 11.x. Lets callers keep their "no sessions dir"
 * early returns unchanged.
 */
export function hasSessionStore(agentRoot: string): boolean {
  if (sessionStorage(agentRoot) === "sqlite") return true;
  return fs.existsSync(path.join(agentRoot, "sessions"));
}

/** Whether a transcript exists for this session. */
export function transcriptExists(agentRoot: string, sessionId: string): boolean {
  if (!sessionId) return false;
  if (sessionStorage(agentRoot) === "files") {
    return fs.existsSync(path.join(agentRoot, "sessions", `${sessionId}.jsonl`));
  }
  return withDb(agentRoot, false, (db) =>
    !!db.prepare("SELECT 1 AS x FROM transcript_events WHERE session_id = ? LIMIT 1").get(sessionId));
}

/** Newest transcript activity (ms) of an agent; 0 when none. */
export function latestTranscriptMtime(agentRoot: string): number {
  if (sessionStorage(agentRoot) === "files") {
    let latest = 0;
    try {
      const sessionsDir = path.join(agentRoot, "sessions");
      for (const f of fs.readdirSync(sessionsDir)) {
        if (!f.endsWith(".jsonl") || f.includes(".deleted.")) continue;
        try {
          const m = fs.statSync(path.join(sessionsDir, f)).mtimeMs;
          if (m > latest) latest = m;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return latest;
  }
  return withDb(agentRoot, 0, (db) => Number(db.prepare("SELECT MAX(created_at) AS m FROM transcript_events").get()?.m) || 0);
}
