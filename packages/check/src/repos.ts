import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatInventory, TOOL_NAME, TOOL_VERSION } from './report.js';
import { RULES_BY_ID } from './rules/index.js';
import { scan } from './scan.js';
import { DEFAULT_CONFIG, parseConfig, type CheckConfig } from './config.js';
import { DirectorySource } from './source.js';
import { SEVERITY_ORDER, type Finding, type ScanResult, type Severity } from './types.js';
import { oneLine } from './text.js';

// --repos: one scan per git checkout in a folder, for an organisation-wide view. Each
// repository is read with its own .agc.yaml, as a scan of that repository alone would be.

/** One repository's result in a `--repos` run. */
export interface RepoResult {
  /** The folder name under the scanned directory. */
  readonly name: string;
  readonly result: ScanResult;
  /** The repository's own settings (`.agc.yaml`), or the defaults when it has none or it is invalid. */
  readonly config: CheckConfig;
  /** The repository has a `.agc.yaml` that could not be parsed (a scan of it alone exits 2). */
  readonly configInvalid: boolean;
}

/** Most repositories one run reads; past it the run stops with an error instead of a partial answer. */
export const MAX_REPOS = 5_000;

/**
 * The git checkouts directly inside `dir` (folders holding `.git`), sorted by name. Links are
 * not followed, so a link to elsewhere on the disk is never scanned.
 */
export function findRepos(dir: string): string[] {
  const root = resolve(dir);
  const names = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .filter(name => lstatSync(join(root, name, '.git'), { throwIfNoEntry: false }) !== undefined)
    .sort();
  if (names.length > MAX_REPOS) throw new Error(`${dir} holds more than ${MAX_REPOS} repositories; split the run`);
  return names;
}

/** Scans each repository; `onEach` sees progress. */
export function scanRepos(dir: string, onEach?: (name: string, index: number, total: number) => void): RepoResult[] {
  const root = resolve(dir);
  const names = findRepos(root);
  return names.map((name, index) => {
    onEach?.(name, index, names.length);
    const path = join(root, name);
    const text = new DirectorySource(path).read('.agc.yaml');
    let config: CheckConfig | undefined = DEFAULT_CONFIG;
    try {
      if (text !== undefined) config = parseConfig(text);
    } catch {
      // The scan reads the file again and reports why it is invalid.
      config = undefined;
    }
    const result = scan({ root: path, ...(config ? { config } : {}) });
    return { name, result, config: config ?? DEFAULT_CONFIG, configInvalid: config === undefined };
  });
}

function counts(findings: readonly Finding[]): Record<Severity, number> {
  return Object.fromEntries(
    [...SEVERITY_ORDER].reverse().map(severity => [severity, findings.filter(f => f.severity === severity).length]),
  ) as Record<Severity, number>;
}
/** Rules by how many repositories they fire in, most first. */
function commonRules(repos: readonly RepoResult[]): { ruleId: string; repositories: number; findings: number }[] {
  const byRule = new Map<string, { repositories: Set<string>; findings: number }>();
  for (const { name, result } of repos)
    for (const finding of result.findings) {
      const entry = byRule.get(finding.ruleId) ?? { repositories: new Set<string>(), findings: 0 };
      entry.repositories.add(name);
      entry.findings += 1;
      byRule.set(finding.ruleId, entry);
    }
  return [...byRule]
    .map(([ruleId, entry]) => ({ ruleId, repositories: entry.repositories.size, findings: entry.findings }))
    .sort((a, b) => b.repositories - a.repositories || b.findings - a.findings || a.ruleId.localeCompare(b.ruleId));
}

/** A table with one row per repository that has agents, then the rules seen most often. */
export function formatReposText(repos: readonly RepoResult[]): string {
  const withAgents = repos.filter(repo => repo.result.agents.length > 0);
  const agents = withAgents.reduce((sum, repo) => sum + repo.result.agents.length, 0);
  const all = repos.flatMap(repo => repo.result.findings);
  const out = [
    `${TOOL_NAME} ${TOOL_VERSION}: ${repos.length} repositories, ${withAgents.length} with agents, ${agents} agent(s)`,
  ];
  if (withAgents.length) {
    const width = Math.min(40, Math.max(10, ...withAgents.map(repo => repo.name.length)));
    const header = ['repository'.padEnd(width), 'agents', 'critical', 'high', 'medium', 'low'];
    out.push('', header.join('  '));
    for (const { name, result } of withAgents) {
      const c = counts(result.findings);
      out.push(
        [
          oneLine(name).slice(0, width).padEnd(width),
          String(result.agents.length).padStart(6),
          String(c.critical).padStart(8),
          String(c.high).padStart(4),
          String(c.medium).padStart(6),
          String(c.low).padStart(3),
        ].join('  '),
      );
    }
    const total = counts(all);
    out.push('', `Findings: ${total.critical} critical, ${total.high} high, ${total.medium} medium, ${total.low} low.`);
    const top = commonRules(repos).slice(0, 10);
    if (top.length) {
      out.push('Most common:');
      for (const rule of top)
        out.push(
          `  ${rule.ruleId.padEnd(13)} ${String(rule.repositories).padStart(4)} repo(s)  ${RULES_BY_ID[rule.ruleId]?.title ?? ''}`,
        );
    }
  }
  const errors = repos.flatMap(repo => repo.result.errors.map(error => `${repo.name}/${error.file}: ${error.message}`));
  if (errors.length) out.push('', ...errors.map(error => `Could not read ${error}`));
  return `${out.map(oneLine).join('\n')}\n`;
}

/** Every repository's findings and counts, for dashboards and further processing. */
export function formatReposJson(repos: readonly RepoResult[]): string {
  const body = {
    kind: 'agent-guard-check-repos',
    schemaVersion: 1,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    summary: {
      repositories: repos.length,
      withAgents: repos.filter(repo => repo.result.agents.length > 0).length,
      agents: repos.reduce((sum, repo) => sum + repo.result.agents.length, 0),
      findings: counts(repos.flatMap(repo => repo.result.findings)),
    },
    rules: commonRules(repos),
    repositories: repos.map(({ name, result }) => ({
      name,
      agents: result.agents.map(agent => ({
        id: agent.id,
        kind: agent.kind,
        name: agent.name,
        definedIn: agent.location,
      })),
      summary: counts(result.findings),
      findings: result.findings.map(finding => ({
        ruleId: finding.ruleId,
        title: RULES_BY_ID[finding.ruleId]?.title,
        severity: finding.severity,
        confidence: finding.confidence,
        message: finding.message,
        file: finding.location.file,
        line: finding.location.line,
        ...(finding.agentId ? { agentId: finding.agentId } : {}),
        fingerprint: finding.fingerprint,
        ...(finding.fix ? { fix: finding.fix } : {}),
      })),
      suppressed: result.suppressed.length,
      errors: result.errors,
    })),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** Each repository's inventory (the `--format inventory` document) under its name. */
export function formatReposInventory(repos: readonly RepoResult[]): string {
  const body = {
    kind: 'agent-guard-check-inventory-set',
    schemaVersion: 1,
    tool: { name: TOOL_NAME, version: TOOL_VERSION },
    repositories: repos.map(({ name, result }) => ({ name, inventory: JSON.parse(formatInventory(result)) })),
  };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** A Markdown table, for an issue or a wiki page. Repository names are escaped. */
export function formatReposMarkdown(repos: readonly RepoResult[], escape: (text: string) => string): string {
  const withAgents = repos.filter(repo => repo.result.agents.length > 0);
  const out = [
    `## Agent permissions across ${repos.length} repositories`,
    '',
    `Repositories with agent configuration: ${withAgents.length}. Agents: ${withAgents.reduce((s, r) => s + r.result.agents.length, 0)}.`,
  ];
  if (withAgents.length) {
    out.push(
      '',
      '| Repository | Agents | Critical | High | Medium | Low |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
    );
    for (const { name, result } of withAgents) {
      const c = counts(result.findings);
      out.push(`| ${escape(name)} | ${result.agents.length} | ${c.critical} | ${c.high} | ${c.medium} | ${c.low} |`);
    }
    const top = commonRules(repos).slice(0, 10);
    if (top.length) {
      out.push('', '| Rule | Repositories | Title |', '| --- | ---: | --- |');
      for (const rule of top)
        out.push(`| ${rule.ruleId} | ${rule.repositories} | ${escape(RULES_BY_ID[rule.ruleId]?.title ?? '')} |`);
    }
  }
  const errors = repos.flatMap(repo => repo.result.errors.map(error => `${repo.name}/${error.file}: ${error.message}`));
  if (errors.length) out.push('', ...errors.map(error => `- Could not read ${escape(error)}`));
  return `${out.join('\n')}\n`;
}
