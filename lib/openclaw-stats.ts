import fs from "fs";
import path from "path";

/**
 * Persistent daily-stats rollup (B3).
 *
 * sync_models.py 维护 `<agentDir>/stats-daily.json`：
 *   { lockedByDay: { "YYYY-MM-DD": DayAgg }, files: {...} }
 * lockedByDay 是"已被删除的 session 文件"的逐日统计（永久保留）。
 *
 * Bot Review 读取口径 = lockedByDay + 实时解析当前存在的 session 文件。
 * 两者文件集互斥（存在=实时解析，已删=locked），不会重复计数。
 */

export interface DayAgg {
  input: number;
  output: number;
  messageCount: number;
  rtSum: number;   // 响应时间总和(ms)
  rtCount: number; // 响应次数
}

export type ByDay = Record<string, DayAgg>;

export function emptyDay(): DayAgg {
  return { input: 0, output: 0, messageCount: 0, rtSum: 0, rtCount: 0 };
}

export function mergeDay(target: ByDay, date: string, src: Partial<DayAgg>): void {
  const d = target[date] || (target[date] = emptyDay());
  d.input += src.input || 0;
  d.output += src.output || 0;
  d.messageCount += src.messageCount || 0;
  d.rtSum += src.rtSum || 0;
  d.rtCount += src.rtCount || 0;
}

/** 读取某 agent 的 lockedByDay（stats-daily.json 与 sessions 目录同级）。找不到返回空。 */
export function readLockedByDay(agentDir: string): ByDay {
  const p = path.join(agentDir, "stats-daily.json");
  try {
    const raw = fs.readFileSync(p, "utf-8");
    const j = JSON.parse(raw);
    if (j && typeof j === "object" && j.lockedByDay && typeof j.lockedByDay === "object") {
      return j.lockedByDay as ByDay;
    }
  } catch {
    // no rollup yet
  }
  return {};
}

/** 异步版本（用于 stats-all 的并行读取）。 */
export async function readLockedByDayAsync(agentDir: string): Promise<ByDay> {
  const p = path.join(agentDir, "stats-daily.json");
  try {
    const raw = await fs.promises.readFile(p, "utf-8");
    const j = JSON.parse(raw);
    if (j && typeof j === "object" && j.lockedByDay && typeof j.lockedByDay === "object") {
      return j.lockedByDay as ByDay;
    }
  } catch {
    // no rollup yet
  }
  return {};
}

export interface DayStat {
  date: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  messageCount: number;
  avgResponseMs: number;
}

/** 将合并后的 ByDay 转为排序后的 DayStat[]（供前端图表使用）。 */
export function byDayToDailyStats(byDay: ByDay): DayStat[] {
  return Object.entries(byDay)
    .map(([date, d]) => ({
      date,
      inputTokens: d.input,
      outputTokens: d.output,
      totalTokens: d.input + d.output,
      messageCount: d.messageCount,
      avgResponseMs: d.rtCount > 0 ? Math.round(d.rtSum / d.rtCount) : 0,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** weekly / monthly 聚合（响应时间按消息数无法精确加权，这里用 rtSum/rtCount 精确加权）。 */
export function aggregateWeeklyMonthly(byDay: ByDay): { weekly: DayStat[]; monthly: DayStat[] } {
  const weekMap: ByDay = {};
  const monthMap: ByDay = {};

  for (const [date, d] of Object.entries(byDay)) {
    const dt = new Date(date + "T00:00:00Z");
    const day = dt.getUTCDay();
    const mondayOffset = day === 0 ? -6 : 1 - day;
    const monday = new Date(dt.getTime() + mondayOffset * 86400000);
    const weekKey = monday.toISOString().slice(0, 10);
    mergeDay(weekMap, weekKey, d);

    const monthKey = date.slice(0, 7);
    mergeDay(monthMap, monthKey, d);
  }

  return {
    weekly: byDayToDailyStats(weekMap),
    monthly: byDayToDailyStats(monthMap),
  };
}
