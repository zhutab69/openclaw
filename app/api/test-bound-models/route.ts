import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { DEFAULT_MODEL_PROBE_TIMEOUT_MS, parseModelRef, probeModel } from "@/lib/model-probe";
import { OPENCLAW_CONFIG_PATH, OPENCLAW_HOME, getAllAgents } from "@/lib/openclaw-paths";
import { getAgentList } from "@/lib/openclaw-compat";

const CONFIG_PATH = OPENCLAW_CONFIG_PATH;
const PROBE_TIMEOUT_MS = DEFAULT_MODEL_PROBE_TIMEOUT_MS;

type AgentConfig = {
  id: string;
  model?: string;
};

function loadAgentList(config: any): AgentConfig[] {
  let agentList: AgentConfig[] = getAgentList(config);
  if (agentList.length > 0) return agentList;

  try {
    const allAgents = getAllAgents();
    agentList = allAgents.map(a => ({ id: a.agentId }));
  } catch {}

  if (agentList.length === 0) return [{ id: "main" }];
  return agentList;
}

export async function POST() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf-8");
    const config = JSON.parse(raw);
    const defaults = config?.agents?.defaults || {};
    const defaultModel = typeof defaults.model === "string"
      ? defaults.model
      : defaults.model?.primary || "unknown";

    const agentList = loadAgentList(config);
    const modelProbeTasks = new Map<string, Promise<Awaited<ReturnType<typeof probeModel>>>>();

    for (const agent of agentList) {
      const rawModel: any = agent.model;
      const modelStr = typeof rawModel === "string" ? rawModel : (rawModel?.primary || defaultModel);
      const { providerId, modelId } = parseModelRef(modelStr);
      const key = `${providerId}/${modelId}`;
      if (!modelProbeTasks.has(key)) {
        modelProbeTasks.set(
          key,
          probeModel({ providerId, modelId, timeoutMs: PROBE_TIMEOUT_MS })
        );
      }
    }

    const modelProbeResults = new Map<string, Awaited<ReturnType<typeof probeModel>>>();
    for (const [key, task] of modelProbeTasks.entries()) {
      modelProbeResults.set(key, await task);
    }

    const results = agentList.map((agent) => {
      const rawModel: any = agent.model;
      const modelStr = typeof rawModel === "string" ? rawModel : (rawModel?.primary || defaultModel);
      const { providerId, modelId } = parseModelRef(modelStr);
      const key = `${providerId}/${modelId}`;
      const probe = modelProbeResults.get(key);
      if (!probe) {
        return {
          agentId: agent.id,
          model: modelStr,
          ok: false,
          error: `No probe result for model ${key}`,
          elapsed: 0,
          status: "unknown",
          mode: "unknown",
          precision: "provider",
          source: "openclaw_provider_probe",
        };
      }
      return {
        agentId: agent.id,
        model: modelStr,
        ok: probe.ok,
        text: probe.text,
        error: probe.error,
        elapsed: probe.elapsed,
        status: probe.status,
        mode: probe.mode,
        precision: probe.precision,
        source: probe.source,
      };
    });

    return NextResponse.json({ results });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function GET() {
  return POST();
}
