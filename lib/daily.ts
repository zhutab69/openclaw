// lib/daily.ts
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { getOpenClawInstances } from '@/lib/openclaw-paths';

export interface DailyItem {
  time: string;
  content: string;
  status: 'completed' | 'in-progress' | 'pending';
  agent?: string; // 来源实例名（多实例）
}

function parseMemoryMarkdown(content: string, instanceName: string): DailyItem[] {
  const items: DailyItem[] = [];
  const timeRe = /(\d{1,2}:\d{2}(?::\d{2})?)/;

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1) Checklist 格式：- [x] / - [ ]（兼容保留）
    const checkbox = line.match(/^-\s+\[([ xX])\]\s+(.+)/);
    if (checkbox) {
      const status = checkbox[1].toLowerCase() === 'x' ? 'completed' : 'pending';
      const text = checkbox[2];
      const tm = text.match(/\[([\d: -]+)\]/);
      const time = tm?.[1] || '';
      const contentText = text.replace(/\[[\d: -]+\]\s*/, '').trim();
      if (contentText) items.push({ time, content: contentText, status, agent: instanceName });
      continue;
    }

    // 2) memory_flush 格式：二/三级标题 "## HH:MM 标题" 或 "## Session Flush (HH:MM:SS)"
    //    跳过一级日期标题（"# 2026-06-17 记忆"）
    const heading = line.match(/^(#{2,3})\s+(.+)/);
    if (heading) {
      const headingText = heading[2].trim();
      const tm = headingText.match(timeRe);
      const time = tm ? tm[1] : '';
      // 去掉行首时间前缀（如 "09:10 标题" → "标题"）；时间不在行首则保留原文
      const contentText = headingText.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '').trim() || headingText;
      items.push({ time, content: contentText, status: 'completed', agent: instanceName });
      continue;
    }
  }
  return items;
}

/**
 * 聚合所有 OpenClaw 实例当天的 memory 清单（多实例）。
 * 每个实例的记忆在 <instance.path>/workspace/memory/{today}.md，按 agent(实例) 标注来源。
 */
export function getTodayItems(): DailyItem[] {
  const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
  const items: DailyItem[] = [];

  for (const instance of getOpenClawInstances()) {
    const dailyPath = join(instance.path, 'workspace', 'memory', `${today}.md`);
    if (!existsSync(dailyPath)) continue;
    try {
      const content = readFileSync(dailyPath, 'utf-8');
      items.push(...parseMemoryMarkdown(content, instance.name));
    } catch {
      // skip unreadable instance memory
    }
  }

  return items;
}
