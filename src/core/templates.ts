import path from "node:path";
import { lstat } from "node:fs/promises";
import templates from "../generated/templates.json" with { type: "json" };
import { ensureDir, pathExists, writePrivateTextAtomic, writeTextAtomic } from "./fs.js";
import { getProjectPaths } from "./paths.js";
import { toChangedEntry } from "./managedFiles.js";

export async function scaffoldBaseTemplates(
  projectRoot: string,
  force: boolean,
): Promise<{ changed: string[]; warnings: string[] }> {
  const paths = getProjectPaths(projectRoot);
  await ensureDir(paths.agentsDir);
  await ensureDir(paths.generatedDir);
  await ensureDir(paths.agentsSkillsDir);

  const pairs: Array<{ from: keyof typeof templates; to: string }> = [
    { from: "AGENTS.md", to: paths.rootAgentsMd },
    { from: "README.md", to: paths.agentsReadme },
    { from: "skills/README.md", to: path.join(paths.agentsSkillsDir, "README.md") },
    {
      from: "skills/skill-guide/SKILL.md",
      to: path.join(paths.agentsSkillsDir, "skill-guide", "SKILL.md"),
    },
    {
      from: "skills/docs-research/SKILL.md",
      to: path.join(paths.agentsSkillsDir, "docs-research", "SKILL.md"),
    },
    {
      from: "skills/mcp-troubleshooting/SKILL.md",
      to: path.join(paths.agentsSkillsDir, "mcp-troubleshooting", "SKILL.md"),
    },
  ];

  const changed: string[] = [];
  const warnings: string[] = [];

  for (const pair of pairs) {
    const exists = await pathExists(pair.to);

    if (pair.to === paths.rootAgentsMd && exists) {
      const info = await lstat(pair.to);
      if (!info.isFile()) {
        warnings.push(
          "AGENTS.md exists and is not a regular file (symlink/directory). Skipped overwrite.",
        );
      }
      continue;
    }

    if (!force && exists) {
      continue;
    }
    await ensureDir(path.dirname(pair.to));
    // Replace the destination inode rather than following a user's symlink.
    await writeTextAtomic(pair.to, templates[pair.from]);
    changed.push(toChangedEntry(projectRoot, pair.to));
  }

  if (!(await pathExists(paths.agentsLocal))) {
    await writePrivateTextAtomic(paths.agentsLocal, '{\n  "mcpServers": {}\n}\n');
    changed.push(toChangedEntry(projectRoot, paths.agentsLocal));
  }

  return { changed, warnings };
}
