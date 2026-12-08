import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Whether this process may create a file symlink.
 *
 * Windows refuses with EPERM unless Developer Mode is on or the process is elevated, so tests
 * that build fixtures out of symlinks skip there instead of failing. CI runs on Linux and always
 * runs them.
 */
function probeSymlinkSupport(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agents-symlink-probe-"));
  try {
    const target = path.join(dir, "target.txt");
    writeFileSync(target, "");
    symlinkSync(target, path.join(dir, "link.txt"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const symlinksSupported = probeSymlinkSupport();
