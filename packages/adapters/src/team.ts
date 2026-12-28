import { AdapterError } from './errors.js';

/** What a tool does to the world, in the five words the control page uses. */
export type ToolEffect = 'read' | 'change' | 'run' | 'send' | 'pay';
const EFFECTS: readonly ToolEffect[] = ['read', 'change', 'run', 'send', 'pay'];

/** How to talk about one tool to a person. Nothing here grants anything. */
export interface ToolWords {
  /** What an agent does with it, as it follows "can": `pay an invoice`, `read customer messages`. */
  does: string;
  effect: ToolEffect;
  /** Names for resource IDs: `{ 'site:production': 'the live shop' }`. Others are shown as they are. */
  names?: Readonly<Record<string, string>>;
  /** Every call needs its own yes: a person cannot say "and the next few like it". Default: only when `effect` is `pay`. */
  everyTime?: boolean;
}
/** One permission. A plain array of resource IDs means the agent may do it on its own. */
export interface PermissionRule {
  /** Exact resource IDs, or `['*']` for every one. */
  on: readonly string[];
  /** true: a person says yes to each call. A list: only for those resources. Default false. */
  ask?: boolean | readonly string[];
  /**
   * How many calls one agent may make on its own under this permission. After that a person is
   * asked for each. A resource list says how much one call may do; this says how often.
   */
  askAfter?: number;
  /** Why this is fine as it is. The page shows it and stops flagging the permission. */
  because?: string;
}
/** One kind of agent. */
export interface RoleDefinition {
  /** What it is for, in one sentence. */
  job: string;
  /** Who answers for it. */
  owner?: string;
  can: Readonly<Record<string, readonly string[] | PermissionRule>>;
  /** Exact recipients its tools may send to. Default none. */
  sendsTo?: readonly string[];
  /** Most calls one agent may make. */
  maxCalls: number;
  /** How long one agent may work, in hours. */
  hours: number;
  /** Most calls at once. Default 1. */
  maxConcurrent?: number;
  /** Most cost, in the guard's units. Default 0. */
  maxCost?: number;
}
/** The team file: who may do what. The guard enforces it and the control page is drawn from it. */
export interface TeamDefinition {
  name: string;
  tools: Readonly<Record<string, ToolWords>>;
  agents: Readonly<Record<string, RoleDefinition>>;
}

/** @internal */
export interface Rule {
  readonly tool: string;
  readonly on: readonly string[];
  readonly ask: ReadonlySet<string>;
  readonly askAfter: number | undefined;
  readonly because: string | undefined;
}
/** @internal */
export interface Role {
  readonly name: string;
  readonly job: string;
  readonly owner: string | undefined;
  readonly rules: ReadonlyMap<string, Rule>;
  readonly sendsTo: readonly string[];
  readonly maxCalls: number;
  readonly hours: number;
  readonly maxConcurrent: number;
  readonly maxCost: number;
}
/** @internal */
export interface Team {
  readonly name: string;
  readonly tools: ReadonlyMap<string, Readonly<ToolWords>>;
  readonly roles: ReadonlyMap<string, Role>;
}

function fail(where: string): never {
  throw new AdapterError('INVALID_OPTIONS', `team.${where}`);
}
function record(value: unknown, where: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(where);
  return value as Record<string, unknown>;
}
function only(value: Record<string, unknown>, keys: readonly string[], where: string): void {
  // A misspelt key (`asks: true`) must not silently leave a permission open.
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${where}.${key}`);
}
function text(value: unknown, where: string, max = 200): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) fail(where);
  return value;
}
function texts(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value) || new Set(value).size !== value.length) fail(where);
  return Object.freeze(value.map((item, index) => text(item, `${where}[${index}]`, 1_000)));
}
function whole(value: unknown, where: string, min: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) fail(where);
  return value;
}

/** @internal Checks a team file and copies it, so a later edit of the object changes nothing. */
export function readTeam(input: TeamDefinition): Team {
  const team = record(input, 'definition');
  only(team, ['name', 'tools', 'agents'], 'definition');
  const tools = new Map<string, Readonly<ToolWords>>();
  for (const [name, value] of Object.entries(record(team.tools, 'tools'))) {
    const at = `tools.${name}`;
    const words = record(value, at);
    only(words, ['does', 'effect', 'names', 'everyTime'], at);
    if (!EFFECTS.includes(words.effect as ToolEffect)) fail(`${at}.effect`);
    if (words.everyTime !== undefined && typeof words.everyTime !== 'boolean') fail(`${at}.everyTime`);
    const names: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [id, label] of Object.entries(words.names === undefined ? {} : record(words.names, `${at}.names`)))
      names[id] = text(label, `${at}.names.${id}`);
    tools.set(
      name,
      Object.freeze({
        does: text(words.does, `${at}.does`),
        effect: words.effect as ToolEffect,
        names: Object.freeze(names),
        everyTime: words.everyTime ?? words.effect === 'pay',
      }),
    );
  }
  const roles = new Map<string, Role>();
  for (const [name, value] of Object.entries(record(team.agents, 'agents'))) {
    const at = `agents.${name}`;
    const role = record(value, at);
    only(role, ['job', 'owner', 'can', 'sendsTo', 'maxCalls', 'hours', 'maxConcurrent', 'maxCost'], at);
    text(name, at, 100);
    const rules = new Map<string, Rule>();
    for (const [tool, given] of Object.entries(record(role.can, `${at}.can`))) {
      const here = `${at}.can.${tool}`;
      if (!tools.has(tool)) fail(`${here}: describe this tool under tools`);
      const rule = Array.isArray(given) ? { on: given } : record(given, here);
      only(rule as Record<string, unknown>, ['on', 'ask', 'askAfter', 'because'], here);
      const { on: rawOn, ask: rawAsk, askAfter, because } = rule as Record<string, unknown>;
      const on = texts(rawOn, `${here}.on`);
      if (on.length === 0) fail(`${here}.on`);
      let ask: readonly string[] = [];
      if (rawAsk === true) ask = on;
      else if (rawAsk !== undefined && rawAsk !== false) {
        ask = texts(rawAsk, `${here}.ask`);
        // Asking about a resource the agent does not have is a typo, and typos here fail open.
        if (!on.includes('*') && ask.some(id => !on.includes(id))) fail(`${here}.ask`);
      }
      rules.set(
        tool,
        Object.freeze({
          tool,
          on,
          ask: new Set(ask),
          askAfter: askAfter === undefined ? undefined : whole(askAfter, `${here}.askAfter`, 1),
          because: because === undefined ? undefined : text(because, `${here}.because`, 300),
        }),
      );
    }
    if (typeof role.hours !== 'number' || !(role.hours > 0) || role.hours > 8_760) fail(`${at}.hours`);
    roles.set(
      name,
      Object.freeze({
        name,
        job: text(role.job, `${at}.job`, 300),
        owner: role.owner === undefined ? undefined : text(role.owner, `${at}.owner`),
        rules,
        sendsTo: role.sendsTo === undefined ? Object.freeze([]) : texts(role.sendsTo, `${at}.sendsTo`),
        maxCalls: whole(role.maxCalls, `${at}.maxCalls`, 1),
        hours: role.hours,
        maxConcurrent: role.maxConcurrent === undefined ? 1 : whole(role.maxConcurrent, `${at}.maxConcurrent`, 1),
        maxCost: role.maxCost === undefined ? 0 : whole(role.maxCost, `${at}.maxCost`, 0),
      }),
    );
  }
  if (roles.size === 0) fail('agents');
  return Object.freeze({ name: text(team.name, 'name'), tools, roles });
}

/** @internal True when the rule makes a person say yes to this resource. */
export function asksFor(rule: Rule, resourceId: string): boolean {
  return rule.ask.has('*') || rule.ask.has(resourceId);
}
