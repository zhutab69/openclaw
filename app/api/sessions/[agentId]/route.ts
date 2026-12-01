import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { getAgentRoot } from "@/lib/openclaw-paths";
import { readSessionIndex, sessionStorage } from "@/lib/openclaw-compat";

export async function GET(_req: Request, { params }: { params: Promise<{ agentId: string }> }) {
  try {
    const { agentId } = await params;
    const agentRoot = getAgentRoot(agentId);
    
    if (!agentRoot) {
      return NextResponse.json(
        { error: `Agent ${agentId} not found in any OpenClaw instance` }, 
        { status: 404 }
      );
    }
    
    // 7.x: sessions/sessions.json；11.x: agent SQLite 的 session_nodes
    if (sessionStorage(agentRoot) === "files" && !fs.existsSync(path.join(agentRoot, "sessions", "sessions.json"))) {
      return NextResponse.json(
        { error: `Sessions file not found for agent ${agentId}` }, 
        { status: 404 }
      );
    }
    
    const sessions = readSessionIndex(agentRoot);

    const list = Object.entries(sessions).map(([key, val]: [string, any]) => {
      // 解析 session 类型
      let type = "unknown";
      let target = "";
      if (key.endsWith(":main")) {
        type = "main";
      } else if (key.includes(":feishu:direct:")) {
        type = "feishu-dm";
        target = key.split(":feishu:direct:")[1];
      } else if (key.includes(":feishu:group:")) {
        type = "feishu-group";
        target = key.split(":feishu:group:")[1];
      } else if (key.includes(":discord:direct:")) {
        type = "discord-dm";
        target = key.split(":discord:direct:")[1];
      } else if (key.includes(":discord:channel:")) {
        type = "discord-channel";
        target = key.split(":discord:channel:")[1];
      } else if (key.includes(":telegram:direct:")) {
        type = "telegram-dm";
        target = key.split(":telegram:direct:")[1];
      } else if (key.includes(":telegram:group:")) {
        type = "telegram-group";
        target = key.split(":telegram:group:")[1];
      } else if (key.includes(":whatsapp:direct:")) {
        type = "whatsapp-dm";
        target = key.split(":whatsapp:direct:")[1];
      } else if (key.includes(":whatsapp:group:")) {
        type = "whatsapp-group";
        target = key.split(":whatsapp:group:")[1];
      } else if (key.includes(":cron:")) {
        type = "cron";
        target = key.split(":cron:")[1];
      }

      return {
        key,
        type,
        target,
        sessionId: val.sessionId || null,
        updatedAt: val.updatedAt || 0,
        totalTokens: val.totalTokens || 0,
        contextTokens: val.contextTokens || 0,
        systemSent: val.systemSent || false,
      };
    });

    // 按最近活跃排序
    list.sort((a, b) => b.updatedAt - a.updatedAt);

    return NextResponse.json({ agentId, sessions: list });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
