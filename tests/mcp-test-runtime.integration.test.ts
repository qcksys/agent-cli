import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runInit } from "../src/commands/init.js";
import { runMcpAdd } from "../src/commands/mcp-add.js";
import { toProjectScopedName } from "../src/core/globalScope.js";
import { runMcpTest } from "../src/commands/mcp-test.js";
import { loadAgentsConfig, saveAgentsConfig } from "../src/core/config.js";

const tempDirs: string[] = [];
let previousPathEnv: string | undefined;

async function setupRuntimeProject(projectRoot: string): Promise<void> {
  await runInit({ projectRoot, force: true });
  const config = await loadAgentsConfig(projectRoot);
  config.integrations.enabled = ["claude", "gemini", "cursor", "claude_desktop"];
  await saveAgentsConfig(projectRoot, config);
}

afterEach(async () => {
  if (previousPathEnv === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = previousPathEnv;
  }
  previousPathEnv = undefined;
  process.exitCode = undefined;

  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("mcp test runtime mode", { concurrent: false }, () => {
  it.each(["project", "local", "user"] as const)(
    "reports runtime health for Claude %s scope when all probes are healthy",
    async (scope) => {
      const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-mcp-runtime-"));
      const binDir = await mkdtemp(path.join(os.tmpdir(), "agents-mcp-runtime-bin-"));
      tempDirs.push(projectRoot, binDir);

      await setupRuntimeProject(projectRoot);
      const config = await loadAgentsConfig(projectRoot);
      config.integrations.options.claudeScope = scope;
      await saveAgentsConfig(projectRoot, config);
      await runMcpAdd({
        projectRoot,
        name: "docs",
        transport: "http",
        url: "https://example.com/mcp",
        targets: ["claude", "gemini", "cursor"],
        args: [],
        env: [],
        headers: [],
        secretEnv: [],
        secretHeaders: [],
        secretArgs: [],
        disabled: false,
        replace: false,
        noSync: true,
        nonInteractive: true,
      });

      let claudeServerName = "docs";
      if (scope === "local") claudeServerName = "agents__docs";
      else if (scope === "user") claudeServerName = toProjectScopedName(projectRoot, "docs");

      await writeStub(
        binDir,
        "claude",
        `${claudeServerName}: https://example.com/mcp (HTTP) - ✓ Connected`,
      );
      await writeStub(binDir, "gemini", "✓ docs: https://example.com/mcp (sse) - Connected");
      await writeStub(binDir, "cursor-agent", "docs: ready", ["mcp", "list"]);

      previousPathEnv = process.env.PATH;
      process.env.PATH = `${binDir}${path.delimiter}${previousPathEnv ?? ""}`;

      const out = await captureStdout(async () => {
        await runMcpTest({
          projectRoot,
          name: "docs",
          json: true,
          runtime: true,
          runtimeTimeoutMs: 2000,
        });
      });

      const payload = JSON.parse(out) as {
        errors: number;
        runtime?: { errors: number; availableIntegrations: string[] };
        results: Array<{ name: string; runtime?: Record<string, { status: string }> }>;
      };
      expect(payload.errors).toBe(0);
      expect(payload.runtime?.errors).toBe(0);
      expect(payload.runtime?.availableIntegrations.sort()).toEqual(["claude", "cursor", "gemini"]);
      expect(payload.results[0]?.runtime?.claude?.status).toBe("ok");
      expect(payload.results[0]?.runtime?.gemini?.status).toBe("ok");
      expect(payload.results[0]?.runtime?.cursor?.status).toBe("ok");
      expect(process.exitCode).toBeUndefined();
    },
  );

  it(
    "fails with exit code when an available runtime probe reports error",
    { timeout: 10000 },
    async () => {
      const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-mcp-runtime-"));
      const binDir = await mkdtemp(path.join(os.tmpdir(), "agents-mcp-runtime-bin-"));
      tempDirs.push(projectRoot, binDir);

      await setupRuntimeProject(projectRoot);
      await runMcpAdd({
        projectRoot,
        name: "docs",
        transport: "http",
        url: "https://example.com/mcp",
        targets: ["cursor"],
        args: [],
        env: [],
        headers: [],
        secretEnv: [],
        secretHeaders: [],
        secretArgs: [],
        disabled: false,
        replace: false,
        noSync: true,
        nonInteractive: true,
      });

      await writeStub(binDir, "cursor-agent", "docs: Error: Connection failed", ["mcp", "list"]);

      previousPathEnv = process.env.PATH;
      process.env.PATH = `${binDir}${path.delimiter}${previousPathEnv ?? ""}`;

      process.exitCode = undefined;
      await runMcpTest({
        projectRoot,
        name: "docs",
        json: true,
        runtime: true,
        runtimeTimeoutMs: 2000,
      });

      expect(process.exitCode).toBe(1);
    },
  );

  it("normalizes invalid runtime timeout values to default", { timeout: 15000 }, async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-mcp-runtime-"));
    tempDirs.push(projectRoot);

    await setupRuntimeProject(projectRoot);
    await runMcpAdd({
      projectRoot,
      name: "docs",
      transport: "http",
      url: "https://example.com/mcp",
      targets: ["cursor"],
      args: [],
      env: [],
      headers: [],
      secretEnv: [],
      secretHeaders: [],
      secretArgs: [],
      disabled: false,
      replace: false,
      noSync: true,
      nonInteractive: true,
    });

    previousPathEnv = process.env.PATH;
    process.env.PATH = "";

    const out = await captureStdout(async () => {
      await runMcpTest({
        projectRoot,
        name: "docs",
        json: true,
        runtime: true,
        runtimeTimeoutMs: Number.NaN,
      });
    });
    const payload = JSON.parse(out) as {
      runtime?: { timeoutMs: number };
    };
    expect(payload.runtime?.timeoutMs).toBe(8000);

    const outZero = await captureStdout(async () => {
      await runMcpTest({
        projectRoot,
        name: "docs",
        json: true,
        runtime: true,
        runtimeTimeoutMs: 0,
      });
    });
    const payloadZero = JSON.parse(outZero) as {
      runtime?: { timeoutMs: number };
    };
    expect(payloadZero.runtime?.timeoutMs).toBe(8000);
  });

  // Spawns a probe process, which is slower than the 5s default when the suite runs in parallel.
  it("reports Claude Desktop runtime checks as unsupported", { timeout: 20000 }, async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-mcp-runtime-"));
    tempDirs.push(projectRoot);

    await setupRuntimeProject(projectRoot);
    await runMcpAdd({
      projectRoot,
      name: "docs",
      transport: "http",
      url: "https://example.com/mcp",
      targets: ["claude_desktop"],
      args: [],
      env: [],
      headers: [],
      secretEnv: [],
      secretHeaders: [],
      secretArgs: [],
      disabled: false,
      replace: false,
      noSync: true,
      nonInteractive: true,
    });

    const out = await captureStdout(async () => {
      await runMcpTest({
        projectRoot,
        name: "docs",
        json: true,
        runtime: true,
        runtimeTimeoutMs: 2000,
      });
    });

    const payload = JSON.parse(out) as {
      errors: number;
      results: Array<{ runtime?: Record<string, { status: string; message: string }> }>;
    };
    expect(payload.errors).toBe(0);
    expect(payload.results[0]?.runtime?.claude_desktop?.status).toBe("unsupported");
    expect(payload.results[0]?.runtime?.claude_desktop?.message).toContain("not supported");
  });
});

/**
 * Put a fake CLI on PATH that prints `output`, only for `expectedArgs` when given.
 *
 * Windows cannot run a shell script, so there the stub takes the form npm gives the real
 * CLIs: a `.cmd` shim that hands its arguments to a Node script.
 */
async function writeStub(
  binDir: string,
  name: string,
  output: string,
  expectedArgs: string[] = [],
): Promise<void> {
  await mkdir(binDir, { recursive: true });
  if (process.platform === "win32") {
    await writeFile(
      path.join(binDir, `${name}.js`),
      [
        "const args = process.argv.slice(2)",
        `if (${JSON.stringify(expectedArgs)}.every((arg, index) => args[index] === arg)) console.log(${JSON.stringify(output)})`,
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(binDir, `${name}.cmd`),
      `@echo off\r\n"${process.execPath}" "%~dp0${name}.js" %*\r\n`,
      "utf8",
    );
    return;
  }
  const condition = expectedArgs.map((arg, index) => `[ "$${index + 1}" = "${arg}" ]`).join(" && ");
  const echo = `echo "${output}"`;
  const body = condition ? `if ${condition}; then\n  ${echo}\nfi` : echo;
  const filePath = path.join(binDir, name);
  await writeFile(filePath, `#!/bin/sh\n${body}\nexit 0\n`, "utf8");
  await chmod(filePath, 0o755);
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown as (chunk: string) => boolean) = ((chunk: string) => {
    chunks.push(chunk);
    return true;
  }) as unknown as typeof process.stdout.write;

  try {
    await fn();
  } finally {
    (process.stdout.write as unknown as typeof process.stdout.write) =
      originalWrite as unknown as typeof process.stdout.write;
  }

  return chunks.join("");
}
