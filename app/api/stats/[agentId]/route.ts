import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { findAgentInstance } from "@/lib/openclaw-paths";
import {
  ByDay,
  mergeDay,
  emptyDay,
  readLockedByDay,
  byDayToDailyStats,
  aggregateWeeklyMonthly,
} from "@/lib/openclaw-stats";

/**
 * 解析当前存在的 session 文件 → ByDay（逐日 token / 消息 / 响应时间）。
 * 历史（已删除文件）由 stats-daily.json 的 lockedByDay 提供，二者互斥合并。
 */
function parsePresentSessions(agentId: string, agentsDir: string): ByDay {
  const sessionsDir = path.join(agentsDir, agentId, "sessions");
  const byDay: ByDay = {};

  let files: string[];
  try {
    files = fs.readdirSync(sessionsDir).filter(f => f.endsWith(".jsonl") && !f.includes(".deleted.") && !f.includes(".trajectory."));
  } catch {
    return byDay;
  }

  for (const file of files) {
    const filePath = path.join(sessionsDir, file);
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch { continue; }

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

    // 响应时间：user → 下一个 stopReason=stop 的 assistant，区间 (0, 600000) ms
    let lastUserTs: string | null = null;
    for (const m of messages) {
      if (m.role === "user") {
        lastUserTs = m.ts;
      } else if (m.role === "assistant" && m.stopReason === "stop" && lastUserTs) {
        const diffMs = new Date(m.ts).getTime() - new Date(lastUserTs).getTime();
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

export async function GET(_req: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    const { agentId } = await params;

    // Find which instance contains this agent
    const instance = findAgentInstance(agentId);
    if (!instance) {
      return NextResponse.json({ error: `Agent ${agentId} not found in any OpenClaw instance` }, { status: 404 });
    }

    const agentDir = path.join(instance.agentsDir, agentId);

    // 合并：locked(已删历史) + 当前文件(实时)
    const combined: ByDay = {};
    const locked = readLockedByDay(agentDir);
    for (const [date, d] of Object.entries(locked)) mergeDay(combined, date, d);
    const present = parsePresentSessions(agentId, instance.agentsDir);
    for (const [date, d] of Object.entries(present)) mergeDay(combined, date, d);

    const daily = byDayToDailyStats(combined);
    const { weekly, monthly } = aggregateWeeklyMonthly(combined);

    return NextResponse.json({ agentId, daily, weekly, monthly });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
