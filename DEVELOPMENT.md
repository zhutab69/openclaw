# OpenClaw Bot Review - 开发文档

## 项目架构

OpenClaw Bot Review 是一个多 agent 监控和管理系统，用于监控和管理 OpenClaw 的主 agent 和所有 sub-agent。

### 核心原则

1. **动态配置**：所有 agent 信息（名称、端口、模型等）必须从配置文件动态读取
2. **无硬编码**：禁止硬编码 agent 列表、端口号、名称等信息
3. **扩展性**：支持任意数量的 main agent 和 sub-agent
4. **兼容性**：无论用户如何配置 agent，系统都应能自动适应

## 配置文件结构

### 主配置文件：`openclaw.json`

位置：`C:\Users\<username>\.openclaw\openclaw.json`

所有 agent 的配置都在这个文件中，包括 main agent 和所有 sub-agent：

```json
{
  "agents": {
    "defaults": {
      "model": { "primary": "...", "fallbacks": [...] }
    },
    "list": [
      {
        "id": "main",
        "name": "先知",
        "port": 18789,
        "workspace": "C:\\Users\\...\\workspace",
        "model": "kiro-gw/claude-sonnet-4.5",
        "identity": { "emoji": "🔮" },
        "subagents": { "allowAgents": [...] }
      },
      {
        "id": "writer-agent",
        "name": "文墨",
        "port": 3010,
        "workspace": "C:\\Users\\...\\workspaces\\writer-agent",
        "model": "kiro-gw/claude-sonnet-4.5",
        "identity": { "emoji": "✍️" },
        "subagents": { "allowAgents": [...] }
      }
      // ... 更多 sub-agent
    ]
  }
}
```

### 配置字段说明

- `id`：agent 唯一标识符（必需）
  - 格式：`<name>-agent`（例如：`writer-agent`、`coder-agent`）
  - main agent 使用 `main`
- `name`：agent 显示名称（可选，fallback 到 IDENTITY.md 或 id）
- `port`：agent 监听端口（可选，fallback 到主网关端口 18789）
- `workspace`：agent 工作目录（可选）
- `model`：agent 使用的模型（可选，fallback 到 defaults.model）
- `identity.emoji`：agent 图标（可选，fallback 到 IDENTITY.md 或 "🤖"）
- `subagents.allowAgents`：允许调用的 sub-agent 列表（可选）

**重要**：OpenClaw CLI 的 `--profile` 参数使用简短名称（去掉 `-agent` 后缀）：
- `writer-agent` → profile: `writer`
- `coder-agent` → profile: `coder`
- `info-agent` → profile: `info`
- `image-agent` → profile: `image`

## 配置读取优先级

### Agent 名称
1. `agent.name`（来自 openclaw.json）
2. IDENTITY.md 中的 `**Name:**` 字段
3. `agent.id`（默认值）

### Agent 图标
1. `agent.identity.emoji`（来自 openclaw.json）
2. IDENTITY.md 中的 `**Emoji:**` 字段
3. "🤖"（默认值）

### Agent 端口
1. `agent.port`（来自 openclaw.json）
2. 18789（主网关端口，默认值）

### Agent 模型
1. `agent.model`（来自 openclaw.json）
2. `agents.defaults.model.primary`（默认值）

## 代码规范

### ✅ 正确做法

```typescript
// 从配置文件读取端口
const port = agent.port || 18789;

// 从配置文件读取名称
const name = agent.name || agent.id;

// 动态遍历所有 agent：一律用兼容层，不要直接读 agents.list / agents.entries
import { getAgentList } from "@/lib/openclaw-compat";
getAgentList(config).forEach(agent => {
  // 处理每个 agent（每项都带 id，11.x 的 entries 也已补上）
});
```

> **配置结构随 OpenClaw 版本不同**：2026.8 起（当前生产 2026.11.12）agent 在 `agents.entries`
> （以 agentId 为 key 的对象），2026.7.x 及以前在 `agents.list`（数组）。会话在 11.x 存进每个
> agent 的 `openclaw-agent.sqlite`（含冷归档库），7.x 是 `sessions.json` + `*.jsonl`。
> `lib/openclaw-compat.ts` 同时支持两种结构（`getAgentList`、`getAgentEntry`、`readSessionIndex`、
> `listTranscriptSources`、`readTranscript` 等），SQLite 只读打开。新代码必须走这一层，回滚到旧版本时才不会坏。

### ❌ 错误做法

```typescript
// ❌ 硬编码端口映射
const agentPortMap = {
  "writer-agent": 3010,
  "coder-agent": 3020
};

// ❌ 硬编码 agent 列表
const agents = ["main", "writer-agent", "coder-agent"];

// ❌ 假设固定数量的 agent
if (agents.length === 5) { ... }
```

## 常见硬编码陷阱

### 1. 端口号硬编码
**问题**：在多个文件中重复定义端口映射
**解决**：统一从 `openclaw.json` 读取

### 2. Agent 列表硬编码
**问题**：假设固定的 agent 列表
**解决**：通过 `getAgentList(config)` 动态读取（兼容 `agents.entries` / `agents.list`）

### 3. Agent 名称硬编码
**问题**：在 UI 中硬编码显示名称
**解决**：使用配置中的 `name` 字段

### 4. 时间阈值硬编码
**问题**：在代码中使用魔法数字（如 `600000`）
**解决**：定义命名常量（如 `AGENT_OFFLINE_THRESHOLD_MS`）

## 添加新 Agent

### 步骤 1：修改 openclaw.json

OpenClaw 2026.8 及以后（当前生产 2026.11.12），写在 `agents.entries`，key 就是 agent id：

```json
{
  "agents": {
    "entries": {
      "new-agent": {
        "name": "新 Agent",
        "workspace": "C:\\Users\\...\\workspaces\\new-agent",
        "model": "kiro-gw/claude-sonnet-4.6",
        "identity": { "emoji": "🆕" }
      }
    }
  }
}
```

子 agent 的监听端口在各自 profile 配置 `~\.openclaw-<profile>\openclaw.json` 的 `gateway.port`。

OpenClaw 2026.7.x 及以前的写法（`agents.list` 数组）：

```json
{
  "agents": {
    "list": [
      // ... 现有 agent
      {
        "id": "new-agent",
        "name": "新 Agent",
        "port": 3050,
        "workspace": "C:\\Users\\...\\workspaces\\new-agent",
        "model": "kiro-gw/claude-sonnet-4.5",
        "identity": { "emoji": "🆕" }
      }
    ]
  }
}
```

### 步骤 2：创建 workspace 目录

```bash
mkdir C:\Users\<username>\.openclaw\workspaces\new-agent
```

### 步骤 3：（可选）创建 IDENTITY.md

```markdown
# IDENTITY.md - 新 Agent

- **Name:** 新 Agent
- **Role:** Agent 角色描述
- **Emoji:** 🆕
```

### 步骤 4：重启 OpenClaw

运行 `OpenClaw.ps1` 或 `StartOpenClaw.bat`，新 agent 会自动启动。

## Sub-Agent 和 Spawn Sub-Agent

### Sub-Agent
- 在 `openclaw.json` 的 `agents.entries`（11.x）/ `agents.list`（7.x）中定义
- 有独立的端口和配置
- 可以被其他 agent 调用

### Spawn Sub-Agent
- 运行时动态创建的 agent
- 继承父 agent 的配置
- 临时存在，任务完成后销毁

### 处理方式
```typescript
// 读取所有配置的 agent（包括 main 和 sub-agent），兼容 entries / list
const agents = getAgentList(config);

// 检测 spawn sub-agent（从活动日志）
const spawnedAgents = detectSpawnedAgents(activityLogs);

// 合并显示
const allAgents = [...agents, ...spawnedAgents];
```

## 文件编码规范

### 重要提示
修改 `dashboard-server.cjs` 和 `dashboard.html` 时：
- **必须使用 Python** 读写，保持 UTF-8 无 BOM 编码
- **禁止使用 PowerShell** 的 `Get-Content` + `Set-Content`，会导致中文乱码

```python
# 正确方式
with open(file_path, 'r', encoding='utf-8') as f:
    content = f.read()
# 修改 content ...
with open(file_path, 'w', encoding='utf-8') as f:
    f.write(content)
```

## 测试清单

添加或修改 agent 相关功能时，请确保测试：

- [ ] Bot Review 页面正确显示所有 agent
- [ ] Agent 名称显示正确（不是 agent ID）
- [ ] Agent 端口链接正确（点击能打开对应 agent 的聊天页面）
- [ ] Agent 状态正确（working/online/idle/offline）
- [ ] Agent 任务追踪正确显示
- [ ] Pixel Office 页面正确显示所有 agent
- [ ] Sessions 页面正确显示所有 agent 的会话
- [ ] 添加新 agent 后无需修改代码

## 相关文件

- `OpenClaw-bot-review/app/api/config/route.ts` - 配置读取 API
- `OpenClaw-bot-review/app/components/agent-card.tsx` - Agent 卡片组件
- `OpenClaw.ps1` - OpenClaw 启动脚本
- `C:\Users\<username>\.openclaw\openclaw.json` - 主配置文件
- `.kiro/steering/project-rules.md` - 项目开发规则

## 故障排查

### Agent 显示为 ID 而非名称
1. 检查 `openclaw.json` 中是否有 `name` 字段
2. 检查 `workspaces/<agent-id>/IDENTITY.md` 是否存在且格式正确
3. 重新构建 Bot Review：`npm run build`

### Agent 端口链接错误
1. 检查 `openclaw.json` 中是否有 `port` 字段
2. 检查 `OpenClaw.ps1` 是否从配置文件读取端口
3. 重启 OpenClaw 服务

### 新 Agent 未显示
1. 检查 `openclaw.json` 的 `agents.entries`（11.x）/ `agents.list`（7.x）中是否添加了新 agent
2. 检查 JSON 格式是否正确（使用 JSON 验证工具）
3. 重启 OpenClaw 服务
4. 刷新 Bot Review 页面

## 贡献指南

提交代码前，请确保：

1. 没有硬编码 agent 信息
2. 支持任意数量的 agent
3. 代码通过 TypeScript 编译
4. 测试了添加/删除 agent 的场景
5. 更新了相关文档
