import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createDefaultAgentsConfig } from "../src/core/config.js";
import { getProjectScopePrefix } from "../src/core/globalScope.js";
import {
  cleanupJetbrainsAirConfig,
  getJetbrainsAirPrefix,
  syncJetbrainsAir,
} from "../src/core/jetbrainsAir.js";
import { buildJetbrainsAirPayload } from "../src/integrations/jetbrainsAir.js";
import type { AgentsConfig, ResolvedMcpServer } from "../src/types.js";

const PREFIX = "repo-";

describe("JetBrains Air sync", () => {
  let dir: string;
  let target: string;
  let statePath: string;
  let config: AgentsConfig;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "agents-air-"));
    target = path.join(dir, "home", ".jetbrains", "mcp", "mcp.json");
    statePath = path.join(dir, ".agents", "generated", "jetbrains-air.state.json");
    config = createDefaultAgentsConfig({ enabledIntegrations: ["jetbrains_air"] });
    config.integrations.options.jetbrainsAirPrefix = PREFIX;
    await mkdir(path.dirname(target), { recursive: true });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Run the sync the way the hook does, from resolved servers. */
  async function sync(
    servers: ResolvedMcpServer[],
    options: { check?: boolean; enabled?: boolean } = {},
  ): Promise<string[]> {
    const changed: string[] = [];
    await syncJetbrainsAir({
      enabled: options.enabled ?? true,
      config,
      projectRoot: path.join(dir, "repo"),
      targetPath: target,
      statePath,
      rawGenerated: JSON.stringify(buildJetbrainsAirPayload(servers).payload),
      check: options.check ?? false,
      changed,
    });
    return changed;
  }

  async function readTarget(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(target, "utf8")) as Record<string, unknown>;
  }

  const http: ResolvedMcpServer[] = [
    { name: "docs", transport: "http", url: "https://example.test" },
  ];

  it("reports a missing config without writing it, then creates one that passes the check", async () => {
    expect(await sync(http, { check: true })).toEqual([target]);
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });

    expect(await sync(http)).toEqual([target]);
    expect(await sync(http, { check: true })).toEqual([]);
    expect(await readTarget()).toEqual({
      mcpServers: { "repo-docs": { url: "https://example.test" } },
    });
  });

  it("replaces its own entries and keeps every other entry and setting", async () => {
    const personal = { command: "my-docs" };
    await writeFile(
      target,
      JSON.stringify({ mcpServers: { docs: personal, "repo-old": {} }, extra: 1 }),
    );

    await sync(http);

    expect(await readTarget()).toEqual({
      mcpServers: { docs: personal, "repo-docs": { url: "https://example.test" } },
      extra: 1,
    });
  });

  it("detects a changed definition and writes it", async () => {
    await sync(http);
    const stdio: ResolvedMcpServer[] = [
      { name: "docs", transport: "stdio", command: "pnpx", args: ["docs"], env: { KEY: "x" } },
    ];

    expect(await sync(stdio, { check: true })).toEqual([target]);
    await sync(stdio);

    const servers = (await readTarget()).mcpServers as Record<string, unknown>;
    expect(servers["repo-docs"]).toEqual({ command: "pnpx", args: ["docs"], env: { KEY: "x" } });
  });

  it("rejects a file that is not valid JSON without quoting it and leaves it alone", async () => {
    await writeFile(target, '{"token": "secret-value"');

    const failure = sync(http);
    await expect(failure).rejects.toThrow(`Invalid JSON in ${target}`);
    await expect(failure).rejects.not.toThrow("secret-value");
    expect(await readFile(target, "utf8")).toBe('{"token": "secret-value"');
  });

  it("refuses to overwrite an mcpServers value that is not an object", async () => {
    await writeFile(target, JSON.stringify({ mcpServers: ["kept"] }));

    await expect(sync(http)).rejects.toThrow("mcpServers");
    expect(await readTarget()).toEqual({ mcpServers: ["kept"] });
  });

  it("names a server whose transport Air does not support", async () => {
    await expect(
      sync([{ name: "legacy", transport: "sse", url: "https://example.test/sse" }]),
    ).rejects.toThrow('server "legacy" uses sse');
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("writes the file with private permissions", async () => {
    await sync(http);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  it("takes the entries of a previous prefix with it when the prefix changes", async () => {
    await sync(http);
    config.integrations.options.jetbrainsAirPrefix = "renamed-";

    await sync(http);

    expect(Object.keys((await readTarget()).mcpServers as object)).toEqual(["renamed-docs"]);
  });

  it("removes its entries when the integration is turned off, and only once", async () => {
    await sync(http);
    const before = await readTarget();
    await writeFile(
      target,
      JSON.stringify({ mcpServers: { ...(before.mcpServers as object), other: {} } }),
    );

    expect(await sync([], { enabled: false })).toEqual([target]);
    expect(await readTarget()).toEqual({ mcpServers: { other: {} } });

    // No state left: a broken file is not read again by a project that no longer uses Air.
    await writeFile(target, "{broken");
    await expect(sync([], { enabled: false })).resolves.toEqual([]);
  });

  it("leaves the file alone when another project never wrote to it", async () => {
    await expect(sync(http, { enabled: false })).resolves.toEqual([]);
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes its entries on reset", async () => {
    await sync(http);
    const before = await readTarget();
    await writeFile(
      target,
      JSON.stringify({ mcpServers: { ...(before.mcpServers as object), other: {} } }),
    );

    const result = await cleanupJetbrainsAirConfig({
      config,
      projectRoot: path.join(dir, "repo"),
      targetPath: target,
      statePath,
    });

    expect(result.removed).toContain(target);
    expect(await readTarget()).toEqual({ mcpServers: { other: {} } });
  });
});

describe("JetBrains Air prefix", () => {
  it("derives the default from the project path", () => {
    const config = createDefaultAgentsConfig();
    expect(getJetbrainsAirPrefix(config, "/work/repo")).toBe(getProjectScopePrefix("/work/repo"));
  });

  it.each(["", "repo", "-repo-", "agents__", "agents_", "re po-"])("rejects %j", (prefix) => {
    const config = createDefaultAgentsConfig();
    config.integrations.options.jetbrainsAirPrefix = prefix;
    expect(() => getJetbrainsAirPrefix(config, "/work/repo")).toThrow("jetbrainsAirPrefix");
  });

  it("accepts a prefix that ends with a separator", () => {
    const config = createDefaultAgentsConfig();
    config.integrations.options.jetbrainsAirPrefix = "rennix-workspace-";
    expect(getJetbrainsAirPrefix(config, "/work/repo")).toBe("rennix-workspace-");
  });
});

describe("JetBrains Air payload", () => {
  it("drops type and cwd and keeps the rest of the Claude definition", () => {
    const { payload } = buildJetbrainsAirPayload([
      { name: "local", transport: "stdio", command: "node", args: ["s.js"], cwd: "/x" },
      { name: "remote", transport: "http", url: "https://e.test", headers: { A: "b" } },
    ]);
    expect(payload.mcpServers).toEqual({
      local: { command: "node", args: ["s.js"] },
      remote: { url: "https://e.test", headers: { A: "b" } },
    });
  });
});
