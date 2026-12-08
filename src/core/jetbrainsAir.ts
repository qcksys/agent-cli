import path from "node:path";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { ensureDir, pathExists, readJson, removeIfExists, writePrivateJsonAtomic } from "./fs.js";
import { getProjectScopePrefix, MANAGED_GLOBAL_NAME_PREFIX } from "./globalScope.js";
import { toChangedEntry } from "./managedFiles.js";
import { acquireSyncLock } from "./syncLock.js";
import type { AgentsConfig } from "../types.js";

export { getJetbrainsAirMcpPath } from "./paths.js";

/** Starts with a letter or digit and ends with a separator, so `app-` cannot own `apple`. */
const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*[._-]$/;

/** What the last sync of this project owned in the user-wide file. */
interface JetbrainsAirState {
  prefix?: string;
}

/**
 * The prefix this project's entries carry in JetBrains Air's user-wide MCP file.
 *
 * Every project on the machine writes into the same file, so the default is derived from
 * the project path, like the other user-wide integrations. Checkouts of one repository
 * can share a prefix through `integrations.options.jetbrainsAirPrefix`; the last one to
 * sync then owns the entries.
 *
 * @throws When the configured prefix could take over entries it does not own.
 */
export function getJetbrainsAirPrefix(config: AgentsConfig, projectRoot: string): string {
  const configured = config.integrations.options.jetbrainsAirPrefix;
  if (configured === undefined) return getProjectScopePrefix(projectRoot);
  validateJetbrainsAirPrefix(configured);
  return configured;
}

/**
 * Reject a prefix that is empty, too loose to identify one project, or that covers the
 * namespace this CLI uses for every project's derived prefix.
 */
export function validateJetbrainsAirPrefix(prefix: string): void {
  if (!PREFIX_PATTERN.test(prefix)) {
    throw new Error(
      `Invalid integrations.options.jetbrainsAirPrefix "${prefix}": use letters, digits, ".", "_" or "-", and end with one of ".", "_" or "-" (for example "my-repo-").`,
    );
  }
  if (MANAGED_GLOBAL_NAME_PREFIX.startsWith(prefix)) {
    throw new Error(
      `Invalid integrations.options.jetbrainsAirPrefix "${prefix}": it would own the entries every other project writes under "${MANAGED_GLOBAL_NAME_PREFIX}".`,
    );
  }
}

/**
 * Read JetBrains Air's MCP file. A missing file reads as `{}`.
 *
 * The parser's own message is left out of the error: it quotes the input, and this file
 * holds resolved headers and environment values.
 */
export async function readJetbrainsAirConfig(filePath: string): Promise<Record<string, unknown>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${filePath}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`Expected a JSON object in ${filePath}`);
  }
  if ("mcpServers" in parsed && !isRecord(parsed.mcpServers)) {
    throw new Error(`Expected "mcpServers" to be an object in ${filePath}`);
  }
  return parsed;
}

/**
 * Turn the generated preview into the entries Air reads, under this project's prefix.
 *
 * Air infers the transport from `command` or `url` and supports only stdio and HTTP. The
 * preview keeps `type` on a server with any other transport, so it is refused here, where
 * the error is attributed to this integration alone.
 *
 * @throws When a server uses a transport Air does not support.
 */
export function toJetbrainsAirEntries(
  generated: Record<string, unknown>,
  prefix: string,
): Record<string, unknown> {
  const entries: Record<string, unknown> = {};
  for (const name of Object.keys(generated).sort((a, b) => a.localeCompare(b))) {
    const server = generated[name];
    if (!isRecord(server) || "type" in server) {
      const transport = isRecord(server) && typeof server.type === "string" ? server.type : "?";
      throw new Error(
        `JetBrains Air supports stdio and HTTP; server "${name}" uses ${transport}. Change its transport or remove jetbrains_air from its targets.`,
      );
    }
    entries[`${prefix}${name}`] = server;
  }
  return entries;
}

/**
 * Replace every entry under one of `ownedPrefixes` with `managed`, keeping every other
 * entry and every top-level key other than `mcpServers`.
 */
export function mergeJetbrainsAirConfig(
  existing: Record<string, unknown>,
  ownedPrefixes: string[],
  managed: Record<string, unknown>,
): Record<string, unknown> {
  const existingServers = isRecord(existing.mcpServers) ? existing.mcpServers : {};
  const kept = Object.entries(existingServers).filter(
    ([name]) => !ownedPrefixes.some((prefix) => name.startsWith(prefix)),
  );
  return { ...existing, mcpServers: { ...Object.fromEntries(kept), ...managed } };
}

/**
 * Write this project's servers into JetBrains Air's user-wide MCP file, or remove them
 * when the integration was turned off.
 *
 * Entries are owned by prefix: a server removed from `.agents/agents.json` disappears on
 * the next sync, and a prefix changed in the config takes the entries of the old one with
 * it. The file is rewritten only when its content differs, compared as data rather than
 * as text, and it is shared by every checkout on the machine, so the read-modify-write
 * runs under a lock next to it.
 */
export async function syncJetbrainsAir(args: {
  enabled: boolean;
  config: AgentsConfig;
  projectRoot: string;
  targetPath: string;
  statePath: string;
  rawGenerated: string;
  check: boolean;
  changed: string[];
}): Promise<void> {
  const state = await readJetbrainsAirState(args.statePath);
  // A project that never wrote to the file leaves it alone, even unreadable.
  if (!args.enabled && state.prefix === undefined) return;

  const prefix = args.enabled ? getJetbrainsAirPrefix(args.config, args.projectRoot) : undefined;
  const ownedPrefixes = [prefix, state.prefix].filter(
    (value): value is string => value !== undefined,
  );
  const managed =
    prefix === undefined ? {} : toJetbrainsAirEntries(parseGenerated(args.rawGenerated), prefix);

  const releaseLock = args.check ? null : await acquireSyncLock(`${args.targetPath}.lock`);
  try {
    const existing = await readJetbrainsAirConfig(args.targetPath);
    const next = mergeJetbrainsAirConfig(existing, ownedPrefixes, managed);
    // A missing file reads as {}, so a project with no servers does not create one.
    if (!isDeepStrictEqual(existing.mcpServers ?? {}, next.mcpServers)) {
      args.changed.push(toChangedEntry(args.projectRoot, args.targetPath));
      if (!args.check) await writePrivateJsonAtomic(args.targetPath, next);
    }
    if (!args.check && state.prefix !== prefix) {
      await writeJetbrainsAirState(args.statePath, prefix);
    }
  } finally {
    if (releaseLock) await releaseLock();
  }
}

/**
 * Remove this project's entries from JetBrains Air's MCP file for `agents reset`.
 *
 * @returns The removed path, or a warning when the file could not be read.
 */
export async function cleanupJetbrainsAirConfig(args: {
  config: AgentsConfig | undefined;
  projectRoot: string;
  targetPath: string;
  statePath: string;
}): Promise<{ removed?: string; warning?: string }> {
  const state = await readJetbrainsAirState(args.statePath);
  const prefixes: string[] = [];
  if (state.prefix !== undefined) prefixes.push(state.prefix);
  // A fresh clone has no state file; the configured prefix still names this project's entries.
  if (args.config) {
    try {
      prefixes.push(getJetbrainsAirPrefix(args.config, args.projectRoot));
    } catch {
      // An invalid prefix owns nothing; the sync reports it.
    }
  }
  if (prefixes.length === 0 || !(await pathExists(args.targetPath))) return {};

  const releaseLock = await acquireSyncLock(`${args.targetPath}.lock`);
  try {
    let existing: Record<string, unknown>;
    try {
      existing = await readJetbrainsAirConfig(args.targetPath);
    } catch (error) {
      return {
        warning: `Skipped JetBrains Air cleanup. ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const next = mergeJetbrainsAirConfig(existing, prefixes, {});
    if (isDeepStrictEqual(existing.mcpServers ?? {}, next.mcpServers)) return {};
    await writePrivateJsonAtomic(args.targetPath, next);
    return { removed: `${args.targetPath} (JetBrains Air managed servers)` };
  } finally {
    await releaseLock();
  }
}

function parseGenerated(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  const parsed = JSON.parse(raw) as { mcpServers?: unknown };
  return isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
}

async function readJetbrainsAirState(statePath: string): Promise<JetbrainsAirState> {
  if (!(await pathExists(statePath))) return {};
  try {
    const parsed = await readJson<JetbrainsAirState>(statePath);
    if (typeof parsed.prefix !== "string") return {};
    // The file can be committed with commit-generated; a prefix that would not pass as
    // configuration must not decide what to delete from a user-wide file either.
    validateJetbrainsAirPrefix(parsed.prefix);
    return { prefix: parsed.prefix };
  } catch {
    return {};
  }
}

async function writeJetbrainsAirState(
  statePath: string,
  prefix: string | undefined,
): Promise<void> {
  if (prefix === undefined) {
    await removeIfExists(statePath);
    return;
  }
  await ensureDir(path.dirname(statePath));
  await writePrivateJsonAtomic(statePath, { prefix });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
