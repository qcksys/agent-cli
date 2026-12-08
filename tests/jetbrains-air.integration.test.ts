import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createDefaultAgentsConfig, saveAgentsConfig } from "../src/core/config.js";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("JetBrains Air through the CLI", () => {
  it(
    "writes the user-wide file, reports drift from a hand edit and repairs it on watch",
    { timeout: 60_000 },
    async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "agents-air-cli-"));
      tempDirs.push(dir);
      const project = path.join(dir, "repo");
      const home = path.join(dir, "home");
      const url = "https://example.test/mcp";

      const config = createDefaultAgentsConfig({
        enabledIntegrations: ["jetbrains_air"],
        mcpServers: { docs: { transport: "http", url } },
      });
      config.integrations.options.jetbrainsAirPrefix = "repo-workspace-";
      await saveAgentsConfig(project, config);

      const run = (...args: string[]) =>
        spawnSync(process.execPath, ["--import", "tsx", cli, ...args, "--path", project], {
          encoding: "utf8",
          env: { ...process.env, AGENTS_HOME_DIR: home, AGENTS_NO_UPDATE_CHECK: "1" },
        });
      const airConfig = path.join(home, ".jetbrains", "mcp", "mcp.json");

      expect(run("sync").status).toBe(0);
      expect(JSON.parse(await readFile(airConfig, "utf8"))).toEqual({
        mcpServers: { "repo-workspace-docs": { url } },
      });

      await writeFile(airConfig, JSON.stringify({ mcpServers: { personal: { command: "p" } } }));

      const drift = run("sync", "--check");
      expect(drift.status).toBe(2);
      expect(drift.stdout).toContain(airConfig);

      expect(run("watch", "--once").status).toBe(0);
      expect(JSON.parse(await readFile(airConfig, "utf8")).mcpServers).toEqual({
        personal: { command: "p" },
        "repo-workspace-docs": { url },
      });
      expect(run("sync", "--check").status).toBe(0);
    },
  );
});
