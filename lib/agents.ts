// lib/agents.ts
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { getOpenClawInstances } from '@/lib/openclaw-paths';
import { getAgentList } from '@/lib/openclaw-compat';

export interface AgentStatus {
  id: string;
  name: string;
  emoji: string;
  status: 'working' | 'idle' | 'thinking' | 'waiting';
  mood: 'happy' | 'neutral' | 'busy' | 'tired' | 'thinking';
  currentTask: string;
  uptime: number;
  lastActive: string;
}

/**
 * 读取所有 OpenClaw 实例的 agent 列表（多实例）。
 * 数据源唯一为各实例 openclaw.json 的 agents.entries（11.x）或 agents.list（7.x），不硬编码。
 * 同名 agent 跨实例去重，名称/图标遵循 project-rules 2.3 优先级。
 */
export function getAgents(): AgentStatus[] {
  const byId = new Map<string, AgentStatus>();

  for (const instance of getOpenClawInstances()) {
    const configPath = instance.configPath;
    if (!existsSync(configPath)) continue;

    let config: any = {};
    try {
      config = JSON.parse(readFileSync(configPath, 'utf-8'));
    } catch {
      continue;
    }

    const list = getAgentList(config);
    for (const agent of list) {
      if (!agent || typeof agent.id !== 'string' || !agent.id) continue;
      if (byId.has(agent.id)) continue; // 已从更靠前的实例收录
      byId.set(agent.id, {
        id: agent.id,
        name: agent.name || agent.identity?.name || agent.id,
        emoji: agent.identity?.emoji || agent.emoji || '🤖',
        status: 'idle',
        mood: 'neutral',
        currentTask: '等待指令',
        uptime: 0,
        lastActive: new Date().toISOString(),
      });
    }
  }

  return Array.from(byId.values());
}
