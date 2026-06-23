// lib/daily.ts
import { readFileSync, existsSync, readdirSync } from 'fs';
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

const DATED_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;

/**
 * 在某实例的 memory 目录中找出要展示的记忆文件：
 * 优先今天；没有今天就用最近的一个 YYYY-MM-DD.md（排除 archive/dream-log/procedures 等非日期文件）。
 */
function findMemoryFile(memoryDir: string, today: string): { path: string; date: string } | null {
  const todayPath = join(memoryDir, `${today}.md`);
  if (existsSync(todayPath)) return { path: todayPath, date: today };
  try {
    const dated = readdirSync(memoryDir)
      .map((f) => {
        const m = f.match(DATED_RE);
        return m ? m[1] : null;
      })
      .filter((d): d is string => Boolean(d))
      .sort();
    if (dated.length > 0) {
      const latest = dated[dated.length - 1];
      return { path: join(memoryDir, `${latest}.md`), date: latest };
    }
  } catch {
    // dir missing
  }
  return null;
}

/**
 * 聚合所有 OpenClaw 实例的当日记忆；今天没有则回退到最近一天的记忆文件。
 * 返回所用记忆的实际日期（date），供页面展示，避免"今天无记录"长期空白。
 */
export function getDailyReport(): { items: DailyItem[]; date: string } {
  const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
  const items: DailyItem[] = [];
  let resolvedDate = '';

  for (const instance of getOpenClawInstances()) {
    const memDir = join(instance.path, 'workspace', 'memory');
    const mf = findMemoryFile(memDir, today);
    if (!mf) continue;
    try {
      const content = readFileSync(mf.path, 'utf-8');
      items.push(...parseMemoryMarkdown(content, instance.name));
      if (mf.date > resolvedDate) resolvedDate = mf.date;
    } catch {
      // skip unreadable instance memory
    }
  }

  return { items, date: items.length > 0 ? resolvedDate || today : today };
}

// 向后兼容
export function getTodayItems(): DailyItem[] {
  return getDailyReport().items;
}
