import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";

// JSR modules can run directly from a URL. Include scaffold text in the module graph.
const root = "templates/agents";
const templates = {};
for (const file of (await readdir(root, { recursive: true })).sort()) {
  if (file.endsWith(".md")) {
    templates[file.split(sep).join("/")] = await readFile(join(root, file), "utf8");
  }
}
await mkdir("src/generated", { recursive: true });
await writeFile("src/generated/templates.json", JSON.stringify(templates, null, 2) + "\n");
