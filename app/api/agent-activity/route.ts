import { NextResponse } from 'next/server'
import { promises as fs, existsSync } from 'fs'
import path from 'path'
import { parseJsonText } from '@/lib/json'
import { getOpenClawInstances } from '@/lib/openclaw-paths'
import { getAgentList, hasSessionStore, listTranscriptSources, readSessionIndex, readTranscript, sessionStorage } from '@/lib/openclaw-compat'

export const dynamic = 'force-dynamic'
export const revalidate = 0

// Time thresholds for session and activity tracking
const SESSION_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000  // 7 days
const MAX_PARENT_SESSIONS_TO_PARSE = 40
const ORPHAN_FALLBACK_WINDOW_MS = 15 * 60 * 1000     // 15 minutes
const SUBAGENT_MAX_ACTIVE_MS = 30 * 60 * 1000        // 30 minutes
const SUBAGENT_ACTIVITY_EVENT_LIMIT = 6
const SUBAGENT_ACTIVITY_TEXT_MAX_LEN = 80

// Agent state thresholds
const AGENT_WORKING_THRESHOLD_MS = 2 * 60 * 1000     // 2 minutes - agent is actively working
const AGENT_OFFLINE_THRESHOLD_MS = 10 * 60 * 1000    // 10 minutes - agent is considered offline
const CRON_RECENTLY_UPDATED_MS = 2 * 60 * 1000       // 2 minutes - cron job recently updated

type SessionsIndex = Record<string, { sessionId?: string; updatedAt?: number }>

type CronStoreJob = {
  id: string
  agentId?: string
  sessionKey?: string
  name?: string
  enabled?: boolean
  payload?: { kind?: string; message?: string; text?: string }
  state?: {
    nextRunAtMs?: number
    lastRunAtMs?: number
    lastDurationMs?: number
    lastStatus?: string
    lastError?: string
    consecutiveErrors?: number
  }
}

export interface SubagentActivityEvent {
  key: string
  text: string
  at: number
}

export interface SubagentInfo {
  toolId: string
  label: string
  sessionKey?: string
  childSessionKey?: string
  activityEvents?: SubagentActivityEvent[]
}

export interface CronJobInfo {
  key: string
  jobId: string
  label: string
  isRunning: boolean
  lastRunAt: number
  nextRunAt?: number
  durationMs?: number
  lastStatus: 'success' | 'running' | 'failed'
  lastSummary?: string
  consecutiveFailures: number
}

export interface AgentActivity {
  agentId: string
  instanceName: string  // 新增：实例名称
  name: string
  emoji: string
  state: 'idle' | 'working' | 'waiting' | 'online' | 'offline'
  currentTool?: string
  toolStatus?: string
  lastActive: number
  subagents?: SubagentInfo[]
  cronJobs?: CronJobInfo[]
}

type AgentConfigEntry = {
  id: string
  name?: string
  emoji?: string
  identity?: { emoji?: string }
}

// 从 IDENTITY.md 读取机器人名字
function readIdentityName(agentId: string, openclawDir: string, agentDir?: string, workspace?: string): string | null {
  const candidates = [
    agentDir ? path.join(agentDir, "IDENTITY.md") : null,
    workspace ? path.join(workspace, "IDENTITY.md") : null,
    path.join(openclawDir, `workspaces/${agentId}/IDENTITY.md`), // 正确的路径：workspaces (复数)
    path.join(openclawDir, `agents/${agentId}/agent/IDENTITY.md`),
    path.join(openclawDir, `workspace-${agentId}/IDENTITY.md`),
    // 只有 main agent 才 fallback 到默认 workspace
    agentId === "main" ? path.join(openclawDir, `workspace/IDENTITY.md`) : null,
  ].filter(Boolean) as string[];

  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const content = require('fs').readFileSync(p, "utf-8");
      const match = content.match(/\*\*Name:\*\*\s*(.+)/);
      if (match) {
        let name = match[1].trim();
        if (name && !name.startsWith("_") && !name.startsWith("(")) {
          // 提取中文名称，去掉括号中的拼音或英文
          // 例如："文墨 (WenMo)" -> "文墨"
          // 例如："先知 (XianZhi) / Oracle" -> "先知"
          const cleanName = name.split(/\s*[\(\/]/)[0].trim();
          return cleanName || name;
        }
      }
    } catch {}
  }
  return null;
}

async function loadAgentList(config: any, agentsDir: string, openclawDir: string): Promise<AgentConfigEntry[]> {
  const configured = getAgentList(config)
  
  // 如果有配置的 agent 列表，增强它们的名称信息
  if (configured.length > 0) {
    return configured.map((agent: any) => {
      // 优先使用配置中的 name，然后是 IDENTITY.md，最后是 id
      const identityName = readIdentityName(agent.id, openclawDir, agent.agentDir, agent.workspace);
      return {
        ...agent,
        name: agent.name || identityName || agent.id
      };
    });
  }

  try {
    if (!existsSync(agentsDir)) return []
    const dirs = await fs.readdir(agentsDir, { withFileTypes: true })
    return dirs
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => {
        const agentId = entry.name;
        const identityName = readIdentityName(agentId, openclawDir);
        return {
          id: agentId,
          name: identityName || agentId
        };
      })
  } catch {
    return []
  }
}

function isSubtaskDescription(desc: string): boolean {
  const d = desc.toLowerCase()
  return desc.startsWith('Subtask:') || desc.startsWith('子任务') || d.includes('subtask')
}

function isSpawnTool(name: string): boolean {
  return name === 'sessions_spawn' || name === 'session_spawn'
}

function pickSubagentLabel(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return 'Subtask'
  const args = raw as Record<string, unknown>
  if (typeof args.label === 'string' && args.label.trim()) return args.label.trim()
  if (typeof args.task === 'string' && args.task.trim()) return args.task.trim()
  if (typeof args.description === 'string' && args.description.trim()) return args.description.trim()
  return 'Subtask'
}

function extractCompletedSubagentLabel(text: string): string | null {
  if (!text) return null
  const patterns = [
    /A subagent task\s+"([^"]+)"\s+just completed/i,
    /A subagent task\s+'([^']+)'\s+just completed/i,
    /subagent task\s+"([^"]+)"\s+.*completed/i,
    /subagent task\s+'([^']+)'\s+.*completed/i,
    /子任务[“"]([^”"]+)[”"].{0,12}完成/,
  ]
  for (const p of patterns) {
    const m = text.match(p)
    if (m?.[1]?.trim()) return m[1].trim()
  }
  return null
}

function parseRecordTimestamp(record: unknown): number {
  if (!record || typeof record !== 'object') return 0
  const rec = record as Record<string, unknown>
  if (typeof rec.timestamp === 'string') {
    const t = Date.parse(rec.timestamp)
    if (Number.isFinite(t)) return t
  }
  if (typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp)) return rec.timestamp
  const msg = rec.message
  if (msg && typeof msg === 'object') {
    const m = msg as Record<string, unknown>
    if (typeof m.timestamp === 'string') {
      const t = Date.parse(m.timestamp)
      if (Number.isFinite(t)) return t
    }
    if (typeof m.timestamp === 'number' && Number.isFinite(m.timestamp)) return m.timestamp
  }
  return 0
}

function normalizeActivityText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return null
  return compact.length > SUBAGENT_ACTIVITY_TEXT_MAX_LEN
    ? `${compact.slice(0, SUBAGENT_ACTIVITY_TEXT_MAX_LEN - 1)}…`
    : compact
}

function normalizeCronLabel(raw: unknown, fallbackKey: string): string {
  if (typeof raw === 'string' && raw.trim()) {
    return raw.replace(/^Cron:\s*/i, '').trim() || fallbackKey
  }
  return fallbackKey
}

function truncateSummary(raw: string, maxLen = 120): string {
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return ''
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact
}

function resolveCronStorePath(config: any, openclawHome: string): string {
  const raw = typeof config?.cron?.store === 'string' ? config.cron.store.trim() : ''
  if (!raw) return path.join(openclawHome, 'cron', 'jobs.json')
  if (raw.startsWith('~')) return path.join(process.env.HOME || '', raw.slice(1))
  return path.resolve(raw)
}

async function loadCronJobs(config: any, openclawHome: string): Promise<CronStoreJob[]> {
  const storePath = resolveCronStorePath(config, openclawHome)
  if (!existsSync(storePath)) return []
  try {
    const raw = await fs.readFile(storePath, 'utf8')
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.jobs) ? parsed.jobs.filter(Boolean) : []
  } catch {
    return []
  }
}

function inferCronOwnerAgentId(job: CronStoreJob): string {
  if (typeof job.agentId === 'string' && job.agentId.trim()) return job.agentId.trim()
  if (typeof job.sessionKey === 'string' && job.sessionKey.startsWith('agent:')) {
    const parts = job.sessionKey.split(':')
    if (parts[1]?.trim()) return parts[1].trim()
  }
  return 'main'
}

function deriveCronSummaryFromJob(job: CronStoreJob): string | undefined {
  const lastError = typeof job.state?.lastError === 'string' ? truncateSummary(job.state.lastError) : ''
  if (lastError) return lastError
  const payloadText =
    typeof job.payload?.message === 'string'
      ? job.payload.message
      : typeof job.payload?.text === 'string'
        ? job.payload.text
        : ''
  return payloadText ? truncateSummary(payloadText) : undefined
}

function mapCronStatus(status: string | undefined): 'success' | 'running' | 'failed' {
  const normalized = (status || '').trim().toLowerCase()
  if (normalized === 'error' || normalized === 'failed') return 'failed'
  if (normalized === 'running') return 'running'
  return 'success'
}

function inferCronStatusFromTranscript(lines: string[], updatedAt: number): {
  isRunning: boolean
  lastStatus: 'success' | 'running' | 'failed'
  lastSummary?: string
  durationMs?: number
} {
  let lastAssistantText: string | undefined
  let lastAssistantError: string | undefined
  let lastToolError: string | undefined
  let lastToolText: string | undefined
  let sawTerminalAssistant = false
  let sawToolUseWithoutResult = false
  let firstAt = 0
  let lastAt = 0

  for (const line of lines) {
    let record: any
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const msg = record?.message
    if (!msg || typeof msg !== 'object') continue
    const at = parseRecordTimestamp(record)
    if (at > 0 && (firstAt === 0 || at < firstAt)) firstAt = at
    if (at > lastAt) lastAt = at

    if (record.type === 'message') {
      const role = typeof msg.role === 'string' ? msg.role : ''
      const blocks = Array.isArray(msg.content) ? msg.content : []

      if (role === 'assistant') {
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if ((b.type === 'toolCall' || b.type === 'tool_use') && typeof b.name === 'string') {
            sawToolUseWithoutResult = true
          }
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            lastAssistantText = truncateSummary(b.text)
          }
        }
        if (typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) {
          lastAssistantError = truncateSummary(msg.errorMessage)
        }
        const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : ''
        if (stopReason === 'stop' || stopReason === 'error') {
          sawTerminalAssistant = true
        }
      }

      if (role === 'toolResult') {
        const details = isPlainObject(msg.details) ? msg.details : null
        const status = typeof details?.status === 'string' ? details.status : ''
        if (status.toLowerCase() === 'error' || msg.isError === true) {
          const detailError =
            typeof details?.error === 'string' && details.error.trim()
              ? details.error
              : typeof details?.aggregated === 'string' && details.aggregated.trim()
                ? details.aggregated
                : ''
          if (detailError) lastToolError = truncateSummary(detailError)
        } else {
          const detailText =
            typeof details?.aggregated === 'string' && details.aggregated.trim()
              ? details.aggregated
              : Array.isArray(msg.content)
                ? msg.content
                    .map((block: any) => (block?.type === 'text' && typeof block.text === 'string') ? block.text : '')
                    .join(' ')
                : ''
          if (detailText.trim()) lastToolText = truncateSummary(detailText)
        }
        sawToolUseWithoutResult = false
      }
    }
  }

  if (lastAssistantError || lastToolError) {
    return {
      isRunning: false,
      lastStatus: 'failed',
      lastSummary: lastAssistantError || lastToolError,
      durationMs: firstAt > 0 && lastAt >= firstAt ? lastAt - firstAt : undefined,
    }
  }

  if (sawTerminalAssistant && lastAssistantText) {
    return {
      isRunning: false,
      lastStatus: 'success',
      lastSummary: lastAssistantText,
      durationMs: firstAt > 0 && lastAt >= firstAt ? lastAt - firstAt : undefined,
    }
  }

  const recentlyUpdated = updatedAt > 0 && Date.now() - updatedAt <= CRON_RECENTLY_UPDATED_MS
  if (sawToolUseWithoutResult || recentlyUpdated) {
    return {
      isRunning: true,
      lastStatus: 'running',
      lastSummary: lastAssistantText || lastToolText,
      durationMs: firstAt > 0 ? Math.max(0, Date.now() - firstAt) : undefined,
    }
  }

  return {
    isRunning: false,
    lastStatus: lastToolText ? 'success' : 'running',
    lastSummary: lastAssistantText || lastToolText,
    durationMs: firstAt > 0 && lastAt >= firstAt ? lastAt - firstAt : undefined,
  }
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractChildSessionKeyFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const data = payload as Record<string, unknown>
  const direct = data.childSessionKey
  if (typeof direct === 'string' && direct.includes(':subagent:')) return direct

  const details = data.details
  if (details && typeof details === 'object') {
    const fromDetails = (details as Record<string, unknown>).childSessionKey
    if (typeof fromDetails === 'string' && fromDetails.includes(':subagent:')) return fromDetails
  }
  return null
}

function extractChildSessionKeyFromText(rawText: unknown): string | null {
  if (typeof rawText !== 'string' || !rawText.trim()) return null
  try {
    const parsed = JSON.parse(rawText)
    return extractChildSessionKeyFromPayload(parsed)
  } catch {
    const match = rawText.match(/agent:[^:\s]+:subagent:[a-f0-9-]+/i)
    return match ? match[0] : null
  }
}

function extractChildSessionKeyFromToolResultMessage(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null
  const msg = message as Record<string, unknown>
  const fromPayload = extractChildSessionKeyFromPayload(msg)
  if (fromPayload) return fromPayload

  const content = msg.content
  if (!Array.isArray(content)) return null
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const text = (block as Record<string, unknown>).text
    const fromText = extractChildSessionKeyFromText(text)
    if (fromText) return fromText
  }
  return null
}

function getSubagentSessionIdFromKey(sessionKey: string): string | null {
  const idx = sessionKey.indexOf(':subagent:')
  if (idx < 0) return null
  const sessionId = sessionKey.slice(idx + ':subagent:'.length).trim()
  return sessionId || null
}

function resolveSubagentSessionId(
  childSessionKey: string,
  sessionsIndex?: SessionsIndex,
): string | null {
  const fromIndex = sessionsIndex?.[childSessionKey]?.sessionId
  if (typeof fromIndex === 'string' && fromIndex.trim()) return fromIndex.trim()
  return getSubagentSessionIdFromKey(childSessionKey)
}

async function parseSubagentActivityEvents(
  agentSessionsDir: string,
  childSessionKey: string,
  sessionsIndex?: SessionsIndex,
): Promise<SubagentActivityEvent[]> {
  const sessionId = resolveSubagentSessionId(childSessionKey, sessionsIndex)
  if (!sessionId) return []
  
  // 先在当前实例中查找（7.x: sessions/<id>.jsonl；11.x: agent SQLite）
  let transcript = readTranscript(path.dirname(agentSessionsDir), sessionId)
  
  // 如果当前实例没有，跨实例查找（独立 profile 模式下 session 在各自实例中）
  if (transcript == null) {
    // 从 childSessionKey 提取 agentId（格式: agent:<agentId>:subagent:<sessionId>）
    const agentIdMatch = childSessionKey.match(/^agent:([^:]+):/)
    if (agentIdMatch) {
      const targetAgentId = agentIdMatch[1]
      const profile = targetAgentId.endsWith('-agent') ? targetAgentId.replace(/-agent$/, '') : targetAgentId
      const home = require('os').homedir()
      
      // 在目标 agent 的独立实例中查找
      const crossInstanceRoots = [
        path.join(home, `.openclaw-${profile}`, 'agents', targetAgentId),
        path.join(home, `.openclaw-${profile}`, 'agents', 'main'),
        path.join(home, '.openclaw', 'agents', targetAgentId),
      ]
      
      for (const root of crossInstanceRoots) {
        transcript = readTranscript(root, sessionId)
        if (transcript != null) break
      }
    }
  }
  
  if (transcript == null) return []

  try {
    const content = transcript
    const lines = content.split('\n').filter(l => l.trim())
    const events: SubagentActivityEvent[] = []
    for (let i = 0; i < lines.length; i++) {
      let record: any
      try {
        record = JSON.parse(lines[i])
      } catch {
        continue
      }
      if (record?.type !== 'message' || !record?.message) continue
      const at = parseRecordTimestamp(record)
      const msg = record.message
      const role = typeof msg.role === 'string' ? msg.role : ''
      const blocks = Array.isArray(msg.content) ? msg.content : []
      if (role === 'assistant') {
        for (let bi = 0; bi < blocks.length; bi++) {
          const block = blocks[bi]
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>

          if ((b.type === 'toolCall' || b.type === 'tool_use') && typeof b.name === 'string' && b.name) {
            events.push({
              key: `${record.id || i}:tool:${b.id || bi}`,
              text: `tool: ${b.name}`,
              at,
            })
            continue
          }

          if (b.type === 'text') {
            const normalized = normalizeActivityText(b.text)
            if (!normalized) continue
            events.push({
              key: `${record.id || i}:msg:${bi}`,
              text: normalized,
              at,
            })
          }
        }
        continue
      }

      if (role === 'toolResult') {
        const toolName = typeof msg.toolName === 'string' ? msg.toolName.trim() : ''
        const details = (msg.details && typeof msg.details === 'object')
          ? (msg.details as Record<string, unknown>)
          : null
        const status = typeof details?.status === 'string' ? details.status : ''
        if (toolName) {
          const statusTail = status ? ` (${status})` : ''
          events.push({
            key: `${record.id || i}:result:${msg.toolCallId || ''}`,
            text: `result: ${toolName}${statusTail}`,
            at,
          })
        }
        for (let bi = 0; bi < blocks.length; bi++) {
          const block = blocks[bi]
          if (!block || typeof block !== 'object') continue
          const normalized = normalizeActivityText((block as Record<string, unknown>).text)
          if (!normalized) continue
          events.push({
            key: `${record.id || i}:result-text:${bi}`,
            text: normalized,
            at,
          })
        }
        continue
      }

      if (role === 'user') {
        for (let bi = 0; bi < blocks.length; bi++) {
          const block = blocks[bi]
          if (!block || typeof block !== 'object') continue
          const normalized = normalizeActivityText((block as Record<string, unknown>).text)
          if (!normalized) continue
          events.push({
            key: `${record.id || i}:user:${bi}`,
            text: `task: ${normalized}`,
            at,
          })
        }
      }
    }

    events.sort((a, b) => a.at - b.at)
    const deduped: SubagentActivityEvent[] = []
    const recentTextAt = new Map<string, number>()
    for (const event of events) {
      const lastAt = recentTextAt.get(event.text)
      // Skip near-duplicate text emitted within 1.5s from the same subagent timeline.
      if (typeof lastAt === 'number' && Math.abs(event.at - lastAt) <= 1500) continue
      recentTextAt.set(event.text, event.at)
      deduped.push(event)
    }
    return deduped.slice(-SUBAGENT_ACTIVITY_EVENT_LIMIT)
  } catch {
    return []
  }
}

async function parseSubagentsFromSessionFile(
  agentSessionsDir: string,
  readContent: () => Promise<string>,
  sessionKey: string,
  sessionsIndex?: SessionsIndex,
): Promise<SubagentInfo[]> {
  const subagents: SubagentInfo[] = []
  try {
    const content = await readContent()
    const lines = content.split('\n').filter(l => l.trim())

    const activeSubtasks = new Map<string, { label: string; at: number; childSessionKey?: string }>()
    const spawnToolIds = new Set<string>()

    for (const line of lines) {
      try {
        const record = JSON.parse(line)
        const eventAt = parseRecordTimestamp(record)

        // Legacy format
        if (record.type === 'assistant' && record.message?.content) {
          const blocks = Array.isArray(record.message.content) ? record.message.content : []
          for (const block of blocks) {
            if (block.type !== 'tool_use' || typeof block.id !== 'string' || !block.id) continue
            if (typeof block.name === 'string' && isSpawnTool(block.name)) {
              activeSubtasks.set(block.id, { label: pickSubagentLabel(block.input), at: eventAt })
              spawnToolIds.add(block.id)
              continue
            }
            if (typeof block.input?.description === 'string' && isSubtaskDescription(block.input.description)) {
              activeSubtasks.set(block.id, { label: block.input.description, at: eventAt })
            }
          }
        }
        if (record.type === 'user' && record.message?.content) {
          const blocks = Array.isArray(record.message.content) ? record.message.content : []
          for (const block of blocks) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              if (spawnToolIds.has(block.tool_use_id)) {
                const childSessionKey = extractChildSessionKeyFromToolResultMessage(block)
                if (childSessionKey && activeSubtasks.has(block.tool_use_id)) {
                  const prev = activeSubtasks.get(block.tool_use_id)!
                  activeSubtasks.set(block.tool_use_id, { ...prev, childSessionKey })
                }
                continue
              }
              activeSubtasks.delete(block.tool_use_id)
            }
          }
        }

        // New format
        if (record.type === 'message' && record.message) {
          const msg = record.message
          const role = typeof msg.role === 'string' ? msg.role : ''
          const blocks = Array.isArray(msg.content) ? msg.content : []
          if (role === 'assistant') {
            for (const block of blocks) {
              if (block?.type === 'toolCall' && typeof block.id === 'string' && block.id) {
                if (typeof block.name === 'string' && isSpawnTool(block.name)) {
                  activeSubtasks.set(block.id, { label: pickSubagentLabel(block.arguments), at: eventAt })
                  spawnToolIds.add(block.id)
                } else if (typeof block.arguments?.description === 'string' && isSubtaskDescription(block.arguments.description)) {
                  activeSubtasks.set(block.id, { label: block.arguments.description, at: eventAt })
                }
              } else if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.input?.description === 'string') {
                if (isSubtaskDescription(block.input.description)) activeSubtasks.set(block.id, { label: block.input.description, at: eventAt })
              }
            }
          } else if (role === 'toolResult') {
            const toolCallId = typeof msg.toolCallId === 'string' ? msg.toolCallId : ''
            const toolName = typeof msg.toolName === 'string' ? msg.toolName : ''
            if (toolCallId && spawnToolIds.has(toolCallId)) {
              const childSessionKey = extractChildSessionKeyFromToolResultMessage(msg)
              if (childSessionKey && activeSubtasks.has(toolCallId)) {
                const prev = activeSubtasks.get(toolCallId)!
                activeSubtasks.set(toolCallId, { ...prev, childSessionKey })
              }
              continue
            }
            if (toolCallId && !isSpawnTool(toolName) && !spawnToolIds.has(toolCallId)) {
              activeSubtasks.delete(toolCallId)
            }
          } else if (role === 'user') {
            const text = blocks
              .map((b: { type?: string; text?: string }) => (b?.type === 'text' && typeof b.text === 'string') ? b.text : '')
              .join('\n')
            const completedLabel = extractCompletedSubagentLabel(text)
            if (completedLabel) {
              for (const [id, state] of activeSubtasks.entries()) {
                if (state.label === completedLabel || state.label.includes(completedLabel) || completedLabel.includes(state.label)) {
                  activeSubtasks.delete(id)
                  break
                }
              }
            }
          }
        }
      } catch {
        // Skip bad line
      }
    }

    const now = Date.now()
    for (const [toolId, state] of activeSubtasks.entries()) {
      if (state.at > 0 && now - state.at > SUBAGENT_MAX_ACTIVE_MS) continue
      const label = state.label
      let activityEvents: SubagentActivityEvent[] | undefined
      if (state.childSessionKey) {
        activityEvents = await parseSubagentActivityEvents(agentSessionsDir, state.childSessionKey, sessionsIndex)
      }
      subagents.push({
        toolId,
        label,
        sessionKey,
        childSessionKey: state.childSessionKey,
        activityEvents: activityEvents && activityEvents.length > 0 ? activityEvents : undefined,
      })
    }
  } catch {
    // Ignore parse errors
  }
  return subagents
}

/** Parse subagents from all parent sessions (main/direct/group/openai/cron etc.), grouped by session */
async function parseSubagents(agentSessionsDir: string, agentId: string): Promise<SubagentInfo[]> {
  const allSubagents: SubagentInfo[] = []
  try {
    const cutoff = Date.now() - SESSION_LOOKBACK_MS
    const sessionFiles: Array<{ sessionKey: string; filePath: string; updatedAt: number; read: () => Promise<string> }> = []
    const knownFilePaths = new Set<string>()
    const subagentSessionIds = new Set<string>()
    let sessionsIndex: SessionsIndex = {}
    // 7.x: sessions.json + sessions/*.jsonl；11.x: agent SQLite（transcript 以 jsonl 文本返回）
    const agentRoot = path.dirname(agentSessionsDir)
    const sources = new Map(listTranscriptSources(agentRoot).map((s) => [s.sessionId, s]))
    const sessionsIndexPath = path.join(agentSessionsDir, 'sessions.json')
    if (sessionStorage(agentRoot) === 'sqlite' || existsSync(sessionsIndexPath)) {
      try {
        sessionsIndex = readSessionIndex(agentRoot) as SessionsIndex
        for (const [sessionKey, meta] of Object.entries(sessionsIndex)) {
          if (!meta || typeof meta.sessionId !== 'string' || !meta.sessionId) continue
          if (sessionKey.includes(':subagent:')) {
            subagentSessionIds.add(meta.sessionId)
            continue
          }
          const filePath = path.join(agentSessionsDir, `${meta.sessionId}.jsonl`)
          const source = sources.get(meta.sessionId)
          if (!source) continue
          let updatedAt = 0
          if (typeof meta.updatedAt === 'number' && meta.updatedAt > 0) {
            updatedAt = meta.updatedAt
          } else {
            updatedAt = source.mtimeMs || 0
          }
          if (updatedAt > 0 && updatedAt < cutoff) continue
          sessionFiles.push({ sessionKey, filePath, updatedAt, read: source.readAsync })
          knownFilePaths.add(filePath)
        }
      } catch {
        // Ignore index parse errors
      }
    }

    // Fallback: include recent parent session files that are missing in sessions.json mapping.
    try {
      const orphanCutoff = Date.now() - ORPHAN_FALLBACK_WINDOW_MS
      for (const source of sources.values()) {
        const file = source.name
        if (!file.endsWith('.jsonl')) continue
        if (file.startsWith('probe-')) continue
        const filePath = path.join(agentSessionsDir, file)
        if (knownFilePaths.has(filePath)) continue
        const sessionId = file.slice(0, -'.jsonl'.length)
        if (subagentSessionIds.has(sessionId)) continue
        if (source.mtimeMs < orphanCutoff) continue
        if (source.mtimeMs < cutoff) continue
        sessionFiles.push({
          sessionKey: `agent:${agentId}:orphan:${sessionId}`,
          filePath,
          updatedAt: source.mtimeMs,
          read: source.readAsync,
        })
      }
    } catch {
      // Ignore fallback scan errors
    }

    sessionFiles.sort((a, b) => b.updatedAt - a.updatedAt)
    const candidates = sessionFiles.slice(0, MAX_PARENT_SESSIONS_TO_PARSE)
    const nested = await Promise.all(candidates.map((s) => parseSubagentsFromSessionFile(agentSessionsDir, s.read, s.sessionKey, sessionsIndex)))
    const dedupe = new Set<string>()
    for (const list of nested) {
      for (const sub of list) {
        const key = `${sub.sessionKey || ''}::${sub.toolId}`
        if (dedupe.has(key)) continue
        dedupe.add(key)
        allSubagents.push(sub)
      }
    }
  } catch {
    // Ignore parse errors
  }
  return allSubagents
}

/**
 * 新增函数：检测 agent 自身的直接任务（非通过 spawn 创建的任务）
 * 扫描最近的 session 文件，查找不是 subagent session 的活动
 */
const DIRECT_TASK_WINDOW_MS = 30 * 60 * 1000

async function parseDirectTasks(
  agentSessionsDir: string,
  agentId: string
): Promise<SubagentInfo[]> {
  const directTasks: SubagentInfo[] = []
  
  try {
    const agentRoot = path.dirname(agentSessionsDir)
    const sessionsIndex: SessionsIndex = readSessionIndex(agentRoot) as SessionsIndex
    
    const now = Date.now()
    const cutoff = now - DIRECT_TASK_WINDOW_MS
    
    // 查找最近活跃的非 subagent sessions
    const recentSessions: Array<{ sessionKey: string; sessionId: string; updatedAt: number }> = []
    
    for (const [sessionKey, meta] of Object.entries(sessionsIndex)) {
      if (!meta || typeof meta.sessionId !== 'string') continue
      
      // 跳过 subagent sessions（这些是被 spawn 的）
      if (sessionKey.includes(':subagent:')) continue
      
      // 跳过 cron sessions（这些由 cron 管理）
      if (sessionKey.includes(':cron:')) continue
      
      const updatedAt = typeof meta.updatedAt === 'number' ? meta.updatedAt : 0
      
      // 只看最近 30 分钟内活跃的 sessions
      if (updatedAt > 0 && updatedAt >= cutoff) {
        recentSessions.push({
          sessionKey,
          sessionId: meta.sessionId,
          updatedAt
        })
      }
    }
    
    // 按更新时间排序，最新的在前
    recentSessions.sort((a, b) => b.updatedAt - a.updatedAt)
    
    // 检查最近的几个 sessions
    for (const session of recentSessions.slice(0, 5)) {
      const transcript = readTranscript(agentRoot, session.sessionId)
      if (transcript == null) continue
      
      try {
        const content = transcript
        const lines = content.split('\n').filter(l => l.trim())
        
        // 检查是否有最近的活动（assistant 消息或 tool 调用）
        let hasRecentActivity = false
        let lastActivityAt = 0
        let taskLabel = ''
        let firstUserMessage = ''
        const activityEvents: SubagentActivityEvent[] = []
        
        // 从后往前扫描最近的消息
        for (let i = lines.length - 1; i >= Math.max(0, lines.length - 50); i--) {
          try {
            const record = JSON.parse(lines[i])
            const at = parseRecordTimestamp(record)
            
            if (at > 0 && at >= cutoff) {
              hasRecentActivity = true
              if (at > lastActivityAt) lastActivityAt = at
              
              // 提取任务信息
              if (record.type === 'message' && record.message) {
                const msg = record.message
                const role = typeof msg.role === 'string' ? msg.role : ''
                const blocks = Array.isArray(msg.content) ? msg.content : []
                
                // 从 user 消息提取任务描述（记录第一个遇到的，因为是从后往前扫描）
                if (role === 'user') {
                  for (const block of blocks) {
                    if (block?.type === 'text' && typeof block.text === 'string') {
                      const normalized = normalizeActivityText(block.text)
                      if (normalized && !firstUserMessage) {
                        firstUserMessage = normalized
                      }
                    }
                  }
                }
                
                // 收集活动事件
                if (role === 'assistant') {
                  for (const block of blocks) {
                    if (!block || typeof block !== 'object') continue
                    const b = block as Record<string, unknown>
                    
                    if ((b.type === 'toolCall' || b.type === 'tool_use') && typeof b.name === 'string') {
                      activityEvents.push({
                        key: `${record.id || i}:tool:${b.id || ''}`,
                        text: `🔧 ${b.name}`,
                        at
                      })
                    } else if (b.type === 'text') {
                      const normalized = normalizeActivityText(b.text)
                      if (normalized) {
                        activityEvents.push({
                          key: `${record.id || i}:msg`,
                          text: normalized,
                          at
                        })
                      }
                    }
                  }
                } else if (role === 'toolResult') {
                  const toolName = typeof msg.toolName === 'string' ? msg.toolName.trim() : ''
                  const details = isPlainObject(msg.details) ? msg.details : null
                  const status = typeof details?.status === 'string' ? details.status : ''
                  
                  if (toolName) {
                    const statusEmoji = status.toLowerCase() === 'error' ? '❌' : '✅'
                    activityEvents.push({
                      key: `${record.id || i}:result`,
                      text: `${statusEmoji} ${toolName}`,
                      at
                    })
                  }
                }
              }
            }
          } catch {}
        }
        
        if (hasRecentActivity) {
          // 去重并限制数量，按时间正序（最旧的在前，最新的在后）
          activityEvents.sort((a, b) => a.at - b.at)
          const seen = new Set<string>()
          const uniqueEvents: SubagentActivityEvent[] = []
          
          for (const event of activityEvents) {
            if (!seen.has(event.text) && uniqueEvents.length < SUBAGENT_ACTIVITY_EVENT_LIMIT) {
              seen.add(event.text)
              uniqueEvents.push(event)
            }
          }
          
          // 任务标签优先级：firstUserMessage > 最新活动事件 > 默认
          const finalLabel = firstUserMessage || (uniqueEvents.length > 0 ? uniqueEvents[uniqueEvents.length - 1].text : 'Active Task')
          
          directTasks.push({
            toolId: `direct:${session.sessionId}`,
            label: finalLabel,
            sessionKey: session.sessionKey,
            activityEvents: uniqueEvents.length > 0 ? uniqueEvents : undefined
          })
        }
      } catch {}
    }
  } catch {}
  
  return directTasks
}

/**
 * 改进的函数：同时检测 spawn 任务和直接任务
 */
async function parseSubagentsEnhanced(agentSessionsDir: string, agentId: string): Promise<SubagentInfo[]> {
  // 1. 获取通过 spawn 创建的子任务（原有逻辑）
  const spawnedSubagents = await parseSubagents(agentSessionsDir, agentId)
  
  // 2. 获取直接执行的任务（新增逻辑）
  const directTasks = await parseDirectTasks(agentSessionsDir, agentId)
  
  // 3. 合并结果，spawn 的任务优先
  const allTasks = [...spawnedSubagents, ...directTasks]
  
  // 4. 去重（如果同一个 session 既有 spawn 又有直接任务，保留 spawn 的）
  const dedupe = new Map<string, SubagentInfo>()
  for (const task of allTasks) {
    const key = task.sessionKey || task.toolId
    if (!dedupe.has(key)) {
      dedupe.set(key, task)
    }
  }
  
  return Array.from(dedupe.values())
}

async function parseCronJobs(agentSessionsDir: string, cronJobsForAgent: CronStoreJob[]): Promise<CronJobInfo[]> {
  if (cronJobsForAgent.length === 0) return []

  const agentRoot = path.dirname(agentSessionsDir)
  const sessionsIndex = readSessionIndex(agentRoot) as Record<string, any>

  const cronJobs: CronJobInfo[] = []

  for (const job of cronJobsForAgent) {
    const entries = Object.entries(sessionsIndex)
      .filter(([sessionKey, meta]) => sessionKey.includes(`:cron:${job.id}`) && meta && typeof (meta as any).sessionId === 'string')
      .map(([sessionKey, meta]) => ({
        sessionKey,
        sessionId: (meta as any).sessionId as string,
        updatedAt: typeof (meta as any).updatedAt === 'number' ? (meta as any).updatedAt : 0,
        label: typeof (meta as any).label === 'string' ? (meta as any).label : undefined,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)

    const latest = entries[0]
    let transcriptStatus: ReturnType<typeof inferCronStatusFromTranscript> | null = null

    if (latest) {
      const transcript = readTranscript(agentRoot, latest.sessionId)
      if (transcript != null) {
        transcriptStatus = inferCronStatusFromTranscript(transcript.split('\n').filter((line) => line.trim()), latest.updatedAt)
      }
    }

    const fallbackLabel = latest?.sessionKey?.split(':cron:')[1] || job.id
    const state = job.state || {}
    cronJobs.push({
      key: latest?.sessionKey?.includes(':run:') ? latest.sessionKey.split(':run:')[0] : latest?.sessionKey || `agent:${inferCronOwnerAgentId(job)}:cron:${job.id}`,
      jobId: job.id,
      label: normalizeCronLabel(job.name || latest?.label, fallbackLabel),
      isRunning: transcriptStatus?.isRunning || mapCronStatus(state.lastStatus) === 'running',
      lastRunAt: typeof state.lastRunAtMs === 'number' ? state.lastRunAtMs : latest?.updatedAt || 0,
      nextRunAt: typeof state.nextRunAtMs === 'number' ? state.nextRunAtMs : undefined,
      durationMs: typeof state.lastDurationMs === 'number' ? state.lastDurationMs : transcriptStatus?.durationMs,
      lastStatus: transcriptStatus?.lastStatus || mapCronStatus(state.lastStatus),
      lastSummary: transcriptStatus?.lastSummary || deriveCronSummaryFromJob(job),
      consecutiveFailures: typeof state.consecutiveErrors === 'number' ? state.consecutiveErrors : 0,
    })
  }

  cronJobs.sort((a, b) => b.lastRunAt - a.lastRunAt)
  return cronJobs
}

export async function GET() {
  const instances = getOpenClawInstances();
  const allAgents: AgentActivity[] = [];

  try {
    // 遍历所有 OpenClaw 实例
    for (const instance of instances) {
      const configPath = instance.configPath;
      const agentsDir = instance.agentsDir;
      const openclawHome = instance.path;

      if (!existsSync(configPath)) {
        continue;
      }

      const configContent = await fs.readFile(configPath, 'utf8')
      const config = parseJsonText(configContent)

      const agentList = await loadAgentList(config, agentsDir, openclawHome)
      if (agentList.length === 0) {
        continue;
      }

      const now = Date.now()
      const liveCronJobs = await loadCronJobs(config, openclawHome)

      for (const agent of agentList) {
        let lastActive = 0          // 任意 session 文件 mtime：用于"近期存活"判断（online/offline）
        let newestJsonl = ''
        let newestJsonlMtime = 0
        let newestRead: (() => Promise<string>) | null = null
        let agentSessionsDir = ''

        if (existsSync(agentsDir)) {
          agentSessionsDir = path.join(agentsDir, agent.id, 'sessions')
          const agentRoot = path.join(agentsDir, agent.id)
          if (sessionStorage(agentRoot) === 'sqlite') {
            // 11.x: 会话在 agent SQLite 中，活跃时间取最新一条 transcript 事件时间
            for (const source of listTranscriptSources(agentRoot)) {
              if (source.mtimeMs > lastActive) lastActive = source.mtimeMs
              if (source.mtimeMs > newestJsonlMtime) {
                newestJsonlMtime = source.mtimeMs
                newestJsonl = source.name
                newestRead = source.readAsync
              }
            }
          } else if (existsSync(agentSessionsDir)) {
            try {
              const files = await fs.readdir(agentSessionsDir)
              for (const file of files) {
                const filePath = path.join(agentSessionsDir, file)
                const stat = await fs.stat(filePath)
                if (stat.mtimeMs > lastActive) {
                  lastActive = stat.mtimeMs
                }
                // 仅把"真正的会话内容文件"作为 working 判据来源
                // （排除 sessions.json / *.lock / *.trajectory.jsonl / *.deleted.* —— 这些在启动恢复/加锁时会被刷新 mtime）
                if (file.endsWith('.jsonl') && !file.includes('.deleted.') && !file.includes('.trajectory.')) {
                  if (stat.mtimeMs > newestJsonlMtime) {
                    newestJsonlMtime = stat.mtimeMs
                    newestJsonl = filePath
                    newestRead = () => fs.readFile(filePath, 'utf8')
                  }
                }
              }
            } catch {}
          }
        }

        // "working" 仅依据最近的真实消息内容时间戳，避免启动时恢复/锁文件刷新 mtime 造成误报"工作中"
        let lastContentTs = 0
        if (newestJsonl && newestRead && (now - newestJsonlMtime) <= AGENT_WORKING_THRESHOLD_MS) {
          try {
            const content = await newestRead()
            const lines = content.split('\n')
            for (let i = lines.length - 1; i >= 0 && i >= lines.length - 40; i--) {
              const line = lines[i].trim()
              if (!line) continue
              try {
                const entry = JSON.parse(line)
                const ts = entry?.timestamp ? new Date(entry.timestamp).getTime() : 0
                if (ts > lastContentTs) lastContentTs = ts
              } catch {}
            }
          } catch {}
        }

        let state: 'idle' | 'working' | 'waiting' | 'online' | 'offline'
        const timeDiff = now - lastActive
        if (lastActive === 0 || timeDiff > AGENT_OFFLINE_THRESHOLD_MS) {
          state = 'offline'
        } else if (lastContentTs > 0 && (now - lastContentTs) <= AGENT_WORKING_THRESHOLD_MS) {
          state = 'working'
        } else {
          state = 'idle'
        }

        // Parse subagents for online agents - 使用改进的函数
        let subagents: SubagentInfo[] | undefined
        let cronJobs: CronJobInfo[] | undefined
        if (state !== 'offline' && agentSessionsDir && hasSessionStore(path.dirname(agentSessionsDir))) {
          // 使用改进的函数，可以检测直接任务和 spawn 任务
          subagents = await parseSubagentsEnhanced(agentSessionsDir, agent.id)
          if (subagents.length === 0) subagents = undefined
          cronJobs = await parseCronJobs(
            agentSessionsDir,
            liveCronJobs.filter((job) => inferCronOwnerAgentId(job) === agent.id),
          )
          if (cronJobs.length === 0) cronJobs = undefined
        }

        allAgents.push({
          agentId: agent.id,
          instanceName: instance.name,
          name: agent.name || agent.id,
          emoji: agent.identity?.emoji || agent.emoji || '🤖',
          state,
          lastActive,
          subagents,
          cronJobs,
        })
      }
    }
  } catch (error) {
    console.error('Error reading agent activity:', error)
  }

  // 按 agentId 去重：同一个 agent 可能在多个实例中存在
  // 优先级：working > idle > offline，同状态下选 lastActive 更新的
  const stateRank: Record<string, number> = { working: 3, waiting: 2, idle: 1, offline: 0 };
  const deduped = new Map<string, AgentActivity>();
  for (const agent of allAgents) {
    const existing = deduped.get(agent.agentId);
    if (!existing) {
      deduped.set(agent.agentId, agent);
    } else {
      const existingRank = stateRank[existing.state] ?? 0;
      const newRank = stateRank[agent.state] ?? 0;
      
      // 选择状态更好的；同状态下选 lastActive 更新的
      let replace = false;
      if (newRank > existingRank) {
        replace = true;
      } else if (newRank === existingRank && agent.lastActive > existing.lastActive) {
        replace = true;
      } else if (newRank === existingRank && agent.lastActive === existing.lastActive) {
        // 同状态同时间，优先有自定义名字的
        const existingHasName = existing.name !== existing.agentId;
        const newHasName = agent.name !== agent.agentId;
        if (!existingHasName && newHasName) replace = true;
      }
      
      if (replace) {
        // 合并 subagents 和 cronJobs（保留两边的数据）
        const mergedSubs = [...(existing.subagents || []), ...(agent.subagents || [])];
        const mergedCrons = [...(existing.cronJobs || []), ...(agent.cronJobs || [])];
        deduped.set(agent.agentId, {
          ...agent,
          subagents: mergedSubs.length > 0 ? mergedSubs : undefined,
          cronJobs: mergedCrons.length > 0 ? mergedCrons : undefined,
        });
      } else {
        // 即使不替换，也合并 subagents 和 cronJobs
        const mergedSubs = [...(existing.subagents || []), ...(agent.subagents || [])];
        const mergedCrons = [...(existing.cronJobs || []), ...(agent.cronJobs || [])];
        existing.subagents = mergedSubs.length > 0 ? mergedSubs : undefined;
        existing.cronJobs = mergedCrons.length > 0 ? mergedCrons : undefined;
      }
    }
  }

  return NextResponse.json(
    { agents: Array.from(deduped.values()) },
    { headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0' } },
  )
}
