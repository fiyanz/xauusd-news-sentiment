import fs from "node:fs/promises";
import path from "node:path";

/**
 * Loads domain-specific Hermes-style Markdown skills from `.agents/agent-skills/<name>/SKILL.md`.
 */

export interface AgentSkillSummary {
  name: string;
  description: string;
  path: string;
}

export interface AgentSkillDetail extends AgentSkillSummary {
  content: string;
}

function resolveDefaultSkillsDir(): string {
  const repoRoot = process.env.REPO_ROOT?.trim();
  if (repoRoot) {
    return path.resolve(repoRoot, ".agents", "agent-skills");
  }
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, ".agents", "agent-skills"),
    path.resolve(cwd, "..", "..", ".agents", "agent-skills"),
  ];
  return candidates[0];
}

async function resolveExistingSkillsDir(customDir?: string): Promise<string | null> {
  const candidates = customDir
    ? [customDir]
    : [
        ...(process.env.REPO_ROOT ? [path.resolve(process.env.REPO_ROOT, ".agents", "agent-skills")] : []),
        path.resolve(process.cwd(), ".agents", "agent-skills"),
        path.resolve(process.cwd(), "..", "..", ".agents", "agent-skills"),
        resolveDefaultSkillsDir(),
      ];

  for (const dir of candidates) {
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) return dir;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function parseFrontmatter(raw: string, fallbackName: string): { name: string; description: string; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { name: fallbackName, description: "", body: raw.trim() };
  }

  const frontmatter = match[1];
  const body = match[2].trim();
  let name = fallbackName;
  let description = "";

  for (const line of frontmatter.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }

  return { name, description, body };
}

export async function listAgentSkills(skillsDir?: string): Promise<AgentSkillSummary[]> {
  const resolved = await resolveExistingSkillsDir(skillsDir);
  if (!resolved) return [];

  const entries = await fs.readdir(resolved, { withFileTypes: true });
  const results: AgentSkillSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = path.join(resolved, entry.name, "SKILL.md");
    try {
      const raw = await fs.readFile(skillPath, "utf8");
      const { name, description } = parseFrontmatter(raw, entry.name);
      results.push({ name, description, path: skillPath });
    } catch {
      // skip directories without SKILL.md
    }
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadAgentSkill(name: string, skillsDir?: string): Promise<AgentSkillDetail | null> {
  const normalized = name.trim().toLowerCase();
  if (!normalized || normalized.includes("..") || normalized.includes("/") || normalized.includes("\\")) {
    return null;
  }

  const resolved = await resolveExistingSkillsDir(skillsDir);
  if (!resolved) return null;

  const directPath = path.join(resolved, normalized, "SKILL.md");
  try {
    const raw = await fs.readFile(directPath, "utf8");
    const parsed = parseFrontmatter(raw, normalized);
    return {
      name: parsed.name,
      description: parsed.description,
      path: directPath,
      content: parsed.body,
    };
  } catch {
    const all = await listAgentSkills(resolved);
    const matched = all.find((item) => item.name.toLowerCase() === normalized);
    if (!matched) return null;
    const raw = await fs.readFile(matched.path, "utf8");
    const parsed = parseFrontmatter(raw, matched.name);
    return {
      name: parsed.name,
      description: parsed.description,
      path: matched.path,
      content: parsed.body,
    };
  }
}
