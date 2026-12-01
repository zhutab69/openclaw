import os from "os";
import path from "path";
import fs from "fs";
import { latestTranscriptMtime } from "@/lib/openclaw-compat";

const home = os.homedir();

/**
 * Auto-discover all OpenClaw instances in user home directory
 * Looks for directories matching pattern: .openclaw*
 */
function discoverOpenClawInstances(): string[] {
  try {
    const homeFiles = fs.readdirSync(home, { withFileTypes: true });
    
    // Find all directories starting with .openclaw
    const openclawDirs = homeFiles
      .filter(dirent => 
        dirent.isDirectory() && 
        dirent.name.startsWith('.openclaw')
      )
      .map(dirent => dirent.name)
      .sort(); // Sort to ensure consistent order (.openclaw comes first)
    
    // If no instances found, default to .openclaw
    return openclawDirs.length > 0 ? openclawDirs : ['.openclaw'];
  } catch (error) {
    console.error('Error discovering OpenClaw instances:', error);
    return ['.openclaw']; // Fallback to default
  }
}

// Support multiple OpenClaw instances
// 1. If OPENCLAW_INSTANCES env var is set, use it (manual override)
// 2. Otherwise, auto-discover all .openclaw* directories in home
const OPENCLAW_INSTANCES_ENV = process.env.OPENCLAW_INSTANCES 
  ? process.env.OPENCLAW_INSTANCES 
  : discoverOpenClawInstances().join(',');

export interface OpenClawInstance {
  name: string;           // Instance name (e.g., "main", "dev", "image")
  path: string;           // Full path to instance directory
  configPath: string;     // Path to openclaw.json
  agentsDir: string;      // Path to agents directory
  exists: boolean;        // Whether the instance directory exists
}

/**
 * Get all configured OpenClaw instances
 */
export function getOpenClawInstances(): OpenClawInstance[] {
  const instanceDirs = OPENCLAW_INSTANCES_ENV.split(",").map(s => s.trim()).filter(Boolean);
  
  return instanceDirs.map(dirName => {
    const instancePath = path.join(home, dirName);
    const exists = fs.existsSync(instancePath);
    
    // Extract instance name from directory name
    // ".openclaw" -> "main"
    // ".openclaw-dev" -> "dev"
    // ".openclaw-image" -> "image"
    let instanceName: string;
    if (dirName === ".openclaw") {
      instanceName = "main";
    } else if (dirName.startsWith(".openclaw-")) {
      instanceName = dirName.substring(".openclaw-".length);
    } else {
      instanceName = dirName.replace(/^\./, ""); // Remove leading dot
    }
    
    return {
      name: instanceName,
      path: instancePath,
      configPath: path.join(instancePath, "openclaw.json"),
      agentsDir: path.join(instancePath, "agents"),
      exists
    };
  }).filter(instance => instance.exists);
}

/**
 * Get a specific OpenClaw instance by name
 */
export function getOpenClawInstance(instanceName: string): OpenClawInstance | null {
  const instances = getOpenClawInstances();
  return instances.find(inst => inst.name === instanceName) || null;
}

/**
 * Find which instance contains a specific agent.
 * If the agent exists in multiple instances, returns the one with the most
 * recently updated session data (based on sessions directory mtime).
 */
export function findAgentInstance(agentId: string): OpenClawInstance | null {
  const instances = getOpenClawInstances();
  const candidates: Array<{ instance: OpenClawInstance; mtime: number }> = [];
  
  for (const instance of instances) {
    const agentPath = path.join(instance.agentsDir, agentId);
    if (!fs.existsSync(agentPath)) continue;
    
    // Most recent transcript activity in this instance (session files on
    // OpenClaw 7.x, the agent SQLite database on 11.x)
    const latestMtime = latestTranscriptMtime(agentPath);
    
    candidates.push({ instance, mtime: latestMtime });
  }
  
  if (candidates.length === 0) return null;
  
  // Sort by mtime desc (most recent first)
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0].instance;
}

// Legacy exports for backward compatibility (use first available instance)
export const OPENCLAW_HOME = process.env.OPENCLAW_HOME || path.join(home, ".openclaw");
export const OPENCLAW_CONFIG_PATH = path.join(OPENCLAW_HOME, "openclaw.json");
export const OPENCLAW_AGENTS_DIR = path.join(OPENCLAW_HOME, "agents");
export const OPENCLAW_PIXEL_OFFICE_DIR = path.join(OPENCLAW_HOME, "pixel-office");

/**
 * Get the agent root (`<instance>/agents/<agentId>`) of the instance that holds
 * the agent's most recent session data. Pass it to the openclaw-compat readers.
 */
export function getAgentRoot(agentId: string): string | null {
  const instance = findAgentInstance(agentId);
  if (!instance) return null;
  return path.join(instance.agentsDir, agentId);
}

/**
 * Get agent's sessions.json path (OpenClaw 7.x layout only; 11.x keeps the
 * session index in SQLite — use readSessionIndex(getAgentRoot(id)) instead)
 * Automatically finds the instance containing the agent
 */
export function getAgentSessionsPath(agentId: string): string | null {
  const instance = findAgentInstance(agentId);
  if (!instance) return null;
  return path.join(instance.agentsDir, agentId, 'sessions', 'sessions.json');
}

/**
 * Get all agents directories from all instances
 */
export function getAllAgentsDirs(): Array<{ instanceName: string; agentsDir: string; instancePath: string }> {
  return getOpenClawInstances().map(inst => ({
    instanceName: inst.name,
    agentsDir: inst.agentsDir,
    instancePath: inst.path
  }));
}

/**
 * Get all agents from all instances
 */
export function getAllAgents(): Array<{ agentId: string; instanceName: string; instancePath: string }> {
  const instances = getOpenClawInstances();
  const allAgents: Array<{ agentId: string; instanceName: string; instancePath: string }> = [];
  
  for (const instance of instances) {
    try {
      if (!fs.existsSync(instance.agentsDir)) continue;
      
      const dirs = fs.readdirSync(instance.agentsDir, { withFileTypes: true });
      const agents = dirs
        .filter(d => d.isDirectory() && !d.name.startsWith('.'))
        .map(d => ({
          agentId: d.name,
          instanceName: instance.name,
          instancePath: instance.path
        }));
      allAgents.push(...agents);
    } catch {
      // Skip if directory doesn't exist or can't be read
    }
  }
  
  return allAgents;
}

function uniquePaths(paths: Array<string | undefined>): string[] {
  return Array.from(new Set(paths.filter((value): value is string => Boolean(value && value.trim()))));
}

export function getOpenclawPackageCandidates(version = process.version): string[] {
  const appData = process.env.APPDATA;
  const homebrewPrefix = process.env.HOMEBREW_PREFIX;
  const npmPrefix = process.env.npm_config_prefix || process.env.PREFIX;

  return uniquePaths([
    process.env.OPENCLAW_PACKAGE_DIR,
    path.join(home, ".local", "lib", "node_modules", "openclaw"),
    npmPrefix ? path.join(npmPrefix, "node_modules", "openclaw") : undefined,
    path.join(home, ".nvm", "versions", "node", version, "lib", "node_modules", "openclaw"),
    path.join(home, ".fnm", "node-versions", version, "installation", "lib", "node_modules", "openclaw"),
    path.join(home, ".npm-global", "lib", "node_modules", "openclaw"),
    path.join(home, ".local", "share", "pnpm", "global", "5", "node_modules", "openclaw"),
    path.join(home, "Library", "pnpm", "global", "5", "node_modules", "openclaw"),
    appData ? path.join(appData, "npm", "node_modules", "openclaw") : undefined,
    homebrewPrefix ? path.join(homebrewPrefix, "lib", "node_modules", "openclaw") : undefined,
    "/opt/homebrew/lib/node_modules/openclaw",
    "/usr/local/lib/node_modules/openclaw",
    "/usr/lib/node_modules/openclaw",
  ]);
}
