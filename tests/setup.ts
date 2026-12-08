import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { afterAll } from "vite-plus/test";

// Tests that reach the real Claude CLI must not write to the developer's ~/.claude.json,
// and a file left by one test file must not change what the next one reads.
const claudeConfigRoot = mkdtempSync(path.join(os.tmpdir(), "agents-test-claude-"));
process.env.CLAUDE_CONFIG_DIR = path.join(claudeConfigRoot, "config");

// Global configs (OpenCode, Goose, Antigravity) live under $XDG_CONFIG_HOME when it is set,
// which would send them past the temporary HOME a test creates and into the real one.
// GitHub's Ubuntu runners set it. Tests that exercise XDG set it themselves.
delete process.env.XDG_CONFIG_HOME;

afterAll(() => {
  rmSync(claudeConfigRoot, { recursive: true, force: true });
});
