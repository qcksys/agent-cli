import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { commandExists, runCommand, runCommandAsync } from "../src/core/shell.js";

const node = process.execPath;

describe("commandExists", () => {
  const tempDirs: string[] = [];
  let previousPath: string | undefined;

  afterEach(async () => {
    if (previousPath !== undefined) process.env.PATH = previousPath;
    previousPath = undefined;
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  /** A directory on PATH holding `agents-test-tool` (`.cmd` on Windows) and, on POSIX, a file without the execute bit. */
  async function toolDirOnPath(): Promise<{ dir: string; tool: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agents command lookup "));
    tempDirs.push(dir);
    const tool = path.join(
      dir,
      process.platform === "win32" ? "agents-test-tool.cmd" : "agents-test-tool",
    );
    await writeFile(tool, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", {
      mode: 0o755,
    });
    await writeFile(path.join(dir, "agents-test-plain"), "", { mode: 0o644 });
    previousPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`;
    return { dir, tool };
  }

  it("finds a name on PATH and a path to the file", async () => {
    const { tool } = await toolDirOnPath();
    expect(commandExists("agents-test-tool")).toBe(true);
    expect(commandExists(tool)).toBe(true);
  });

  it("reports a name that is not on PATH, and an empty name", async () => {
    await toolDirOnPath();
    expect(commandExists("agents-test-missing-command")).toBe(false);
    expect(commandExists("")).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "ignores a file without the execute bit, as which does",
    async () => {
      const { dir } = await toolDirOnPath();
      expect(commandExists("agents-test-plain")).toBe(false);
      expect(commandExists(path.join(dir, "agents-test-plain"))).toBe(false);
    },
  );
});

describe.runIf(process.platform === "win32")("npm .cmd shims on Windows", () => {
  const tempDirs: string[] = [];
  let previousPath: string | undefined;

  afterEach(async () => {
    if (previousPath !== undefined) process.env.PATH = previousPath;
    previousPath = undefined;
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  /** Write `echo-args.cmd` in the format npm's cmd-shim generates, forwarding `%*` to Node. */
  async function installShim(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agents shell test "));
    tempDirs.push(dir);
    await writeFile(
      path.join(dir, "echo-args.js"),
      "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n",
    );
    await writeFile(
      path.join(dir, "echo-args.cmd"),
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        `SET "_prog=${node}"`,
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\echo-args.js" %*',
        "",
      ].join("\r\n"),
    );
    previousPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${previousPath ?? ""}`;
    return dir;
  }

  const awkwardArgs = [
    "plain",
    "two words",
    "",
    '{"key":"value","n":1}',
    "a&b|c<d>e^f",
    "(x) !y! %PATH% %%",
    'quote"inside',
    "trailing\\",
    "C:\\dir with space\\",
    "; & echo injected",
  ];

  it("passes every argument through cmd.exe unchanged", async () => {
    const dir = await installShim();
    const sync = runCommand("echo-args", awkwardArgs, dir);
    expect(sync.ok).toBe(true);
    expect(JSON.parse(sync.stdout)).toEqual(awkwardArgs);

    const async = await runCommandAsync("echo-args", awkwardArgs, dir);
    expect(async.ok).toBe(true);
    expect(JSON.parse(async.stdout)).toEqual(awkwardArgs);
  });

  it("finds a command given as a path, which where.exe rejects", async () => {
    const dir = await installShim();
    expect(commandExists(path.join(dir, "echo-args.cmd"))).toBe(true);
    expect(commandExists(path.join(dir, "echo-args"))).toBe(true);
    expect(commandExists(path.join(dir, "missing-command"))).toBe(false);
  });
});

describe("runCommandAsync", () => {
  it("returns output and exit status like runCommand", async () => {
    const args = [
      "-e",
      'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)',
    ];
    const asyncResult = await runCommandAsync(node, args, os.tmpdir());
    expect(asyncResult).toEqual({
      ok: false,
      code: 3,
      stdout: "out",
      stderr: "err",
      timedOut: false,
    });
    expect(runCommand(node, args, os.tmpdir())).toEqual(asyncResult);
  });

  it("reports a missing command without throwing", async () => {
    const result = await runCommandAsync("agents-test-missing-command", [], os.tmpdir());
    expect(result.ok).toBe(false);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ENOENT");
  });

  it("stops a command at the timeout", async () => {
    const result = await runCommandAsync(
      node,
      ["-e", "setTimeout(() => {}, 10_000)"],
      os.tmpdir(),
      200,
    );
    expect(result).toMatchObject({ ok: false, timedOut: true, stderr: "command timed out" });
  });
});
