import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { EvalScenarioSchema, type EvalScenario } from "@commerce/schemas";

const DEFAULT_DIR = path.resolve(process.cwd(), "tests/eval/scenarios");

export function listScenarioFiles(root = DEFAULT_DIR): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (
        (ent.name.endsWith(".yaml") || ent.name.endsWith(".yml")) &&
        !ent.name.startsWith("_")
      )
        out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

export function loadScenarioFile(filePath: string): EvalScenario {
  const raw = parse(fs.readFileSync(filePath, "utf8"));
  return EvalScenarioSchema.parse(raw);
}

export function loadAllScenarios(root = DEFAULT_DIR): EvalScenario[] {
  return listScenarioFiles(root).map(loadScenarioFile);
}

export function loadScenarioById(id: string, root = DEFAULT_DIR): EvalScenario {
  const all = loadAllScenarios(root);
  const found = all.find((s) => s.id === id);
  if (!found) throw new Error(`scenario not found: ${id}`);
  return found;
}