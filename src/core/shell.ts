import { execFile, spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import path from 'node:path'

export interface ShellResult {
  ok: boolean
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

const DEFAULT_RUN_COMMAND_TIMEOUT_MS = 15_000

export function runCommand(cmd: string, args: string[], cwd: string, timeoutMs = DEFAULT_RUN_COMMAND_TIMEOUT_MS): ShellResult {
  const effectiveTimeout = timeoutMs > 0 ? timeoutMs : undefined
  const invocation = toInvocation(cmd, args, cwd)
  const result = spawnSync(invocation.command, invocation.args, {
    cwd,
    windowsVerbatimArguments: invocation.verbatim,
    encoding: 'utf8',
    ...(effectiveTimeout !== undefined ? { timeout: effectiveTimeout } : {})
  })

  const timedOut = isTimeoutError(result.error)
  const fallbackError = result.error ? String(result.error.message ?? result.error) : ''
  const stderr = result.stderr ?? (timedOut ? 'command timed out' : fallbackError)

  return {
    ok: (result.status ?? 1) === 0,
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr,
    timedOut
  }
}

/** Like `runCommand`, without blocking, so independent CLI probes can run side by side. */
export function runCommandAsync(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = DEFAULT_RUN_COMMAND_TIMEOUT_MS,
): Promise<ShellResult> {
  const effectiveTimeout = timeoutMs > 0 ? timeoutMs : undefined
  const invocation = toInvocation(cmd, args, cwd)
  return new Promise((resolve) => {
    execFile(invocation.command, invocation.args, {
      cwd,
      windowsVerbatimArguments: invocation.verbatim,
      encoding: 'utf8',
      ...(effectiveTimeout !== undefined ? { timeout: effectiveTimeout } : {})
    }, (error, stdout, stderr) => {
      const timedOut = Boolean(error?.killed) && effectiveTimeout !== undefined
      // A numeric code is the exit status; a string code such as ENOENT means it never ran.
      const exitCode = typeof error?.code === 'number' ? error.code : null
      let fallback = ''
      if (timedOut) fallback = 'command timed out'
      else if (error && exitCode === null) fallback = error.message
      resolve({
        ok: !error,
        code: error ? (exitCode ?? 1) : 0,
        stdout: stdout ?? '',
        stderr: stderr || fallback,
        timedOut
      })
    })
  })
}

export function commandExists(command: string): boolean {
  // `where` takes a name or a `dir:pattern` and rejects a path such as C:\tools\server.exe.
  if (process.platform === 'win32' && hasDirectory(command)) return findWindowsCommand(command) !== null
  const probe = process.platform === 'win32' ? 'where' : 'which'
  const result = spawnSync(probe, [command], { stdio: 'ignore' })
  return (result.status ?? 1) === 0
}

function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if (!('code' in error)) return false
  const code = (error as { code?: unknown }).code
  return code === 'ETIMEDOUT'
}

interface Invocation {
  command: string
  args: string[]
  verbatim: boolean
}

/** cmd.exe metacharacters, escaped with a caret. */
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g

function hasDirectory(command: string): boolean {
  return /[\\/]/.test(command)
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * Find the file Windows runs for `command`.
 *
 * A path is tried as given, then with each PATHEXT extension. A bare name is tried with each
 * extension in each PATH directory, and as given only when it already carries one.
 */
function findWindowsCommand(command: string, cwd = process.cwd()): string | null {
  const pathExt = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const lower = command.toLowerCase()
  const hasExtension = pathExt.some(ext => lower.endsWith(ext.toLowerCase()))
  const isPath = hasDirectory(command)
  const bases = isPath
    ? [path.resolve(cwd, command)]
    : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, command))
  const extensions = isPath || hasExtension ? ['', ...pathExt] : pathExt
  for (const base of bases) {
    for (const ext of extensions) {
      if (isFile(base + ext)) return base + ext
    }
  }
  return null
}

/**
 * Quote one argument for a batch file run through `cmd.exe /d /s /c`.
 *
 * This is cross-spawn's escaping. Metacharacters are escaped twice because a shim such as
 * npm's `gemini.cmd` passes `%*` on to a second command line, which cmd.exe parses again.
 */
function escapeBatchArgument(arg: string): string {
  const quoted = `"${arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')}"`
  return quoted.replace(CMD_META_CHARS, '^$1').replace(CMD_META_CHARS, '^$1')
}

/**
 * Node cannot start a `.cmd` or `.bat` file without a shell: a bare name fails with ENOENT
 * and an explicit one with EINVAL. CLIs installed through npm on Windows are such shims, so
 * they run through cmd.exe with every argument escaped. Everything else is spawned directly.
 */
function toInvocation(command: string, args: string[], cwd: string): Invocation {
  if (process.platform !== 'win32') return { command, args, verbatim: false }
  const file = findWindowsCommand(command, cwd)
  if (!file || !/\.(?:cmd|bat)$/i.test(file)) return { command, args, verbatim: false }
  const line = [file.replace(CMD_META_CHARS, '^$1'), ...args.map(escapeBatchArgument)].join(' ')
  return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}
