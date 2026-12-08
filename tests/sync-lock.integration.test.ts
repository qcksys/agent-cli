import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runInit } from "../src/commands/init.js";
import { performSync } from "../src/core/sync.js";
import { acquireSyncLock } from "../src/core/syncLock.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("sync lock", () => {
  it("fails when an active lock exists", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-lock-"));
    tempDirs.push(projectRoot);

    await runInit({ projectRoot, force: true });
    const generatedDir = path.join(projectRoot, ".agents", "generated");
    await mkdir(generatedDir, { recursive: true });
    await writeFile(
      path.join(generatedDir, "sync.lock"),
      `${JSON.stringify({ pid: 42, startedAt: new Date().toISOString() })}\n`,
      "utf8",
    );

    await expect(
      performSync({
        projectRoot,
        check: false,
        verbose: false,
      }),
    ).rejects.toThrow(/Another sync is already running/);
  }, 15_000);

  it("replaces stale lock files and continues", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-lock-"));
    tempDirs.push(projectRoot);

    await runInit({ projectRoot, force: true });
    const generatedDir = path.join(projectRoot, ".agents", "generated");
    const lockPath = path.join(generatedDir, "sync.lock");
    await mkdir(generatedDir, { recursive: true });
    // The pid of a process that has already exited. A fixed number such as 99 can belong
    // to a live process on a CI runner, and then the lock is rightly not taken over.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: deadPid, startedAt: "2000-01-01T00:00:00.000Z" })}\n`,
      "utf8",
    );

    const staleAt = new Date(Date.now() - 10 * 60_000);
    await utimes(lockPath, staleAt, staleAt);

    const result = await performSync({
      projectRoot,
      check: false,
      verbose: false,
    });

    expect(result.changed.length).toBeGreaterThan(0);
  }, 15_000);

  it("does not take over stale lock when owner pid is still alive", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-lock-"));
    tempDirs.push(projectRoot);

    await runInit({ projectRoot, force: true });
    const generatedDir = path.join(projectRoot, ".agents", "generated");
    const lockPath = path.join(generatedDir, "sync.lock");
    await mkdir(generatedDir, { recursive: true });
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: process.pid, startedAt: "2000-01-01T00:00:00.000Z", token: "live-owner" })}\n`,
      "utf8",
    );

    const staleAt = new Date(Date.now() - 10 * 60_000);
    await utimes(lockPath, staleAt, staleAt);

    await expect(
      performSync({
        projectRoot,
        check: false,
        verbose: false,
      }),
    ).rejects.toThrow(/Another sync is already running/);
  }, 15_000);

  it("does not remove lock file if release token no longer matches", async () => {
    const projectRoot = await mkdtemp(path.join(os.tmpdir(), "agents-sync-lock-"));
    tempDirs.push(projectRoot);
    const lockPath = path.join(projectRoot, ".agents", "generated", "sync.lock");

    const release = await acquireSyncLock(lockPath);
    const current = JSON.parse(await readFile(lockPath, "utf8")) as {
      pid?: number;
      startedAt?: string;
    };
    await writeFile(
      lockPath,
      `${JSON.stringify({ pid: current.pid, startedAt: current.startedAt, token: "other-owner" })}\n`,
      "utf8",
    );

    await release();
    await expect(stat(lockPath)).resolves.toBeTruthy();
  });
});
