import { readlinkSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export interface ToolCall {
  toolCallId: string
  name?: string
  kind?: string
  args?: Record<string, unknown>
  locations?: { path: string }[]
}

export interface PolicyDecision {
  decision: 'allow' | 'review' | 'deny'
  rule: string
  reason: string
  path?: string
  command?: string
  commandCwd?: string
}

const redRules: [string, RegExp][] = [
  ['recursive_remove', /\brm\s+-rf?\s+\//],
  ['force_push', /\bgit\s+push\s+.*--force/],
  ['sudo', /\bsudo\b/],
  ['world_writable', /\bchmod\s+777\s+\//],
  ['raw_device_write', /\bdd\s+(?:[^\n;&|]*\s)?of=\/dev\//],
  ['format_device', /\bmkfs\b/],
  ['system_power', /\b(?:shutdown|reboot)\b/],
  ['pipe_to_shell', /\bcurl[^|]*\|\s*(?:ba)?sh\b/],
  ['publish_package', /\bnpm\s+publish\b/],
  ['global_git_config', /\bgit\s+config\s+--global\b/],
  ['sensitive_path', /~\/\.(?:ssh|dsh)|\.env|\/etc\//],
]

export const redRuleSummary = redRules.map(([name]) => name.replaceAll('_', ' ')).join(', ')

// Vendor orchestration tools are disabled by default inside a Fleet ticket.
// The pattern matches tool names / Codex item types, never arbitrary file paths.
const nestedOrchestrationPattern = /(?:^|[_.\-\s])(?:swarm|teamwork|workflow|workflows|subagent|subagents|spawn_agent|spawn_subagent|fleet_team_start|agent_team|team_agent|collab|collab_tool_call|multi_agent)(?:$|[_.\-\s])/i

export function nestedOrchestration(name: string | undefined): string | undefined {
  if (!name) return undefined
  const normalized = name.trim()
  if (!normalized) return undefined
  return nestedOrchestrationPattern.test(normalized) ? normalized : undefined
}

// Darwin keeps per-user temporary files under TMPDIR; Linux tools still expect /tmp.
export const temporaryRoots: readonly string[] = Object.freeze([...new Set(['/tmp', tmpdir()])])

// Green commands take literal arguments only. Commands with shell operators,
// substitutions or expansions require review even when they start with a green verb.
const literalWord = /(?:[a-zA-Z0-9_./,:=@%+-]+|'[^'\r\n]*'|"[^"\r\n$!\x60\\]*")/y
const simpleReaders = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'echo'])
const readerOptions: Record<string, ReadonlySet<string>> = {
  grep: new Set(['-n', '-i', '-r', '-R', '-E', '-F', '-l', '-c', '-v', '--']),
  rg: new Set(['-n', '-i', '-F', '-l', '-c', '-v', '--files', '--hidden', '--']),
  find: new Set(['-name', '-iname', '-type', '-maxdepth', '-mindepth', '-print', '-print0']),
}
const gitOptions: Record<string, ReadonlySet<string>> = {
  status: new Set(['--short', '--branch', '--porcelain', '-s', '-b', '-sb', '--']),
  diff: new Set(['--stat', '--name-only', '--name-status', '--cached', '--staged', '--check', '--']),
  log: new Set(['--oneline', '--stat', '--graph', '--all', '-n', '--']),
  show: new Set(['--stat', '--name-only', '--oneline', '--']),
  add: new Set(['-A', '--all', '-u', '--update', '-N', '--intent-to-add', '--']),
  commit: new Set(['-m', '--message', '-a', '--all', '--amend', '--no-edit', '--']),
}
const commandFields = ['command', 'cmd', 'commandLine', 'CommandLine']
const commandTools = new Set(['bash', 'bash_persistent', 'shell', 'run_command'])
const readTools = new Set([
  'read', 'read_file', 'grep', 'glob', 'read_image', 'list_directory', 'view_file',
  'job_list', 'job_output', 'fleet_status', 'fleet_collect', 'fleet_trace',
])
const writeTools = new Set(['write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'str_replace_editor'])

function literalWords(command: string): string[] {
  const words: string[] = []
  const input = command.replace(/^[ \t]+|[ \t]+$/g, '')
  let offset = 0
  while (offset < input.length) {
    literalWord.lastIndex = offset
    const match = literalWord.exec(input)
    if (!match) return []
    const word = match[0]
    words.push(word.startsWith('"') || word.startsWith("'") ? word.slice(1, -1) : word)
    offset = literalWord.lastIndex
    if (offset < input.length && !/[ \t]/.test(input[offset])) return []
    while (offset < input.length && /[ \t]/.test(input[offset])) offset++
  }
  return words
}

function flagsAllowed(args: string[], options: ReadonlySet<string>): boolean {
  return args.every(arg => !arg.startsWith('-') || options.has(arg))
}

function within(root: string, path: string): boolean {
  const fromRoot = relative(root, path)
  return fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)
}

function physicalPath(path: string): string {
  // New files may not exist yet. Resolve their nearest existing ancestor.
  try {
    return realpathSync.native(path)
  } catch (error) {
    const parent = dirname(path)
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error
    let link: string | undefined
    try {
      link = readlinkSync(path)
    } catch (error) {
      if (!['ENOENT', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
    const resolvedParent = physicalPath(parent)
    // A dangling symlink still redirects a subsequent file creation.
    if (link !== undefined) return physicalPath(isAbsolute(link) ? link : `${resolvedParent}${sep}${link}`)
    return resolve(resolvedParent, basename(path))
  }
}

function allow(): PolicyDecision {
  return { decision: 'allow', rule: 'default_allow', reason: 'No red rule matched' }
}

function classifyCommands(commands: string[], cwd: string, workingDirectory: string): PolicyDecision {
  for (const command of commands) {
    const match = redRules.find(([, pattern]) => pattern.test(command))
    if (match) return { decision: 'deny', rule: match[0], reason: `Command matches red rule: ${match[0]}` }
  }
  if (commands.length === 1) {
    const [verb, ...args] = literalWords(commands[0])
    const paths = verb === 'touch' ? args : verb === 'mkdir' && args[0] === '-p' ? args.slice(1) : []
    if (paths.length && paths.every(path => path && !path.startsWith('-'))) {
      return classifyWritePaths(paths, cwd, path => isAbsolute(path) ? path : workingDirectory + sep + path)
    }
    if (simpleReaders.has(verb) || (Object.hasOwn(readerOptions, verb) && flagsAllowed(args, readerOptions[verb])) ||
        (verb === 'node' && args.length === 1 && args[0] === '--version')) return allow()
    // Git and test/build entry points run in the worktree. Flag allowlists
    // exclude alternate Git commands and options like diff --output/--ext-diff.
    const [subcommand, ...rest] = args
    const runsInWorktree =
      (verb === 'git' && Object.hasOwn(gitOptions, subcommand) && flagsAllowed(rest, gitOptions[subcommand])) ||
      (verb === 'pytest' && args.every(arg => arg === '-q')) ||
      (verb === 'pnpm' && args.length === 1 && (subcommand === 'test' || subcommand === 'build'))
    if (runsInWorktree) {
      try {
        if (within(cwd, workingDirectory) && within(physicalPath(cwd), physicalPath(workingDirectory))) return allow()
      } catch {
        // Fall back to review if the working directory cannot be resolved.
      }
    }
  }
  return { decision: 'review', rule: 'command_review', reason: 'Command requires model review',
    command: commands.length > 1 ? JSON.stringify(commands) : commands[0], commandCwd: workingDirectory }
}

function classifyWritePaths(paths: string[], cwd: string, resolvePath = (path: string) => path): PolicyDecision {
  const destinations = paths.filter(path => path.trim())
  if (!destinations.length) return { decision: 'review', rule: 'missing_write_path', reason: 'Write destination is missing' }
  for (const path of destinations) {
    const requested = resolvePath(path)
    const absolute = isAbsolute(requested) ? requested : `${cwd}${sep}${requested}`
    try {
      const target = physicalPath(absolute)
      if ((within(cwd, resolve(absolute)) && within(physicalPath(cwd), target)) ||
          temporaryRoots.some(root => within(root, resolve(absolute)) && within(physicalPath(root), target))) continue
    } catch {
      // A write whose destination cannot be resolved is treated as out of bounds.
    }
    return { decision: 'deny', rule: 'write_outside_worktree', reason: `Write outside worktree or /tmp: ${path}`, path }
  }
  return allow()
}

export function nestedDenial(name?: string): PolicyDecision | undefined {
  const nested = nestedOrchestration(name)
  if (nested) return { decision: 'deny', rule: 'nested_orchestration', reason: `Nested orchestration tool is disabled: ${nested}` }
}

export function classify(toolCall: ToolCall, { cwd }: { cwd: string }): PolicyDecision {
  const { name = '', kind, args = {}, locations = [] } = toolCall
  const denied = nestedDenial(name)
  if (denied) return denied
  if (writeTools.has(name)) return classifyWritePaths(locations.map(({ path }) => path), cwd)
  if (readTools.has(name)) return allow()
  if (kind === 'edit' || kind === 'delete' || kind === 'move') {
    const result = classifyWritePaths(locations.map(({ path }) => path), cwd)
    if (result.decision === 'deny') return result
  }
  return classifyToolCommand(name, getCommands(args), cwd, commandDirectory(cwd, args.Cwd ?? args.cwd),
    !name && kind === 'execute')
}

function commandDirectory(cwd: string, override: unknown): string {
  if (typeof override !== 'string' || !override) return cwd
  return isAbsolute(override) ? override : `${cwd}${sep}${override}`
}

function getCommands(fields: Record<string, unknown>): string[] {
  return [...new Set(commandFields.map(key => fields[key])
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0))]
}

function classifyToolCommand(name: string, commands: string[], cwd: string, workingDirectory: string,
  unnamedExecute = false): PolicyDecision {
  if (unnamedExecute || commandTools.has(name)) return classifyCommands(commands, cwd, workingDirectory)
  if (commands.length) {
    const result = classifyCommands(commands, cwd, workingDirectory)
    if (result.decision === 'deny') return result
  }
  return { decision: 'review', rule: 'unknown_tool', reason: 'Tool capability is unknown' }
}

function patchPaths(input: string): string[] {
  const paths: string[] = []
  let inUpdate = false
  for (const line of input.split(/\r?\n/)) {
    // DSH accepts indented headers outside update hunks, where indentation marks context.
    const trimmed = line.replace(/\p{White_Space}+$/u, '')
    const header = inUpdate ? trimmed : trimmed.replace(/^\p{White_Space}+/u, '')
    const match = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/s.exec(header)
    if (!match) continue
    const [, operation, path] = match
    paths.push(path)
    inUpdate = operation === 'Update File' || operation === 'Move to'
  }
  return paths
}

export function classifyDshTool(
  { name, args }: { name: string; args: unknown },
  { cwd, workingDirectory = cwd }: { cwd: string; workingDirectory?: string },
): PolicyDecision {
  const denied = nestedDenial(name)
  if (denied) return denied
  const fields = args && typeof args === 'object' ? args as Record<string, unknown> : {}
  if (writeTools.has(name)) {
    if (name === 'str_replace_editor' && fields.command === 'view') return allow()
    const paths = [fields.file_path, fields.filePath, fields.path].filter((path): path is string => typeof path === 'string')
    if (name === 'apply_patch' && typeof fields.input === 'string') {
      // DSH carries every patch destination, including moves, in the input text.
      paths.push(...patchPaths(fields.input))
    }
    return classifyWritePaths(paths, cwd, path => {
      if (path === '~' || path.startsWith(`~${sep}`) || path.startsWith('~/')) return `${homedir()}${path.slice(1)}`
      return isAbsolute(path) ? path : `${workingDirectory}${sep}${path}`
    })
  }
  if (readTools.has(name)) return allow()
  return classifyToolCommand(name, getCommands(fields), cwd, commandDirectory(workingDirectory, fields.workdir))
}

export function policyAuditDetail(tool: string, { rule, decision, path }: PolicyDecision): string {
  return JSON.stringify({ rule, decision, tool, path })
}
