import type { Finding, ScanResult } from './types.js';
import { SEVERITY_ORDER } from './types.js';
import type { FileSource } from './source.js';
import { isRecord, parseJsonc } from './text.js';

/**
 * Safe, local fixes. Each candidate edit is checked by scanning the edited files again: it is
 * kept only if its finding disappears and no finding of the same or higher severity appears.
 * Fixes never add authority, never touch files other than agent settings and workflows, and
 * never rewrite a JSON file that holds comments.
 */

export interface FileEdit {
  readonly path: string;
  readonly before: string;
  readonly after: string;
  readonly fixed: readonly { readonly ruleId: string; readonly fingerprint: string; readonly description: string }[];
}

export interface FixPlan {
  readonly edits: readonly FileEdit[];
  /** Findings a fix was tried for but not kept, with the reason. */
  readonly skipped: readonly { readonly finding: Finding; readonly reason: string }[];
  /** Findings with no automatic fix at all, with why a person has to make the change. */
  readonly manual: readonly { readonly finding: Finding; readonly reason: string }[];
}

type Candidate = { readonly description: string; readonly apply: (text: string) => string | undefined };

/** Rules whose finding points at one `permissions.allow` entry, fixed by moving it to `ask`. */
const ALLOW_RULES = new Set([
  'AGC-PERM-002',
  'AGC-PERM-003',
  'AGC-PERM-004',
  'AGC-PERM-005',
  'AGC-PER-001',
  'AGC-PER-002',
  'AGC-TRI-001',
  // Moving the unchecked grant behind approval removes the risk the same way a runtime check would.
  'AGC-COV-001',
]);

/** Why a rule's findings have no automatic fix: printed per finding, so "nothing fixed" is explained. */
const MANUAL_REASONS: readonly [RegExp, string][] = [
  [
    /^AGC-SUP-00[16]$/,
    'pinning needs a version or digest you have reviewed; the scanner runs offline and does not pick one',
  ],
  [/^AGC-SUP-002$/, 'switching to https only works if the server serves https; check it, then change the URL'],
  [/^AGC-SUP-/, 'removing or replacing a download or plugin source changes what the agent can use; that is your call'],
  [/^AGC-SEC-/, 'a committed secret must be revoked and rotated; deleting it from the file leaves it in git history'],
  [/^AGC-TXT-/, 'instruction text is prose; its author has to rewrite it'],
  [/^AGC-TRG-/, 'changing what triggers a workflow changes who can run it; that is the repository owner’s decision'],
  [/^AGC-IDN-/, 'switching credentials needs a new token or role set up outside the repository'],
  [
    /^AGC-GOV-00[14]$/,
    'code owners and branch rules name people and live partly on GitHub; the scanner does not guess them',
  ],
  [/^AGC-GOV-/, 'the text to add (a purpose, a model version) is yours to choose'],
  [/^AGC-COV-/, 'a runtime check is a hook or gateway you choose and install'],
  [/^AGC-TRI-/, 'removing a leg means choosing which capability the agent gives up'],
  [/^AGC-PERM-006$/, 'the subagent’s permissionMode is its author’s choice; remove it if it was not deliberate'],
  [/^AGC-(REV|POL)-/, 'review records and policy are signed off by their owners'],
  [/^AGC-(AGX|DRF)-/, 'this comes from Agent Guard records or live evidence, not from a file the fixer edits'],
  [/^AGC-CFG-/, 'the scanner could not read or model this configuration, so it cannot edit it'],
];

function manualReason(finding: Finding, path: string): string {
  const known = MANUAL_REASONS.find(([pattern]) => pattern.test(finding.ruleId));
  if (known) return known[1];
  if (ALLOW_RULES.has(finding.ruleId) || finding.ruleId === 'AGC-PERM-001')
    return `the fixer edits only .claude/settings.json and workflow files, not ${path}`;
  return 'no automatic fix for this rule; see the Fix line in the report';
}

const DEFAULT_TURNS = 30;
const DEFAULT_TIMEOUT = 30;

function indentOf(text: string): string | number {
  const match = /\n([ \t]+)"/.exec(text);
  if (!match) return 2;
  return match[1]!.includes('\t') ? '\t' : match[1]!.length;
}

/** Rewrites a strict-JSON settings file; undefined when it is not strict JSON (comments, trailing commas). */
function editJson(text: string, change: (data: Record<string, unknown>) => boolean): string | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(data) || !change(data)) return undefined;
  return `${JSON.stringify(data, null, indentOf(text))}${text.endsWith('\n') ? '\n' : ''}`;
}

/**
 * The JSON strings in a line of text, left to right. One pass: a quote that is never closed ends
 * the scan, where a regular expression would retry from every later quote and take quadratic time
 * on a planted line such as `"\"!\"!\"!...`.
 */
function quoted(text: string): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (start < 0) {
      if (char === '"') start = i;
    } else if (char === '\\') {
      i++;
    } else if (char === '"') {
      try {
        out.push(JSON.parse(text.slice(start, i + 1)) as string);
      } catch {
        // Not a valid JSON string (a raw control character, a bad escape): skipped.
      }
      start = -1;
    }
  }
  return out;
}

function allowList(text: string): readonly unknown[] {
  try {
    const data: unknown = JSON.parse(text);
    const permissions = isRecord(data) ? data['permissions'] : undefined;
    return isRecord(permissions) && Array.isArray(permissions['allow']) ? permissions['allow'] : [];
  } catch {
    return [];
  }
}

/** The text inside each outermost pair of parentheses: "(Bash(*))" gives "Bash(*)". */
function parenthesized(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') {
      if (depth === 0) start = i + 1;
      depth += 1;
    } else if (text[i] === ')' && depth > 0) {
      depth -= 1;
      if (depth === 0) out.push(text.slice(start, i));
    }
  }
  return out;
}

/**
 * The allow entry a finding points at: the only allow entry on its line, or, when the line holds
 * several (a settings file written on one line), the only allow entry the finding's message names.
 */
function allowEntryFor(text: string, finding: Finding): string | undefined {
  const source = text.split('\n')[finding.location.line - 1];
  if (source === undefined) return undefined;
  const onLine = quoted(source);
  if (onLine.length === 1) return onLine[0];
  const allow = allowList(text);
  const listed = [...new Set(onLine.filter(item => allow.includes(item)))];
  if (listed.length === 1) return listed[0];
  const named = [
    ...new Set(
      [...quoted(finding.message), ...parenthesized(finding.message).flatMap(group => group.split(', '))].filter(
        item => allow.includes(item) && (!onLine.length || onLine.includes(item)),
      ),
    ),
  ];
  return named.length === 1 ? named[0] : undefined;
}

/** enableAllProjectMcpServers -> enabledMcpjsonServers with the servers .mcp.json holds today. */
function approveNamedServers(servers: readonly string[]): Candidate {
  return {
    description: `replace enableAllProjectMcpServers with enabledMcpjsonServers: [${servers.map(name => JSON.stringify(name)).join(', ')}]`,
    apply: text =>
      editJson(text, data => {
        if (data['enableAllProjectMcpServers'] !== true) return false;
        const earlier = Array.isArray(data['enabledMcpjsonServers']) ? data['enabledMcpjsonServers'] : [];
        // A server the user rejected stays rejected, and is not approved for the day the rejection goes.
        const disabled = Array.isArray(data['disabledMcpjsonServers']) ? data['disabledMcpjsonServers'] : [];
        const merged = [...new Set([...earlier, ...servers])].filter(name => !disabled.includes(name));
        // Rebuilt so the approved list takes the place of whichever of the two keys came first.
        const entries = Object.entries(data);
        for (const key of Object.keys(data)) delete data[key];
        for (const [key, value] of entries) {
          if (key === 'enableAllProjectMcpServers' || key === 'enabledMcpjsonServers') {
            if (!('enabledMcpjsonServers' in data)) data['enabledMcpjsonServers'] = merged;
          } else data[key] = value;
        }
        return true;
      }),
  };
}

/** Server names in the .mcp.json next to a settings file's .claude folder; undefined if unreadable. */
function projectServers(settingsPath: string, source: FileSource): string[] | undefined {
  const dir = settingsPath.replace(/(^|\/)\.claude\/settings(\.local)?\.json$/, '$1');
  const text = source.read(`${dir}.mcp.json`);
  if (text === undefined) return [];
  try {
    // Only read, never rewritten: comments and trailing commas are fine here, as in the scan.
    const data: unknown = parseJsonc(text);
    const servers = isRecord(data) ? data['mcpServers'] : undefined;
    return isRecord(servers) ? Object.keys(servers) : [];
  } catch {
    return undefined;
  }
}

function moveToAsk(entry: string): Candidate {
  return {
    description: `move "${entry}" from permissions.allow to permissions.ask`,
    apply: text =>
      editJson(text, data => {
        const permissions = data['permissions'];
        if (!isRecord(permissions) || !Array.isArray(permissions['allow'])) return false;
        const allow = permissions['allow'] as unknown[];
        if (!allow.includes(entry)) return false;
        permissions['allow'] = allow.filter(item => item !== entry);
        const ask = Array.isArray(permissions['ask']) ? (permissions['ask'] as unknown[]) : [];
        if (!ask.includes(entry)) ask.push(entry);
        permissions['ask'] = ask;
        return true;
      }),
  };
}

const NO_BYPASS: Candidate = {
  description: 'set permissions.defaultMode to "default" instead of "bypassPermissions"',
  apply: text =>
    editJson(text, data => {
      const permissions = data['permissions'];
      if (isRecord(permissions) && permissions['defaultMode'] === 'bypassPermissions') {
        permissions['defaultMode'] = 'default';
        return true;
      }
      if (data['defaultMode'] === 'bypassPermissions') {
        data['defaultMode'] = 'default';
        return true;
      }
      return false;
    }),
};

function lines(text: string): string[] {
  return text.split('\n');
}

const SKIP_FLAGS = /\s*--(?:dangerously-skip-permissions|permission-mode[ =]bypassPermissions)\b/;

function dropSkipFlag(line: number): Candidate {
  return {
    description: 'remove the permission-bypass flag from the agent step',
    apply: text => {
      const all = lines(text);
      const current = all[line - 1];
      if (current === undefined || !SKIP_FLAGS.test(current)) return undefined;
      all[line - 1] = current.replace(SKIP_FLAGS, '');
      return all.join('\n');
    },
  };
}

/** The step's key indentation: the column of the key after `- `, or of the key itself. */
function stepKeyIndent(line: string): string | undefined {
  const match = /^(\s*)(- )?\w/.exec(line);
  if (!match) return undefined;
  return match[1]! + (match[2] ? '  ' : '');
}

function addStepTimeout(line: number): Candidate {
  return {
    description: `add timeout-minutes: ${DEFAULT_TIMEOUT} to the agent step`,
    apply: text => {
      const all = lines(text);
      const indent = stepKeyIndent(all[line - 1] ?? '');
      if (indent === undefined) return undefined;
      all.splice(line, 0, `${indent}timeout-minutes: ${DEFAULT_TIMEOUT}`);
      return all.join('\n');
    },
  };
}

function addMaxTurns(line: number): Candidate {
  return {
    description: `add --max-turns ${DEFAULT_TURNS} to the agent's claude_args`,
    apply: text => {
      const all = lines(text);
      const indent = stepKeyIndent(all[line - 1] ?? '');
      if (indent === undefined) return undefined;
      // Find the step's `with:` block: the next line at the step's key indent that says `with:`.
      let end = all.length;
      let withLine = -1;
      for (let i = line; i < all.length; i += 1) {
        const current = all[i]!;
        if (!current.trim() || current.trim().startsWith('#')) continue;
        const lead = /^\s*/.exec(current)![0];
        if (lead.length < indent.length || (lead.length === indent.length - 2 && current.trim().startsWith('- '))) {
          end = i;
          break;
        }
        if (lead === indent && /^with:\s*$/.test(current.trim())) withLine = i;
      }
      if (withLine < 0) return undefined;
      let childIndent: string | undefined;
      for (let i = withLine + 1; i < end; i += 1) {
        const current = all[i]!;
        if (!current.trim()) continue;
        const lead = /^\s*/.exec(current)![0];
        if (lead.length <= indent.length) break;
        childIndent ??= lead;
        if (lead !== childIndent) continue;
        const args = /^(\s*claude_args:\s*)(["']?)([^"'|>]*)\2\s*$/.exec(current);
        if (args) {
          all[i] =
            `${args[1]}${args[2]}${args[3]!.trimEnd()}${args[3]!.trim() ? ' ' : ''}--max-turns ${DEFAULT_TURNS}${args[2]}`;
          return all.join('\n');
        }
        if (/^\s*claude_args:/.test(current)) return undefined; // block scalar: leave it to a person
      }
      all.splice(withLine + 1, 0, `${childIndent ?? `${indent}  `}claude_args: --max-turns ${DEFAULT_TURNS}`);
      return all.join('\n');
    },
  };
}

type Choice = Candidate | { readonly manual: string };

function candidateFor(finding: Finding, text: string, source: FileSource): Choice {
  const path = finding.location.file;
  const settings = /(^|\/)\.claude\/settings(\.local)?\.json$/.test(path);
  const workflow = /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path);
  if (settings && ALLOW_RULES.has(finding.ruleId)) {
    const entry = allowEntryFor(text, finding);
    if (entry !== undefined) return moveToAsk(entry);
    return { manual: 'the finding does not point at one permissions.allow entry the fixer can move' };
  }
  if (settings && finding.ruleId === 'AGC-PERM-007') {
    const servers = projectServers(path, source);
    return servers === undefined
      ? { manual: '.mcp.json could not be read, so the fixer cannot list its servers' }
      : approveNamedServers(servers);
  }
  if (settings && finding.ruleId === 'AGC-PERM-001') return NO_BYPASS;
  if (workflow && finding.ruleId === 'AGC-PERM-001') return dropSkipFlag(finding.location.line);
  if (workflow && finding.ruleId === 'AGC-LIM-002') return addStepTimeout(finding.location.line);
  if (workflow && finding.ruleId === 'AGC-LIM-001') return addMaxTurns(finding.location.line);
  return { manual: manualReason(finding, path) };
}

/** A source that returns edited text for some paths and the original for the rest. */
export class OverlaySource implements FileSource {
  constructor(
    private readonly base: FileSource,
    private readonly files: ReadonlyMap<string, string>,
  ) {}
  get label(): string {
    return this.base.label;
  }
  get skipped(): number {
    return this.base.skipped;
  }
  list(): readonly string[] {
    return this.base.list();
  }
  read(path: string): string | undefined {
    return this.files.get(path) ?? this.base.read(path);
  }
  readNamed(path: string): string | undefined {
    return this.files.get(path) ?? this.base.readNamed(path);
  }
}

const rank = (finding: Finding) => SEVERITY_ORDER.indexOf(finding.severity);

/**
 * Plans fixes for `result`. `rescan` scans a source with the same options as the original scan.
 * Each edit is kept only if it removes its finding without adding one of equal or higher severity.
 */
export function planFixes(result: ScanResult, source: FileSource, rescan: (source: FileSource) => ScanResult): FixPlan {
  const current = new Map<string, string>();
  const fixed = new Map<string, { ruleId: string; fingerprint: string; description: string }[]>();
  const skipped: { finding: Finding; reason: string }[] = [];
  const manual: { finding: Finding; reason: string }[] = [];
  let baseline = result;
  for (const original of result.findings) {
    // Earlier edits move lines: use the finding as the latest scan reports it.
    const finding = baseline.findings.find(item => item.fingerprint === original.fingerprint);
    if (!finding) continue; // fixed by an earlier edit
    const path = finding.location.file;
    const text = current.get(path) ?? source.read(path);
    if (text === undefined) {
      manual.push({ finding, reason: manualReason(finding, path) });
      continue;
    }
    const candidate = candidateFor(finding, text, source);
    if ('manual' in candidate) {
      manual.push({ finding, reason: candidate.manual });
      continue;
    }
    const after = candidate.apply(text);
    if (after === undefined || after === text) {
      skipped.push({ finding, reason: 'the file is not in a shape the fixer edits safely (comments, block scalars)' });
      continue;
    }
    const trial = new Map(current).set(path, after);
    const next = rescan(new OverlaySource(source, trial));
    const known = new Set(baseline.findings.map(item => item.fingerprint));
    const worse = next.findings.filter(item => !known.has(item.fingerprint) && rank(item) >= rank(finding));
    const gone = !next.findings.some(item => item.fingerprint === finding.fingerprint);
    if (!gone || worse.length || next.errors.length > baseline.errors.length) {
      skipped.push({
        finding,
        reason: !gone
          ? 'the edit did not remove the finding'
          : worse.length
            ? `the edit would add ${worse[0]!.ruleId}`
            : 'the edited file no longer parses',
      });
      continue;
    }
    current.set(path, after);
    baseline = next;
    const list = fixed.get(path) ?? [];
    list.push({ ruleId: finding.ruleId, fingerprint: finding.fingerprint, description: candidate.description });
    fixed.set(path, list);
  }
  const edits = [...current].map(([path, after]) => ({
    path,
    before: source.read(path) ?? '',
    after,
    fixed: fixed.get(path) ?? [],
  }));
  // A finding passed over early can be resolved by a later edit (moving Bash(*) to ask ends a
  // trifecta): report only what is still there after every edit.
  const left = new Set(baseline.findings.map(item => item.fingerprint));
  const open = (item: { finding: Finding }) => left.has(item.finding.fingerprint);
  return { edits, skipped: skipped.filter(open), manual: manual.filter(open) };
}

/** A unified diff of one edit, for review before writing. */
export function formatDiff(edit: FileEdit): string {
  const a = edit.before.split('\n');
  const b = edit.after.split('\n');
  // Longest common subsequence on lines; settings and workflow files are small.
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return `--- a/${edit.path}\n+++ b/${edit.path}\n@@ file too large to diff @@\n`;
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1)
    for (let j = m - 1; j >= 0; j -= 1)
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const ops: { kind: ' ' | '-' | '+'; text: string; ai: number; bi: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ kind: ' ', text: a[i]!, ai: i, bi: j });
      i += 1;
      j += 1;
    } else if (j < m && (i === n || table[i]![j + 1]! >= table[i + 1]![j]!)) {
      ops.push({ kind: '+', text: b[j]!, ai: i, bi: j });
      j += 1;
    } else {
      ops.push({ kind: '-', text: a[i]!, ai: i, bi: j });
      i += 1;
    }
  }
  const out = [`--- a/${edit.path}`, `+++ b/${edit.path}`];
  const context = 3;
  let k = 0;
  while (k < ops.length) {
    if (ops[k]!.kind === ' ') {
      k += 1;
      continue;
    }
    const start = Math.max(0, k - context);
    let end = k;
    let quiet = 0;
    while (end < ops.length && quiet <= context * 2) {
      quiet = ops[end]!.kind === ' ' ? quiet + 1 : 0;
      end += 1;
    }
    end = Math.min(ops.length, end - Math.max(0, quiet - context));
    const hunk = ops.slice(start, end);
    const aStart = hunk[0]!.ai + 1;
    const bStart = hunk[0]!.bi + 1;
    const aCount = hunk.filter(op => op.kind !== '+').length;
    const bCount = hunk.filter(op => op.kind !== '-').length;
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of hunk) out.push(`${op.kind}${op.text}`);
    k = end;
  }
  return `${out.join('\n')}\n`;
}
