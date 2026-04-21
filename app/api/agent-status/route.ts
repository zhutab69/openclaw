import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { getOpenClawInstances } from "@/lib/openclaw-paths";

// 状态: working(2分钟内有assistant消息) / online(10分钟内) / idle(24小时内) / offline(超过24小时)
type AgentState = "working" | "online" | "idle" | "offline";

interface AgentStatus {
  agentId: string;
  instanceName: string;  // 新增：实例名称
  state: AgentState;
  lastActive: number | null;
}

function getAgentState(agentId: string, instanceName: string, agentsDir: string): AgentStatus {
  const sessionsDir = path.join(agentsDir, agentId, "sessions");
  const now = Date.now();
  let lastActive: number | null = null;
  let lastAssistantTs: number | null = null;

  // 从 sessions.json 获取最近活跃时间
  try {
    const sessionsPath = path.join(sessionsDir, "sessions.json");
    const raw = fs.readFileSync(sessionsPath, "utf-8");
    const sessions = JSON.parse(raw);
    for (const val of Object.values(sessions)) {
      const ts = (val as any).updatedAt || 0;
      if (ts > (lastActive || 0)) lastActive = ts;
    }
  } catch {}

  // 扫描最近的 jsonl 文件，找最近的 assistant 消息时间
  // 改进：不仅检查 assistant 消息，也检查 tool 调用和 user 消息
  try {
    const files = fs.readdirSync(sessionsDir)
      .filter(f => f.endsWith(".jsonl") && !f.includes(".deleted."))
      .map(f => ({ name: f, mtime: fs.statSync(path.join(sessionsDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, 10); // 增加到 10 个文件以提高检测准确性

    for (const file of files) {
      // 改进：检查最近 5 分钟内修改过的文件（原来是 3 分钟）
      if (now - file.mtime > 5 * 60 * 1000) continue;

      const content = fs.readFileSync(path.join(sessionsDir, file.name), "utf-8");
      const lines = content.trim().split("\n");
      // 从后往前扫描，找最近的活动
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 30); i--) {
        try {
          const entry = JSON.parse(lines[i]);
          const timestamp = entry.timestamp ? new Date(entry.timestamp).getTime() : 0;
          
          if (timestamp > 0) {
            // 更新最近活跃时间
            if (timestamp > (lastActive || 0)) lastActive = timestamp;
            
            // 检查 assistant 消息
            if (entry.type === "message" && entry.message?.role === "assistant") {
              if (!lastAssistantTs || timestamp > lastAssistantTs) {
                lastAssistantTs = timestamp;
              }
            }
            
            // 新增：也检查 tool 调用（说明 agent 正在工作）
            if (entry.type === "message" && entry.message?.role === "assistant") {
              const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
              for (const block of blocks) {
                if (block?.type === "toolCall" || block?.type === "tool_use") {
                  // 有 tool 调用也算作工作状态
                  if (!lastAssistantTs || timestamp > lastAssistantTs) {
                    lastAssistantTs = timestamp;
                  }
                  break;
                }
              }
            }
          }
        } catch {}
      }
    }
  } catch {}

  let state: AgentState = "offline";
  if (lastActive) {
    const diff = now - lastActive;
    // 改进：如果 3 分钟内有 assistant 消息或 tool 调用，算作 working
    if (lastAssistantTs && now - lastAssistantTs < 3 * 60 * 1000) {
      state = "working";
    } else if (diff < 10 * 60 * 1000) {
      state = "online";
    } else if (diff < 24 * 60 * 60 * 1000) {
      state = "idle";
    }
  }

  return { agentId, instanceName, state, lastActive };
}

export async function GET() {
  try {
    const instances = getOpenClawInstances();
    const allStatuses: AgentStatus[] = [];

    // 遍历所有 OpenClaw 实例
    for (const instance of instances) {
      const agentsDir = instance.agentsDir;
      
      let agentIds: string[];
      try {
        agentIds = fs.readdirSync(agentsDir, { withFileTypes: true })
          .filter(d => d.isDirectory() && !d.name.startsWith("."))
          .map(d => d.name);
      } catch {
        continue; // Skip this instance if agents directory doesn't exist
      }

      const statuses = agentIds.map(id => getAgentState(id, instance.name, agentsDir));
      allStatuses.push(...statuses);
    }

    return NextResponse.json({ statuses: allStatuses });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
