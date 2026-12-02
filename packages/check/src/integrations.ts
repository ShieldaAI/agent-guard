import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { stringify } from 'yaml';
import { authority, describeLevel } from './authority.js';
import { escapeMd, RULES_URI, TOOL_NAME, TOOL_VERSION } from './report.js';
import { RULES_BY_ID } from './rules/index.js';
import {
  CAPABILITIES,
  CAPABILITY_LABELS,
  SEVERITY_ORDER,
  type Finding,
  type ScanResult,
  type Severity,
} from './types.js';

// Report formats for platforms other than GitHub: GitLab merge requests and the Backstage
// software catalog. Each takes a finished scan and writes nothing but its own format.

const CODE_QUALITY_SEVERITY: Readonly<Record<Severity, string>> = {
  critical: 'blocker',
  high: 'critical',
  medium: 'major',
  low: 'minor',
  info: 'info',
};

function title(finding: Finding): string {
  return RULES_BY_ID[finding.ruleId]?.title ?? finding.origin?.title ?? finding.ruleId;
}
/** Escapes `[`, `]`, `!`, `<` and `>`: enough that repository text cannot form a link, an image or HTML. */
function escapeLinks(text: string): string {
  return text.replace(/[\\[\]!<>]/g, char => `\\${char}`);
}
/** Markdown escaping plus GitLab's references (`@user`, `#1`, `!1`, `&1`, `$1`, `%1`, `~label`). */
export function escapeGitlab(text: string): string {
  return escapeMd(text).replace(
    /(^|[^\\])([@#&$%~])(?=[\w"'])/g,
    (_whole, before: string, char: string) => `${before}\\${char}`,
  );
}
function line(finding: Finding): number {
  return Math.max(1, finding.location.line);
}

/**
 * GitLab Code Quality report (`artifacts:reports:codequality`), shown in the merge request
 * widget on every GitLab tier. GitLab compares it with the target branch's report by
 * fingerprint, so pass every finding, not only those a change added.
 */
export function formatGitlabCodeQuality(findings: readonly Finding[]): string {
  const issues = findings.map(finding => ({
    type: 'issue',
    check_name: finding.ruleId,
    // Messages quote repository files. Only what could make a link, an image or HTML is
    // escaped, so a plain-text view shows few backslashes.
    description: escapeLinks(
      `${finding.ruleId} ${title(finding)}: ${finding.message}${finding.fix ? ` Fix: ${finding.fix}` : ''}`,
    ),
    categories: ['Security'],
    severity: CODE_QUALITY_SEVERITY[finding.severity],
    fingerprint: createHash('md5').update(finding.fingerprint).digest('hex'),
    location: { path: finding.location.file, lines: { begin: line(finding) } },
  }));
  return `${JSON.stringify(issues, null, 2)}\n`;
}

const SAST_SEVERITY: Readonly<Record<Severity, string>> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
  info: 'Info',
};

/** A UUID derived from a fingerprint, so a finding keeps its ID from one scan to the next. */
function stableId(fingerprint: string): string {
  const hex = createHash('sha256').update(`agent-guard-check:${fingerprint}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function gitlabTime(time: Date): string {
  return time.toISOString().slice(0, 19);
}

/**
 * GitLab SAST security report (`artifacts:reports:sast`, schema 15.2.5): findings appear in
 * the merge request security widget and the vulnerability report (GitLab Ultimate).
 */
export function formatGitlabSast(
  findings: readonly Finding[],
  times: { start: Date; end: Date } = { start: new Date(), end: new Date() },
): string {
  const tool = {
    id: 'agent-guard-check',
    name: 'Agent Guard Check',
    version: TOOL_VERSION,
    vendor: { name: 'Shielda' },
  };
  const report = {
    version: '15.2.5',
    scan: {
      analyzer: { ...tool, url: 'https://github.com/ShieldaAI/agent-guard/tree/main/packages/check' },
      scanner: tool,
      type: 'sast',
      start_time: gitlabTime(times.start),
      end_time: gitlabTime(times.end),
      status: 'success',
    },
    vulnerabilities: findings.map(finding => {
      const rule = RULES_BY_ID[finding.ruleId];
      return {
        id: stableId(finding.fingerprint),
        name: escapeGitlab(title(finding)).slice(0, 255),
        description: escapeGitlab(finding.message),
        severity: SAST_SEVERITY[finding.severity],
        ...(finding.fix ? { solution: escapeGitlab(finding.fix) } : {}),
        identifiers: [
          {
            type: 'agent_guard_check_rule',
            name: finding.ruleId,
            value: finding.ruleId,
            ...(rule ? { url: `${RULES_URI}#${finding.ruleId.toLowerCase()}` } : {}),
          },
        ],
        location: { file: finding.location.file, start_line: line(finding) },
      };
    }),
  };
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** Options for `formatBackstage()`. */
export interface BackstageOptions {
  /** Entity reference of the component the agents belong to. Default `component:default/<folder name>`. */
  component?: string;
  /** Owner for agents whose review record names none Backstage can use. Default `unknown`. */
  owner?: string;
}

// Each part as Backstage requires: 1-63 characters, letters or digits at both ends.
const ENTITY_PART = '[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?';
const ENTITY_REF = new RegExp(`^(?:[A-Za-z]+:)?(?:${ENTITY_PART}\\/)?${ENTITY_PART}$`);
const ANNOTATION = 'agent-guard.shielda.ai';

/** True when `value` is a Backstage entity reference such as `group:default/platform` or `platform`. */
export function isEntityRef(value: string): boolean {
  return value.length <= 255 && ENTITY_REF.test(value);
}
/**
 * The catalog owner for a review record's owner: an entity reference as it is, a GitHub team
 * (`@org/team`) as `group:default/team` and a GitHub user (`@name`) as `user:default/name`, the
 * names Backstage's GitHub organization import gives them. Anything else is not used.
 */
export function ownerRef(owner: string): string | undefined {
  const team = /^@[A-Za-z0-9-]{1,39}\/([A-Za-z0-9._-]{1,63})$/.exec(owner);
  if (team) return isEntityRef(team[1]!) ? `group:default/${team[1]!.toLowerCase()}` : undefined;
  const user = /^@([A-Za-z0-9-]{1,39})$/.exec(owner);
  if (user) return isEntityRef(user[1]!) ? `user:default/${user[1]!.toLowerCase()}` : undefined;
  return isEntityRef(owner) ? owner : undefined;
}
/**
 * `text` without the characters `keep` rejects at either end. A loop, because a pattern such as
 * `[^a-z0-9]+$` retries from every position of a long run and takes quadratic time on names that
 * come from the scanned repository.
 */
function trimEnds(text: string, keep: (char: string) => boolean): string {
  let start = 0;
  let end = text.length;
  while (start < end && !keep(text[start]!)) start++;
  while (end > start && !keep(text[end - 1]!)) end--;
  return text.slice(start, end);
}
const letterOrDigit = (char: string): boolean => (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9');
const notDash = (char: string): boolean => char !== '-';

/** A Backstage entity name (at most 63 characters of `[A-Za-z0-9._-]`, letters or digits at both ends). */
function entityName(...parts: string[]): string {
  const slug = trimEnds(
    parts
      .join('-')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-'),
    letterOrDigit,
  ).replace(/-{2,}/g, '-');
  return slug || 'agent';
}
function bounded(name: string, id: string): string {
  // Names must be unique in the catalog and short: a hash of the agent ID keeps both.
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 8);
  const head = trimEnds(name.slice(0, 63 - hash.length - 1), letterOrDigit);
  return `${head || 'agent'}-${hash}`;
}
/** A Backstage tag: lowercase letters, digits and `:+#`, in words joined by `-`, at most 63 characters. */
function tag(text: string): string {
  const words = trimEnds(text.toLowerCase().replace(/[^a-z0-9:+#]+/g, '-'), notDash);
  return trimEnds(words.slice(0, 63), notDash) || 'agent';
}
function plainText(text: string): string {
  // Catalog fields are shown in a web page: keep them to one line of ordinary text.
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]+/g, ' ').trim();
}

/**
 * Backstage catalog entities: one `Resource` of type `ai-agent` per agent, with what it can
 * do as tags and annotations, linked to its component with `dependencyOf`. Register the file
 * as a catalog location, or commit it next to `catalog-info.yaml`. Owners come from
 * `.agc-reviews.yaml` when a review record names one.
 */
export function formatBackstage(result: ScanResult, options: BackstageOptions = {}): string {
  const folder = entityName(basename(result.root));
  const component = options.component ?? `component:default/${folder}`;
  const fallbackOwner = options.owner ?? 'unknown';
  const componentName = component.replace(/^.*[:/]/, '');
  const documents = result.agents.map(agent => {
    const states = authority(agent);
    const reachable = CAPABILITIES.filter(capability => states[capability].value !== 'no');
    const unattended = reachable.filter(capability => states[capability].approval === 'auto');
    // The agent's own findings, and those in the file that defines it (a wildcard allow in its
    // settings is about the file, not one agent).
    const findings = result.findings.filter(
      finding =>
        finding.agentId === agent.id ||
        (finding.agentId === undefined && finding.location.file === agent.location.file),
    );
    const counts = Object.fromEntries(
      [...SEVERITY_ORDER].reverse().map(severity => [severity, findings.filter(f => f.severity === severity).length]),
    );
    const review = result.reviews?.find(entry => entry.agents.includes(agent.id));
    const owner = (review && ownerRef(review.owner)) ?? fallbackOwner;
    const capabilities = reachable
      .map(capability => `${CAPABILITY_LABELS[capability]}: ${describeLevel(states[capability])}`)
      .join('; ');
    return {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Resource',
      metadata: {
        name: bounded(entityName(componentName, agent.name), agent.id),
        title: plainText(agent.name).slice(0, 200),
        description: plainText(
          capabilities
            ? `AI agent defined in ${agent.location.file}. ${capabilities}.`
            : `AI agent defined in ${agent.location.file}.`,
        ).slice(0, 1000),
        tags: [
          ...new Set(['ai-agent', tag(agent.kind), ...unattended.map(c => tag(`no-approval-${CAPABILITY_LABELS[c]}`))]),
        ],
        annotations: {
          [`${ANNOTATION}/agent-id`]: agent.id,
          [`${ANNOTATION}/defined-in`]: `${agent.location.file}:${Math.max(1, agent.location.line)}`,
          [`${ANNOTATION}/capabilities`]: JSON.stringify(
            Object.fromEntries(reachable.map(capability => [capability, describeLevel(states[capability])])),
          ),
          [`${ANNOTATION}/findings`]: JSON.stringify(counts),
          [`${ANNOTATION}/runtime-checks`]: [...new Set(agent.mediators.map(m => m.kind))].join(',') || 'none',
          [`${ANNOTATION}/scanned-by`]: `${TOOL_NAME} ${TOOL_VERSION}`,
          ...(review ? { [`${ANNOTATION}/review-by`]: review.reviewBy } : {}),
        },
      },
      spec: {
        type: 'ai-agent',
        owner,
        dependencyOf: [component],
      },
    };
  });
  return documents.map(document => `---\n${stringify(document, { lineWidth: 0 })}`).join('');
}
