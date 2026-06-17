import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { getOpenClawInstances } from "@/lib/openclaw-paths";
import {
  ByDay,
  mergeDay,
  emptyDay,
  readLockedByDayAsync,
  byDayToDailyStats,
  aggregateWeeklyMonthly,
} from "@/lib/openclaw-stats";

// 30秒内存缓存
let statsCache: { data: any; ts: number } | null = null;
const CACHE_TTL_MS = 30_000;

/** 解析当前存在的 session 文件 → ByDay（不含历史，历史由 lockedByDay 提供）。 */
async function parsePresentSessions(agentId: string, agentsDir: string): Promise<ByDay> {
  const sessionsDir = path.join(agentsDir, agentId, "sessions");
  const byDay: ByDay = {};

  let fileNames: string[];
  try {
    fileNames = (await fs.promises.readdir(sessionsDir)).filter(f => f.endsWith(".jsonl") && !f.includes(".deleted.") && !f.includes(".trajectory."));
  } catch { return byDay; }

  const fileContents = await Promise.all(fileNames.map(async (file) => {
    try { return await fs.promises.readFile(path.join(sessionsDir, file), "utf-8"); } catch { return null; }
  }));

  for (const content of fileContents) {
    if (!content) continue;

    const lines = content.trim().split("\n");
    const messages: { role: string; ts: string; stopReason?: string }[] = [];

    for (const line of lines) {
      let entry: any;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry.type !== "message") continue;
      const msg = entry.message;
      if (!msg || !entry.timestamp) continue;

      const ts = entry.timestamp;
      const date = ts.slice(0, 10);
      messages.push({ role: msg.role, ts, stopReason: msg.stopReason });

      if (msg.role === "assistant" && msg.usage) {
        const d = byDay[date] || (byDay[date] = emptyDay());
        d.input += msg.usage.input || 0;
        d.output += msg.usage.output || 0;
        d.messageCount += 1;
      }
    }

    let lastUserTs: string | null = null;
    for (const msg of messages) {
      if (msg.role === "user") {
        lastUserTs = msg.ts;
      } else if (msg.role === "assistant" && msg.stopReason === "stop" && lastUserTs) {
        const diffMs = new Date(msg.ts).getTime() - new Date(lastUserTs).getTime();
        if (diffMs > 0 && diffMs < 600000) {
          const date = lastUserTs.slice(0, 10);
          const d = byDay[date] || (byDay[date] = emptyDay());
          d.rtSum += diffMs;
          d.rtCount += 1;
        }
        lastUserTs = null;
      }
    }
  }
  return byDay;
}

export async function GET() {
  // 命中缓存直接返回
  if (statsCache && Date.now() - statsCache.ts < CACHE_TTL_MS) {
    return NextResponse.json(statsCache.data);
  }

  try {
    const instances = getOpenClawInstances();
    const combined: ByDay = {};

    // 遍历所有 OpenClaw 实例
    for (const instance of instances) {
      const agentsDir = instance.agentsDir;

      let agentIds: string[];
      try {
        agentIds = fs.readdirSync(agentsDir).filter(f => fs.statSync(path.join(agentsDir, f)).isDirectory());
      } catch {
        continue;
      }

      // 并行处理所有 agent：locked(历史) + present(实时)
      const perAgent = await Promise.all(agentIds.map(async (id) => {
        const agentDir = path.join(agentsDir, id);
        const [locked, present] = await Promise.all([
          readLockedByDayAsync(agentDir),
          parsePresentSessions(id, agentsDir),
        ]);
        const merged: ByDay = {};
        for (const [date, d] of Object.entries(locked)) mergeDay(merged, date, d);
        for (const [date, d] of Object.entries(present)) mergeDay(merged, date, d);
        return merged;
      }));

      for (const agentByDay of perAgent) {
        for (const [date, d] of Object.entries(agentByDay)) mergeDay(combined, date, d);
      }
    }

    const daily = byDayToDailyStats(combined);
    const { weekly, monthly } = aggregateWeeklyMonthly(combined);

    const data = { daily, weekly, monthly };
    statsCache = { data, ts: Date.now() };
    return NextResponse.json(data);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
