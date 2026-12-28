import type { Agent, Capability, CapabilityState, Finding, Mediator, ScanResult, Severity } from './types.js';
import { CAPABILITIES, CAPABILITY_LABELS, SEVERITY_ORDER } from './types.js';
import { authority, describeLevel } from './authority.js';
import { RULES, RULES_BY_ID } from './rules/index.js';
import type { ReviewChange, ScanDiff } from './scan.js';
import { readFileSync } from 'node:fs';
import { isRecord, oneLine } from './text.js';

export const TOOL_NAME = 'agent-guard-check';
/** The package version, read once from package.json next to dist/. */
export const TOOL_VERSION: string = (() => {
  try {
    const data = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as unknown;
    return isRecord(data) && typeof data['version'] === 'string' ? data['version'] : 'unknown';
  } catch {
    return 'unknown';
  }
})();
const INFO_URI = 'https://github.com/ShieldaAI/agent-guard/tree/main/packages/check';
export const RULES_URI = 'https://github.com/ShieldaAI/agent-guard/blob/main/packages/check/docs/rules.md';

function counts(findings: readonly Finding[]): string {
  const parts = [...SEVERITY_ORDER]
    .reverse()
    .map(severity => [severity, findings.filter(f => f.severity === severity).length] as const)
    .filter(([, n]) => n > 0)
    .map(([severity, n]) => `${n} ${severity}`);
  return parts.length ? parts.join(', ') : 'no findings';
}

/** Which evidence the scan used, in one line. */
function modes(result: ScanResult): string {
  const parts = ['repository files'];
  if (result.modes.agentGuard.length)
    parts.push(
      `Agent Guard records (${result.modes.agentGuard.map(file => `${file.path} [${file.kind}]`).join(', ')})`,
    );
  if (result.modes.live) parts.push(`live Agent Map (${result.modes.live.url})`);
  return parts.join(' + ');
}

function where(finding: Finding): string {
  return `${finding.location.file}:${finding.location.line}`;
}

/**
 * Findings that say the same thing in several files (the same `allowed-tools: Bash` in fifty
 * skills) as one entry with its other places. Only text reports group; JSON and SARIF keep one
 * result per place, and every finding still counts and gates on its own.
 */
export function groupFindings(findings: readonly Finding[]): { finding: Finding; also: Finding[] }[] {
  const groups = new Map<string, { finding: Finding; also: Finding[] }>();
  for (const finding of findings) {
    // Notes with the same fix are one entry even when each names its own agent: eleven agents with
    // the same model alias are one thing to know, not eleven.
    const message = finding.severity === 'info' && finding.fix ? '' : finding.message;
    const key = `${finding.ruleId}\0${finding.severity}\0${finding.confidence}\0${message}\0${finding.fix ?? ''}`;
    const group = groups.get(key);
    if (group) group.also.push(finding);
    else groups.set(key, { finding, also: [] });
  }
  return [...groups.values()];
}

/** Where a group of findings is: the first place, then how many more and the first few of them. */
function whereAll(group: { finding: Finding; also: readonly Finding[] }): string {
  if (!group.also.length) return where(group.finding);
  const files = [...new Set(group.also.map(item => item.location.file))];
  const shown = files.slice(0, 3).join(', ');
  return `${where(group.finding)} and ${group.also.length} more (${shown}${files.length > 3 ? ', …' : ''})`;
}

const order = (item: string) => {
  const at = (CAPABILITIES as readonly string[]).indexOf(item);
  return at < 0 ? CAPABILITIES.length : at;
};
const list = (items: readonly string[]) =>
  items.length ? [...items].sort((a, b) => order(a) - order(b)).join(', ') : 'nothing';

/**
 * One review record change in words: the date and owner it sets, what it approves (and what it
 * approved before), and what the agent can do now, so a renewal is read as an approval of access.
 */
export function describeReviewChange(change: ReviewChange): {
  status: 'added' | 'removed' | 'changed';
  reviewBy: string;
  owner: string;
  approves: string;
  current: string;
  /** `current` item by item: whether it is only possible, and whether the record approves it. */
  currentItems: { capability: string; maybe: boolean; approved: boolean }[];
} {
  const { before, after } = change;
  const maybe = new Set(change.maybe ?? []);
  const currentItems = change.current.map(capability => ({
    capability,
    maybe: maybe.has(capability),
    // A removed record approves nothing to compare with: its line shows what the agent can do.
    approved: after ? after.capabilities.includes(capability) : true,
  }));
  const current = currentItems.length
    ? currentItems
        .map(item => `${item.capability}${item.maybe ? ' (maybe)' : ''}${item.approved ? '' : ' (not approved)'}`)
        .join(', ')
    : 'nothing';
  if (!after)
    return {
      status: 'removed',
      reviewBy: `${before!.reviewBy} → removed`,
      owner: before!.owner,
      approves: `was ${list(before!.capabilities)}`,
      current,
      currentItems,
    };
  const sameCaps = before && [...before.capabilities].sort().join() === [...after.capabilities].sort().join();
  return {
    status: before ? 'changed' : 'added',
    reviewBy: before && before.reviewBy !== after.reviewBy ? `${before.reviewBy} → ${after.reviewBy}` : after.reviewBy,
    owner: before && before.owner !== after.owner ? `${before.owner} → ${after.owner}` : after.owner,
    approves: !before
      ? list(after.capabilities)
      : sameCaps
        ? `${list(after.capabilities)} (unchanged)`
        : `${list(after.capabilities)} (was ${list(before.capabilities)})`,
    current,
    currentItems,
  };
}

/** What the agent can do now, in Markdown: anything the record does not approve is in bold. */
function markdownCurrent(items: ReturnType<typeof describeReviewChange>['currentItems']): string {
  if (!items.length) return 'nothing';
  return items
    .map(item => {
      const text = escapeMd(`${item.capability}${item.maybe ? ' (maybe)' : ''}`);
      return item.approved ? text : `**${text}** (not approved)`;
    })
    .join(', ');
}

/** The review record that speaks for an agent, as the scan read it. */
function reviewOf(result: ScanResult, agent: Agent) {
  const covering = (result.reviews ?? []).filter(item => item.agents.includes(agent.id));
  return (
    covering.find(item => item.agent === agent.id) ?? covering.find(item => item.agent === agent.name) ?? covering[0]
  );
}

/** `mcp__github__*` grants what `mcp__github` grants (the whole server): shown once, as the shorter form. */
function sameVia(via: string): string {
  return /^mcp__.+__\*$/.test(via) ? via.slice(0, -3) : via;
}

/**
 * Servers the scan knows nothing about, when they are the only path to four or more capabilities.
 * They could do anything: one line says so, not one per capability.
 */
export function unknownServers(states: Record<Capability, CapabilityState>): {
  servers: readonly string[];
  covers: (state: CapabilityState) => boolean;
} {
  const only = (state: CapabilityState): string | undefined => {
    const via = [...new Set(state.grants.map(grant => sameVia(grant.via)))];
    return state.value === 'unknown' && via.length === 1 && via[0]!.startsWith('mcp__') ? via[0] : undefined;
  };
  const seen = CAPABILITIES.map(capability => only(states[capability])).filter(item => item !== undefined);
  const servers = [...new Set(seen)].filter(server => seen.filter(item => item === server).length >= 4);
  return { servers, covers: state => servers.includes(only(state) ?? '') };
}

function authorityLines(agent: Agent): string[] {
  const a = authority(agent);
  const lines: string[] = [];
  const folded = unknownServers(a);
  for (const server of folded.servers)
    lines.push(
      `${'not known'.padEnd(22)} ${'see its server'.padEnd(19)} what the tools of ${server} do is not in these files`,
    );
  for (const capability of CAPABILITIES) {
    const state = a[capability];
    if (state.value === 'no' || folded.covers(state)) continue;
    const ordered = [...state.grants].sort((a, b) => (a.approval === b.approval ? 0 : a.approval === 'auto' ? -1 : 1));
    const via = [...new Set(ordered.map(grant => sameVia(grant.via)))].slice(0, 3).join(', ');
    lines.push(`${CAPABILITY_LABELS[capability].padEnd(22)} ${describeLevel(state).padEnd(19)} via ${via}`);
  }
  return lines;
}

/** What an empty scan says: which files it looked for, so "no findings" is not read as "all clear". */
export const NOTHING_FOUND: readonly string[] = [
  'No agent configuration found here. Looked for:',
  '  Claude Code   .claude/settings.json, .claude/settings.local.json, .mcp.json, CLAUDE.md, .claude/agents/, skills',
  '  Codex         .codex/config.toml, AGENTS.md',
  '  Gemini CLI    .gemini/settings.json, GEMINI.md',
  '  Cursor        .cursor/mcp.json, .cursor/cli.json, .cursor/hooks.json, .cursor/rules/, .cursorrules',
  '  VS Code       .vscode/mcp.json, .vscode/settings.json, .github/agents/, .github/copilot-instructions.md',
  '  Others        opencode.json, .kiro/, .windsurf/rules/, .aider.conf.yml, .zed/settings.json',
  '  CI            agents run from .github/workflows/*.yml and gh-aw workflows',
  'Scan another folder with: agent-guard-check <path>. Add your own settings with --include-user.',
];

/** A runtime check and the calls it sees: `pre-tool-hook (Bash)`, `agent-guard (server guard)`. */
function describeMediator(mediator: Mediator): string {
  if (mediator.kind === 'pre-tool-hook') {
    const matcher = (mediator.matcher ?? '').trim();
    return `pre-tool-hook (${matcher === '' || matcher === '*' ? 'every tool' : oneLine(matcher)})`;
  }
  return mediator.server === undefined ? mediator.kind : `${mediator.kind} (server ${oneLine(mediator.server)})`;
}

/** The first lines of a change report: what it added, and whether any capability widened. */
export function diffHeadline(diff: ScanDiff): string[] {
  if (!diff.added.length && !diff.widened.length)
    return ['No agent gained authority in this change, and it adds no findings.'];
  const added = diff.added.length
    ? `This change adds ${diff.added.length} finding(s): ${counts(diff.added)}.`
    : 'This change adds no findings.';
  return [
    added,
    diff.widened.length ? 'Authority widened by this change:' : 'No capability widened; the new findings are below.',
  ];
}

/** Plain text for a terminal. */
export function formatText(result: ScanResult, diff?: ScanDiff): string {
  const out: string[] = [];
  out.push(`${TOOL_NAME} ${TOOL_VERSION}: ${result.agents.length} agent(s), ${counts(result.findings)}`);
  out.push(`Evidence: ${modes(result)}`);
  for (const note of result.modes.live?.notes ?? []) out.push(`  note: ${note}`);
  if (diff) {
    out.push('');
    // The headline is about what the change made worse: new findings count even when no capability
    // level moved (bypassPermissions added next to an existing Bash(*) widens nothing but is critical).
    for (const line of diffHeadline(diff)) out.push(line);
    for (const change of diff.widened)
      out.push(
        `  ${change.agent.name}: ${CAPABILITY_LABELS[change.capability]} ${change.before ? describeLevel(change.before) : 'no'} -> ${describeLevel(change.after)}`,
      );
    if (diff.reviews.length) out.push('Review records changed by this change:');
    for (const change of diff.reviews) {
      const item = describeReviewChange(change);
      out.push(
        `  ${change.agent} (${item.status}): review by ${item.reviewBy}; owner ${item.owner}; approves ${item.approves}; can do now without asking: ${item.current}`,
      );
    }
    if (diff.resolved.length) out.push(`Resolved by this change: ${diff.resolved.length} finding(s).`);
  }
  for (const agent of result.agents) {
    const lines = authorityLines(agent);
    out.push('');
    out.push(`${agent.name}  (${agent.location.file})`);
    if (!lines.length) out.push('  no risky capabilities found');
    for (const line of lines) out.push(`  ${line}`);
    if (agent.kind !== 'subagent')
      out.push(
        `  runtime check: ${agent.mediators.length ? [...new Set(agent.mediators.map(describeMediator))].join(', ') : 'none'}`,
      );
    const review = reviewOf(result, agent);
    if (review)
      out.push(`  review: owner ${review.owner}, due ${review.reviewBy}, approved ${list(review.capabilities)}`);
  }
  const shown = diff ? diff.added : result.findings;
  if (shown.length) {
    out.push('');
    out.push(diff ? 'New findings:' : 'Findings:');
    for (const group of groupFindings(shown)) {
      const { finding } = group;
      const confidence = finding.confidence === 'low' ? ' (low confidence)' : '';
      out.push(`  ${finding.severity.toUpperCase().padEnd(8)} ${finding.ruleId}  ${whereAll(group)}${confidence}`);
      out.push(`           ${finding.message}`);
      if (finding.fix) out.push(`           Fix: ${finding.fix}`);
    }
  }
  if (!diff && !result.agents.length && !result.findings.length && !result.suppressed.length && !result.errors.length)
    out.push('', ...NOTHING_FOUND);
  if (result.suppressed.length)
    out.push('', `Suppressed: ${result.suppressed.length} (see --format json for reasons).`);
  for (const error of result.errors) out.push(`Could not read ${error.file}: ${error.message}`);
  // Names, paths and messages come from repository files: one entry is exactly one log line.
  return `${out.map(oneLine).join('\n')}\n`;
}

const ICON: Readonly<Record<Severity, string>> = { critical: '🔴', high: '🟠', medium: '🟡', low: '⚪', info: 'ℹ️' };

/**
 * Escapes untrusted text for a Markdown table cell: line breaks and controls become spaces, backslashes
 * are escaped first, then the characters that end a cell, open HTML or start formatting. A word joiner
 * (U+2060) after `@`, `#` and `:` stops GitHub from turning the text into a mention, a reference or a
 * link. Untrusted text is never put in code spans, where backslashes are literal.
 */
export function escapeMd(text: string): string {
  return oneLine(text)
    .replace(/\\/g, '\\\\')
    .replace(/([|<>`*_[\]~!])/g, '\\$1')
    .replace(/([@#])(?=\w)/g, '$1\u2060')
    .replace(/:\/\//g, ':\u2060//')
    .replace(/\bwww\./gi, match => `${match.slice(0, 3)}\u2060.`);
}

/** A pull-request comment. With a diff it shows only what the change made worse. */
export function formatMarkdown(result: ScanResult, diff?: ScanDiff): string {
  const out: string[] = [];
  const shown = diff ? diff.added : result.findings;
  const reviewNote = diff?.reviews.length ? `, ${diff.reviews.length} review record(s) changed` : '';
  const title = diff
    ? diff.widened.length || diff.added.length
      ? `${diffHeadline(diff)[0]!.replace(/\.$/, '')}; ${diff.widened.length ? `${diff.widened.length} capability level(s) widened` : 'no capability widened'}${reviewNote}`
      : `No agent gained authority in this change${reviewNote}`
    : `${result.agents.length} agent(s), ${counts(result.findings)}`;
  out.push(`### Agent Guard Check: ${title}`);
  out.push('', `_Evidence: ${escapeMd(modes(result))}_`);
  if (diff?.widened.length) {
    out.push('', '| Agent | Capability | Before | After | Via |', '| --- | --- | --- | --- | --- |');
    for (const change of diff.widened) {
      // Show the grants that produced the new level: no-approval grants first, one entry per path.
      const relevant = change.after.grants.filter(
        grant => change.after.approval !== 'auto' || grant.approval === 'auto',
      );
      const seen = new Set<string>();
      const via = relevant
        .filter(grant => !seen.has(sameVia(grant.via)) && seen.add(sameVia(grant.via)))
        .slice(0, 2)
        .map(grant => `${escapeMd(grant.via)} (${escapeMd(grant.location.file)}:${grant.location.line})`)
        .join(', ');
      out.push(
        `| ${escapeMd(change.agent.name)} | ${CAPABILITY_LABELS[change.capability]} | ${change.before ? describeLevel(change.before) : 'no'} | **${describeLevel(change.after)}** | ${via} |`,
      );
    }
  }
  if (diff?.reviews.length) {
    out.push(
      '',
      '| Review record | Change | Review by | Owner | Approves | Can do now without asking |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const change of diff.reviews) {
      const item = describeReviewChange(change);
      out.push(
        `| ${escapeMd(change.agent)} | ${item.status} | ${escapeMd(item.reviewBy)} | ${escapeMd(item.owner)} | ${escapeMd(item.approves)} | ${markdownCurrent(item.currentItems)} |`,
      );
    }
  }
  if (shown.length) {
    out.push('', '| | Rule | Where | Finding | Fix |', '| --- | --- | --- | --- | --- |');
    for (const group of groupFindings(shown)) {
      const { finding } = group;
      out.push(
        `| ${ICON[finding.severity]} ${finding.severity} | ${escapeMd(finding.ruleId)} | ${escapeMd(whereAll(group))} | ${escapeMd(finding.message)}${finding.confidence === 'low' ? ' _(low confidence)_' : ''} | ${escapeMd(finding.fix ?? '')} |`,
      );
    }
  }
  if (diff?.resolved.length) out.push('', `Resolved by this change: ${diff.resolved.length} finding(s).`);
  if (result.errors.length)
    out.push('', ...result.errors.map(error => `- Could not read ${escapeMd(error.file)}: ${escapeMd(error.message)}`));
  return `${out.join('\n')}\n`;
}

const SARIF_LEVEL: Readonly<Record<Severity, 'error' | 'warning' | 'note'>> = {
  critical: 'error',
  high: 'error',
  medium: 'warning',
  low: 'note',
  info: 'note',
};
const SECURITY_SEVERITY: Readonly<Record<Severity, string>> = {
  critical: '9.5',
  high: '8.0',
  medium: '5.5',
  low: '3.0',
  info: '1.0',
};

/** SARIF 2.1.0 for GitHub code scanning and other tools. */
export function formatSarif(result: ScanResult, findings: readonly Finding[] = result.findings): string {
  const own = findings.filter(finding => !finding.origin);
  const imported = new Map<string, Finding[]>();
  for (const finding of findings)
    if (finding.origin) imported.set(finding.origin.tool, [...(imported.get(finding.origin.tool) ?? []), finding]);
  const location = (finding: Finding) => [
    {
      physicalLocation: {
        artifactLocation: { uri: finding.location.file },
        region: { startLine: Math.max(1, finding.location.line) },
      },
    },
  ];
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: TOOL_NAME,
            version: TOOL_VERSION,
            informationUri: INFO_URI,
            rules: RULES.map(rule => ({
              id: rule.id,
              name: rule.id.replace(/-/g, ''),
              shortDescription: { text: rule.title },
              fullDescription: { text: rule.help },
              helpUri: `${RULES_URI}#${rule.id.toLowerCase()}`,
              defaultConfiguration: { level: SARIF_LEVEL[rule.severity] },
              properties: {
                tags: ['security', 'ai-agents', ...rule.owasp],
                'security-severity': SECURITY_SEVERITY[rule.severity],
                precision: rule.confidence === 'high' ? 'high' : 'medium',
              },
            })),
          },
        },
        results: own.map(finding => ({
          ruleId: finding.ruleId,
          ruleIndex: RULES.findIndex(rule => rule.id === finding.ruleId),
          level: SARIF_LEVEL[finding.severity],
          message: { text: finding.fix ? `${finding.message} Fix: ${finding.fix}` : finding.message },
          locations: location(finding),
          partialFingerprints: { 'agcFingerprint/v1': finding.fingerprint },
          properties: {
            severity: finding.severity,
            confidence: finding.confidence,
            'security-severity': SECURITY_SEVERITY[finding.severity],
            ...(finding.agentId ? { agent: finding.agentId } : {}),
          },
        })),
      },
      // Imported findings keep their own tool's run, as SARIF expects.
      ...[...imported].map(([tool, items]) => {
        const ids = [...new Set(items.map(finding => finding.ruleId.slice(tool.length + 1)))];
        return {
          tool: { driver: { name: tool, rules: ids.map(id => ({ id })) } },
          results: items.map(finding => {
            const id = finding.ruleId.slice(tool.length + 1);
            return {
              ruleId: id,
              ruleIndex: ids.indexOf(id),
              level: SARIF_LEVEL[finding.severity],
              message: { text: finding.message },
              locations: location(finding),
              partialFingerprints: { 'agcFingerprint/v1': finding.fingerprint },
              properties: { severity: finding.severity, 'security-severity': SECURITY_SEVERITY[finding.severity] },
            };
          }),
        };
      }),
    ],
  };
  return `${JSON.stringify(sarif, null, 2)}\n`;
}

/** Machine-readable output with each agent's computed authority. */
export function formatJson(result: ScanResult, diff?: ScanDiff): string {
  const agents = result.agents.map(agent => ({
    id: agent.id,
    kind: agent.kind,
    name: agent.name,
    location: agent.location,
    headless: agent.headless,
    mediators: agent.mediators,
    authority: Object.fromEntries(
      CAPABILITIES.map(capability => {
        const state = authority(agent)[capability];
        return [
          capability,
          {
            value: state.value,
            approval: state.approval,
            via: state.grants.map(g => ({ via: g.via, approval: g.approval, location: g.location })),
          },
        ];
      }),
    ),
  }));
  const body = {
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    summary: Object.fromEntries(
      [...SEVERITY_ORDER].reverse().map(s => [s, result.findings.filter(f => f.severity === s).length]),
    ),
    agents,
    findings: result.findings.map(finding => ({
      ...finding,
      title: RULES_BY_ID[finding.ruleId]?.title ?? finding.origin?.title,
    })),
    suppressed: result.suppressed,
    errors: result.errors,
    stats: result.stats,
    modes: result.modes,
    reviews: result.reviews ?? [],
    ...(diff
      ? {
          diff: {
            added: diff.added.map(f => f.fingerprint),
            resolved: diff.resolved.map(f => f.fingerprint),
            widened: diff.widened.map(change => ({
              agent: change.agent.id,
              capability: change.capability,
              before: change.before ? describeLevel(change.before) : 'no',
              after: describeLevel(change.after),
            })),
            reviews: diff.reviews.map(change => ({
              agent: change.agent,
              before: change.before
                ? {
                    owner: change.before.owner,
                    reviewBy: change.before.reviewBy,
                    capabilities: change.before.capabilities,
                  }
                : null,
              after: change.after
                ? {
                    owner: change.after.owner,
                    reviewBy: change.after.reviewBy,
                    capabilities: change.after.capabilities,
                  }
                : null,
              current: change.current,
              maybe: change.maybe,
            })),
          },
        }
      : {}),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/**
 * An auditor's inventory: every agent, what it can do and through what, every MCP server, and
 * the finding count, without finding text. Stable across runs for the same files.
 */
export function formatInventory(result: ScanResult): string {
  const body = {
    kind: 'agent-guard-check-inventory',
    schemaVersion: 1,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    evidence: {
      files: true,
      agentGuard: result.modes.agentGuard,
      live: result.modes.live ? { url: result.modes.live.url } : null,
    },
    agents: result.agents.map(agent => {
      const states = authority(agent);
      const mine = result.findings.filter(finding => finding.agentId === agent.id);
      return {
        id: agent.id,
        kind: agent.kind,
        name: agent.name,
        definedIn: agent.location,
        headless: agent.headless,
        runtimeChecks: [...new Set(agent.mediators.map(mediator => mediator.kind))],
        capabilities: Object.fromEntries(
          CAPABILITIES.filter(capability => states[capability].value !== 'no').map(capability => {
            const state = states[capability];
            return [
              capability,
              {
                level: describeLevel(state),
                via: [...new Set(state.grants.map(grant => grant.via))].sort(),
              },
            ];
          }),
        ),
        tools: [...new Set(agent.grants.map(grant => grant.tool).filter((tool): tool is string => !!tool))].sort(),
        findings: Object.fromEntries(
          [...SEVERITY_ORDER].reverse().map(severity => [severity, mine.filter(f => f.severity === severity).length]),
        ),
      };
    }),
    summary: Object.fromEntries(
      [...SEVERITY_ORDER].reverse().map(s => [s, result.findings.filter(f => f.severity === s).length]),
    ),
    suppressed: result.suppressed.length,
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}
