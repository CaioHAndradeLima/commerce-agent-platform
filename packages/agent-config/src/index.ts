import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { isToolName } from "@commerce/tool-catalog";
import { WorkflowIdSchema, type WorkflowId } from "@commerce/schemas";

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_DIR = path.resolve(here, "../../../agents/config");

export function agentsConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENTS_CONFIG_DIR ?? DEFAULT_CONFIG_DIR;
}

export interface AgentRegistry {
  apiVersion: string;
  bundle_version: string;
  role_defaults: Record<string, WorkflowId>;
  workflows: Record<
    string,
    {
      graph: string;
      workflow_version: string;
      roles: string[];
      worker: string;
      topic: string;
      description: string;
      agents: Record<string, string>;
    }
  >;
  defaults: {
    model_profile_set: string;
    agent_versions: Record<string, string>;
  };
}

export function loadAgentRegistry(configDir = agentsConfigDir()): AgentRegistry {
  const raw = parseYaml(fs.readFileSync(path.join(configDir, "registry.yaml"), "utf8")) as AgentRegistry;
  if (!raw.bundle_version) throw new Error("registry.yaml missing bundle_version");
  for (const wf of Object.values(raw.workflows ?? {})) {
    WorkflowIdSchema.parse(wf.graph);
  }
  return raw;
}

export function defaultWorkflowForRole(role: string, registry = loadAgentRegistry()): WorkflowId {
  const id = registry.role_defaults[role];
  if (!id) throw new Error(`no role_defaults for ${role}`);
  return WorkflowIdSchema.parse(id);
}

export function validateAgentTools(agentName: string, tools: string[], configDir = agentsConfigDir()): void {
  const file = path.join(configDir, "agents", `${agentName}.yaml`);
  if (!fs.existsSync(file)) return;
  const doc = parseYaml(fs.readFileSync(file, "utf8")) as { versions?: Record<string, { tools?: string[] }> };
  for (const v of Object.values(doc.versions ?? {})) {
    for (const t of v.tools ?? []) {
      if (!isToolName(t)) throw new Error(`${agentName}: unknown tool ${t}`);
    }
  }
  for (const t of tools) {
    if (!isToolName(t)) throw new Error(`${agentName}: unknown tool ${t}`);
  }
}
// ---------------------------------------------------------------------------
// §17 loaders: agents/<name>.yaml → prompts/<name>/vN.yaml + models.yaml
// ---------------------------------------------------------------------------

export interface AgentVersionDef {
  prompt_ref: string;
  model_ref: string;
  tools: string[];
  /** Agent-api-local tools (cart, policy loop, HITL proposals, handoff) — not in the shared MCP catalog. */
  session_tools: string[];
  max_tool_iterations: number;
  escalation: { model_ref: string; intents: string[]; after_steps: number; after_tool_errors: number } | null;
}

export interface ResolvedAgent extends AgentVersionDef {
  agent: string;
  version: string;
  description: string;
}

export function loadAgent(name: string, version?: string, configDir = agentsConfigDir()): ResolvedAgent {
  const file = path.join(configDir, "agents", `${name}.yaml`);
  const doc = parseYaml(fs.readFileSync(file, "utf8")) as {
    description?: string;
    active_version?: string;
    versions: Record<string, Partial<AgentVersionDef>>;
  };
  const v = version ?? doc.active_version ?? Object.keys(doc.versions).at(-1)!;
  const def = doc.versions[v];
  if (!def?.prompt_ref || !def.model_ref) throw new Error(`${name}@${v}: missing prompt_ref/model_ref`);
  const tools = def.tools ?? [];
  validateAgentTools(name, tools, configDir);
  return {
    agent: name,
    version: v,
    description: doc.description ?? "",
    prompt_ref: def.prompt_ref,
    model_ref: def.model_ref,
    tools,
    session_tools: def.session_tools ?? [],
    max_tool_iterations: def.max_tool_iterations ?? 6,
    escalation: def.escalation
      ? {
          model_ref: def.escalation.model_ref,
          intents: def.escalation.intents ?? [],
          after_steps: def.escalation.after_steps ?? Infinity,
          after_tool_errors: def.escalation.after_tool_errors ?? Infinity,
        }
      : null,
  };
}

/** Agent version pinned for a workflow (workflow override → defaults.agent_versions → active_version). */
export function agentVersionFor(registry: AgentRegistry, agent: string, workflowId?: string): string | undefined {
  return (workflowId ? registry.workflows[workflowId]?.agents?.[agent] : undefined) ?? registry.defaults.agent_versions[agent];
}

export interface PromptDef {
  prompt_id: string;
  prompt_version: string;
  system: string;
  variables: string[];
}

export function loadPrompt(ref: string, configDir = agentsConfigDir()): PromptDef {
  const [id, ver] = ref.split("@");
  if (!id || !ver) throw new Error(`bad prompt_ref ${ref}`);
  const doc = parseYaml(fs.readFileSync(path.join(configDir, "prompts", id, `${ver}.yaml`), "utf8")) as {
    prompt_id: string;
    prompt_version: string;
    system: string;
    variables?: { name: string }[];
  };
  return {
    prompt_id: doc.prompt_id,
    prompt_version: doc.prompt_version,
    system: doc.system,
    variables: (doc.variables ?? []).map((x) => x.name),
  };
}

export function renderPrompt(p: PromptDef, vars: Record<string, unknown>): string {
  return p.system.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined || v === null) return "none";
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

export interface ModelProfile {
  name: string;
  route: string;
  openai_only_route?: string;
  anthropic_only_route?: string;
  gemini_only_route?: string;
  temperature: number;
  max_tokens: number;
  timeout_ms: number;
  structured_output: boolean;
  fallback_profile: string | null;
  cost_class: "low" | "high" | string;
}

export function loadModelProfiles(setName = "default", configDir = agentsConfigDir()): Record<string, ModelProfile> {
  const doc = parseYaml(fs.readFileSync(path.join(configDir, "models.yaml"), "utf8")) as {
    profile_sets: Record<string, Record<string, Omit<ModelProfile, "name">>>;
  };
  const set = doc.profile_sets[setName];
  if (!set) throw new Error(`models.yaml: no profile set ${setName}`);
  return Object.fromEntries(Object.entries(set).map(([name, p]) => [name, { name, ...p }]));
}

export interface GatewayProviders {
  anthropic: boolean;
  openai: boolean;
  gemini: boolean;
}

export function gatewayProvidersFromEnv(env: NodeJS.ProcessEnv = process.env): GatewayProviders {
  const on = (v?: string) => v === "true" || v === "1";
  return { anthropic: on(env.GATEWAY_HAS_ANTHROPIC), openai: on(env.GATEWAY_HAS_OPENAI), gemini: on(env.GATEWAY_HAS_GEMINI) };
}

/**
 * §19.2 key-aware routing: ordered, de-duplicated list of LiteLLM routes to try for a profile,
 * following fallback_profile links. Only routes whose provider key exists on the gateway are included.
 */
export function routeChain(
  profileName: string,
  profiles: Record<string, ModelProfile>,
  providers: GatewayProviders,
): { route: string; profile: ModelProfile }[] {
  const out: { route: string; profile: ModelProfile }[] = [];
  const seen = new Set<string>();
  const visited = new Set<string>();
  let cur: string | null = profileName;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const p: ModelProfile | undefined = profiles[cur];
    if (!p) break;
    const candidates: string[] = [];
    if (providers.anthropic && providers.openai) candidates.push(p.route);
    else if (providers.openai && p.openai_only_route) candidates.push(p.openai_only_route);
    else if (providers.anthropic) candidates.push(p.anthropic_only_route ?? p.route);
    if (providers.gemini && p.gemini_only_route) candidates.push(p.gemini_only_route);
    for (const r of candidates) {
      if (!seen.has(r)) {
        seen.add(r);
        out.push({ route: r, profile: p });
      }
    }
    cur = p.fallback_profile;
  }
  return out;
}
