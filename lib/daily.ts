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
  for (const line of content.split('\n')) {
    // 匹配 - [x] 或 - [ ] 格式
    const match = line.match(/^-\s+\[([ x])\]\s+(.+)/);
    if (!match) continue;

    const status = match[1] === 'x' ? 'completed' : 'pending';
    const text = match[2];

    // 提取时间（如果存在）
    const timeMatch = text.match(/\[([\d: -]+)\]/);
    const time = timeMatch?.[1] || '';
    const contentText = text.replace(/\[[\d: -]+\]\s*/, '').trim();

    items.push({ time, content: contentText, status, agent: instanceName });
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
