import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runInit } from "../src/commands/init.js";
import { loadAgentsConfig, saveAgentsConfig } from "../src/core/config.js";
import { performSync } from "../src/core/sync.js";

const tempDirs: string[] = [];
let previousPathEnv: string | undefined;

afterEach(async () => {
  if (previousPathEnv === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = previousPathEnv;
  }
  previousPathEnv = undefined;

  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("cursor sync idempotency", () => {
  it("does not report cursor-local-approval drift when cursor-agent is missing", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-cursor-sync-missing-cli-"));
    tempDirs.push(projectRoot);

    await runInit({ projectRoot, force: true });
    const config = await loadAgentsConfig(projectRoot);
    config.integrations.enabled = ["cursor"];
    config.integrations.options.cursorAutoApprove = true;
    config.mcp.servers.docs = {
      transport: "http",
      url: "https://example.com/mcp",
      targets: ["cursor"],
    };
    await saveAgentsConfig(projectRoot, config);

    previousPathEnv = process.env.PATH;
    process.env.PATH = "";

    const first = await performSync({
      projectRoot,
      check: false,
      verbose: false,
    });
    expect(first.changed).not.toContain("cursor-local-approval");
    expect(first.warnings.join(" ")).toContain(
      "Cursor CLI not found; skipped Cursor MCP approval sync.",
    );

    const second = await performSync({
      projectRoot,
      check: true,
      verbose: false,
    });
    expect(second.changed).not.toContain("cursor-local-approval");
    expect(second.warnings.join(" ")).toContain(
      "Cursor CLI not found; skipped Cursor MCP approval sync.",
    );
  });

  it("does not loop cursor-local-approval when runtime status is error", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-cursor-sync-"));
    const binDir = await mkdtemp(path.join(os.tmpdir(), "agents-cursor-sync-bin-"));
    const callLog = path.join(binDir, "cursor-calls.log");
    tempDirs.push(projectRoot, binDir);

    await runInit({ projectRoot, force: true });
    const config = await loadAgentsConfig(projectRoot);
    config.integrations.enabled = ["cursor"];
    config.integrations.options.cursorAutoApprove = true;
    config.mcp.servers.docs = {
      transport: "http",
      url: "https://example.com/mcp",
      targets: ["cursor"],
    };
    await saveAgentsConfig(projectRoot, config);

    await writeCursorAgent(binDir, callLog);
    previousPathEnv = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${previousPathEnv ?? ""}`;

    const first = await performSync({
      projectRoot,
      check: false,
      verbose: false,
    });

    expect(first.changed).toContain("cursor-local-approval");
    expect(first.warnings.join(" ")).toContain("Cursor MCP connection errors for: docs");

    const second = await performSync({
      projectRoot,
      check: true,
      verbose: false,
    });

    expect(second.changed).not.toContain("cursor-local-approval");
    expect(second.warnings.join(" ")).toContain("Cursor MCP connection errors for: docs");

    const calls = await readFile(callLog, "utf8");
    expect(calls).toContain("mcp list");
    expect(calls).not.toContain("mcp enable docs");
  }, 15000);
});

/**
 * Write a fake `cursor-agent` into binDir: a shell script, or on Windows a .cmd shim that
 * forwards `%*` to a Node script, the way npm-installed CLIs are launched there.
 */
async function writeCursorAgent(binDir: string, callLogPath: string): Promise<void> {
  await mkdir(binDir, { recursive: true });
  if (process.platform === "win32") {
    const scriptPath = path.join(binDir, "cursor-agent.cjs");
    const script = [
      "const { appendFileSync } = require('node:fs')",
      "const args = process.argv.slice(2)",
      `appendFileSync(${JSON.stringify(callLogPath)}, args.join(' ') + '\\n')`,
      "if (args[0] === 'mcp' && args[1] === 'list') {",
      "  console.log('docs: Error: Connection failed')",
      "  console.log('fetch: ready')",
      "  console.log('filesystem: ready')",
      "  console.log('git: ready')",
      "}",
    ].join("\n");
    await writeFile(scriptPath, `${script}\n`, "utf8");
    await writeFile(
      path.join(binDir, "cursor-agent.cmd"),
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
    return;
  }
  const filePath = path.join(binDir, "cursor-agent");
  const script = [
    "#!/bin/sh",
    `echo "$@" >> "${callLogPath}"`,
    'if [ "$1" = "mcp" ] && [ "$2" = "list" ]; then',
    '  echo "docs: Error: Connection failed"',
    '  echo "fetch: ready"',
    '  echo "filesystem: ready"',
    '  echo "git: ready"',
    "  exit 0",
    "fi",
    "exit 0",
  ].join("\n");
  await writeFile(filePath, `${script}\n`, "utf8");
  await chmod(filePath, 0o755);
}
