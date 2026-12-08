import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDefaultAgentsConfig, saveAgentsConfig } from "../src/core/config.js";
import { getProjectPaths } from "../src/core/paths.js";
import { performSync } from "../src/core/sync.js";

const tempDirs: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sync failure reporting", () => {
  it.each([false, true])(
    "updates the Antigravity workspace despite a broken legacy config (disconnect=%s)",
    async (disconnect) => {
      const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-legacy-antigravity-"));
      tempDirs.push(projectRoot);
      vi.stubEnv("AGENTS_HOME_DIR", path.join(projectRoot, "home"));
      vi.stubEnv("PATH", "");
      const legacy = path.join(projectRoot, "legacy.json");
      vi.stubEnv("AGENTS_ANTIGRAVITY_MCP_PATH", legacy);
      const config = createDefaultAgentsConfig({
        enabledIntegrations: ["antigravity"],
        mcpServers: { docs: { transport: "http", url: "https://old.example/mcp" } },
      });
      await saveAgentsConfig(projectRoot, config);
      await performSync({ projectRoot, check: false, verbose: false });
      await writeFile(legacy, "{broken");
      config.mcp.servers.docs.url = "https://new.example/mcp";
      if (disconnect) config.integrations.enabled = [];
      await saveAgentsConfig(projectRoot, config);
      await expect(performSync({ projectRoot, check: false, verbose: false })).rejects.toThrow(
        /legacy Antigravity/,
      );
      const workspace = getProjectPaths(projectRoot).antigravityWorkspaceMcp;
      const servers = JSON.parse(await readFile(workspace, "utf8")).mcpServers;
      expect(servers.docs).toEqual(
        disconnect ? undefined : { serverUrl: "https://new.example/mcp" },
      );
      await writeFile(
        legacy,
        JSON.stringify({
          mcpServers: {
            docs: { serverUrl: "https://old.example/mcp" },
            manual: { command: "manual" },
          },
        }),
      );
      await performSync({ projectRoot, check: false, verbose: false });
      expect(JSON.parse(await readFile(legacy, "utf8")).mcpServers).toEqual({
        manual: { command: "manual" },
      });
    },
  );

  it.each(["codexConfig", "grokConfig", "vscodeSettings"] as const)(
    "ignores malformed unowned %s when its feature is disabled",
    async (key) => {
      const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-unowned-"));
      tempDirs.push(projectRoot);
      vi.stubEnv("AGENTS_HOME_DIR", path.join(projectRoot, "home"));
      vi.stubEnv("PATH", "");
      const config = createDefaultAgentsConfig({
        enabledIntegrations: ["junie"],
        mcpServers: { docs: { transport: "stdio", command: "node" } },
      });
      config.workspace.vscode.hideGenerated = false;
      await saveAgentsConfig(projectRoot, config);
      const paths = getProjectPaths(projectRoot);
      await mkdir(path.dirname(paths[key]), { recursive: true });
      await writeFile(paths[key], 'invalid = "unfinished');
      await expect(
        performSync({ projectRoot, check: false, verbose: false }),
      ).resolves.toBeDefined();
      expect(await readFile(paths[key], "utf8")).toBe('invalid = "unfinished');
      expect(await readFile(paths.junieMcp, "utf8")).toContain("docs");
    },
  );

  it.each([true, false])("exits nonzero for an unreadable config (check=%s)", async (check) => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-errors-"));
    tempDirs.push(projectRoot);
    vi.stubEnv("AGENTS_HOME_DIR", path.join(projectRoot, "home"));
    const config = createDefaultAgentsConfig();
    config.integrations.enabled = ["gemini"];
    await saveAgentsConfig(projectRoot, config);
    await performSync({ projectRoot, check: false, verbose: false });
    const paths = getProjectPaths(projectRoot);
    await mkdir(path.dirname(paths.geminiSettings), { recursive: true });
    await writeFile(paths.geminiSettings, "{ broken");
    const state = await readFile(paths.generatedSyncState, "utf8");
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", cli, "sync", "--path", projectRoot, ...(check ? ["--check"] : [])],
      {
        encoding: "utf8",
        env: { ...process.env, AGENTS_NO_UPDATE_CHECK: "1" },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("Gemini");
    expect(result.stdout + result.stderr).not.toMatch(
      /No changes needed|Sync complete|Check complete/,
    );
    expect(await readFile(paths.geminiSettings, "utf8")).toBe("{ broken");
    expect(await readFile(paths.generatedSyncState, "utf8")).toBe(state);
  });

  it("does not fail on a disabled tool whose manual file it never owned", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-unowned-"));
    tempDirs.push(projectRoot);
    vi.stubEnv("AGENTS_HOME_DIR", path.join(projectRoot, "home"));
    const config = createDefaultAgentsConfig();
    config.integrations.enabled = [];
    await saveAgentsConfig(projectRoot, config);
    await performSync({ projectRoot, check: false, verbose: false });
    const paths = getProjectPaths(projectRoot);
    await mkdir(path.dirname(paths.geminiSettings), { recursive: true });
    await writeFile(paths.geminiSettings, "{ broken manual config");
    await expect(performSync({ projectRoot, check: false, verbose: false })).resolves.toBeDefined();
    expect(await readFile(paths.geminiSettings, "utf8")).toBe("{ broken manual config");
  });
});
