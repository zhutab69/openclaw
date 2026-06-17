import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { getOpenClawInstances, OPENCLAW_HOME } from "@/lib/openclaw-paths";
import net from "net";

// Agent state thresholds
const AGENT_WORKING_THRESHOLD_MS = 2 * 60 * 1000      // 2 minutes - agent has recent assistant messages
const AGENT_ONLINE_THRESHOLD_MS = 10 * 60 * 1000      // 10 minutes - agent is online
const AGENT_OFFLINE_THRESHOLD_MS = 10 * 60 * 1000     // 10 minutes - agent is considered offline (统一为 10 分钟)
const FILE_SCAN_RECENT_MS = 5 * 60 * 1000             // 5 minutes - scan recently modified files
const FILE_SCAN_COUNT = 10                             // Number of recent files to scan
const FILE_SCAN_LINES = 30                             // Number of lines to scan per file

// 状态: working(2分钟内有assistant消息) / online(10分钟内) / offline(超过10分钟)
type AgentState = "working" | "online" | "idle" | "offline";

interface AgentStatus {
  agentId: string;
  instanceName: string;  // 新增：实例名称
  state: AgentState;
  lastActive: number | null;
}

// 从各 sub-agent 的 openclaw.json 动态读取端口配置
function readAgentPorts(): Record<string, number> {
  const ports: Record<string, number> = { "main": 18789 };
  
  // 1. 尝试从 agent-ports.json 读取（向后兼容）
  try {
    const portsPath = path.join(OPENCLAW_HOME, "agent-ports.json");
    if (fs.existsSync(portsPath)) {
      const content = fs.readFileSync(portsPath, "utf-8");
      return JSON.parse(content);
    }
  } catch {}
  
  // 2. 从主配置读取 agent 列表，再从各 sub-agent 配置读取端口
  try {
    const configPath = path.join(OPENCLAW_HOME, "openclaw.json");
    const raw = fs.readFileSync(configPath, "utf-8");
    const config = JSON.parse(raw);
    const agentList = config.agents?.list || [];
    const home = require("os").homedir();
    
    for (const agent of agentList) {
      const id = agent.id;
      if (id === "main") continue;
      const profileMap: Record<string,string> = (() => { try { return JSON.parse(require("fs").readFileSync(path.join(home, ".openclaw", "agent-profiles.json"), "utf-8")); } catch { return {}; } })();
      
      // 从 agent id 提取 profile 名称（去掉 -agent 后缀）
      const profile = (profileMap[id] || (id.endsWith("-agent") ? id.replace(/-agent$/, "") : id));
      const subConfigPath = path.join(home, `.openclaw-${profile}`, "openclaw.json");
      
      try {
        if (fs.existsSync(subConfigPath)) {
          const subRaw = fs.readFileSync(subConfigPath, "utf-8");
          const subConfig = JSON.parse(subRaw);
          const port = subConfig.gateway?.port;
          if (port) {
            ports[id] = port;
          }
        }
      } catch {}
    }
  } catch {}
  
  return ports;
}

// 检查端口是否在监听
async function checkPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const timeout = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 1000);

    socket.on("connect", () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve(true);
    });

    socket.on("error", () => {
      clearTimeout(timeout);
      resolve(false);
    });

    socket.connect(port, "127.0.0.1");
  });
}

function getAgentState(agentId: string, instanceName: string, agentsDir: string, agentPorts: Record<string, number>): AgentStatus {
  const sessionsDir = path.join(agentsDir, agentId, "sessions");
  const now = Date.now();
  let lastActive: number | null = null;
  let lastAssistantTs: number | null = null;

  // 首先检查端口是否在监听（快速判断 online 状态）
  const port = agentPorts[agentId];
  let isPortListening = false;
  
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
      .slice(0, FILE_SCAN_COUNT); // 检查最近的文件

    for (const file of files) {
      // 检查最近修改过的文件
      if (now - file.mtime > FILE_SCAN_RECENT_MS) continue;

      const content = fs.readFileSync(path.join(sessionsDir, file.name), "utf-8");
      const lines = content.trim().split("\n");
      // 从后往前扫描，找最近的活动
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - FILE_SCAN_LINES); i--) {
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
  
  // 如果有最近活跃时间，根据时间判断状态
  if (lastActive) {
    const diff = now - lastActive;
    // 如果最近有 assistant 消息或 tool 调用，算作 working
    if (lastAssistantTs && now - lastAssistantTs < AGENT_WORKING_THRESHOLD_MS) {
      state = "working";
    } else if (diff < AGENT_ONLINE_THRESHOLD_MS) {
      state = "online";
    }
    // 超过 10 分钟就是 offline（不再使用 idle 状态）
  }

  return { agentId, instanceName, state, lastActive };
}

// 状态优先级：working > online > idle > offline
const STATE_RANK: Record<AgentState, number> = { working: 3, online: 2, idle: 1, offline: 0 };

// 从所有实例的 openclaw.json 收集已配置的 agent id（唯一数据源，用于过滤 null 等垃圾目录）
function getConfiguredAgentIds(instances: ReturnType<typeof getOpenClawInstances>): Set<string> {
  const ids = new Set<string>();
  for (const inst of instances) {
    try {
      const cfg = JSON.parse(fs.readFileSync(inst.configPath, "utf-8"));
      const list = Array.isArray(cfg?.agents?.list) ? cfg.agents.list : [];
      for (const a of list) {
        if (a && typeof a.id === "string" && a.id) ids.add(a.id);
      }
    } catch {}
  }
  return ids;
}

export async function GET() {
  try {
    const instances = getOpenClawInstances();
    const agentPorts = readAgentPorts();
    const configuredIds = getConfiguredAgentIds(instances);

    // 首先检查所有端口状态（并行）
    const portChecks = new Map<string, boolean>();
    const portCheckPromises: Promise<void>[] = [];
    
    for (const [agentId, port] of Object.entries(agentPorts)) {
      portCheckPromises.push(
        checkPort(port).then(isListening => {
          portChecks.set(agentId, isListening);
        })
      );
    }
    
    await Promise.all(portCheckPromises);

    // 跨实例按 agentId 去重：同一 agent 可能在多个实例存在（如 main 在每个实例都有目录）
    const deduped = new Map<string, AgentStatus>();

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

      for (const agentId of agentIds) {
        // 仅保留已配置的 agent，过滤 null 等非法目录
        if (configuredIds.size > 0 && !configuredIds.has(agentId)) continue;

        const status = getAgentState(agentId, instance.name, agentsDir, agentPorts);
        
        // 如果端口在监听但状态是 offline，改为 online
        if (portChecks.get(agentId) && status.state === "offline") {
          status.state = "online";
          status.lastActive = Date.now();
        }

        // 去重合并：取状态更好的；同状态取 lastActive 更新的
        const existing = deduped.get(agentId);
        if (!existing) {
          deduped.set(agentId, status);
        } else {
          const newRank = STATE_RANK[status.state] ?? 0;
          const oldRank = STATE_RANK[existing.state] ?? 0;
          if (newRank > oldRank || (newRank === oldRank && (status.lastActive || 0) > (existing.lastActive || 0))) {
            deduped.set(agentId, status);
          }
        }
      }
    }

    return NextResponse.json({ statuses: Array.from(deduped.values()) });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
