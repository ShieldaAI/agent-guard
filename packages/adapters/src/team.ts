import { AdapterError } from './errors.js';

/** What a tool does to the world, in the words the control page uses. `talk` is the room's own: writing to another agent. */
export type ToolEffect = 'read' | 'change' | 'run' | 'send' | 'pay' | 'talk';
const EFFECTS: readonly ToolEffect[] = ['read', 'change', 'run', 'send', 'pay'];

/** The two tools the room adds when the team file lets agents write to each other. */
export const MESSAGE_AGENT = 'message_agent';
export const READ_MESSAGES = 'read_messages';

/** How to talk about one tool to a person. Nothing here grants anything. */
export interface ToolWords {
  /** What an agent does with it, as it follows "can": `pay an invoice`, `read customer messages`. */
  does: string;
  effect: ToolEffect;
  /** Names for resource IDs: `{ 'site:production': 'the live shop' }`. Others are shown as they are. */
  names?: Readonly<Record<string, string>>;
  /** Every call needs its own yes: a person cannot say "and the next few like it". Default: only when `effect` is `pay`. */
  everyTime?: boolean;
  /** Credentials it needs, by their name under `team.credentials`. It gets these and no others. */
  uses?: readonly string[];
}
/** One agent writing to another. A plain string says what about. */
export interface TalkRule {
  /** What they talk about, in a few words: `refunds and charges`. */
  about: string;
  /** true: a person reads each message before it is delivered. Default false. */
  ask?: boolean;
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
  /** The part of the company it belongs to: `Finance`. For the page; it allows and refuses nothing. */
  group?: string;
  can: Readonly<Record<string, readonly string[] | PermissionRule>>;
  /**
   * Which other kinds of agents it may write to, and what about. One way: for an answer, the
   * other one has to list this one too. Default nobody.
   */
  talksTo?: Readonly<Record<string, string | TalkRule>>;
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
  /** Keys and passwords the tools use, in words: `{ stripe: 'the Stripe key' }`. Never the value itself. */
  credentials?: Readonly<Record<string, string>>;
  /**
   * What an agent has to ask about when text from outside may be behind it: `['send', 'pay']`. That
   * is every agent that has a tool marked `readsUntrusted`, and every agent that read a message
   * from one, however many agents passed it on. On top of the permissions; default nothing.
   */
  askAfterOutsideText?: readonly Exclude<ToolEffect, 'read' | 'talk'>[];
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
  readonly group: string | undefined;
  readonly rules: ReadonlyMap<string, Rule>;
  readonly talksTo: ReadonlyMap<string, Readonly<{ about: string; ask: boolean }>>;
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
  readonly credentials: ReadonlyMap<string, string>;
  readonly askAfterOutsideText: ReadonlySet<ToolEffect>;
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
  only(team, ['name', 'tools', 'agents', 'credentials', 'askAfterOutsideText'], 'definition');
  const credentials = new Map<string, string>();
  for (const [name, says] of Object.entries(
    team.credentials === undefined ? {} : record(team.credentials, 'credentials'),
  ))
    credentials.set(text(name, 'credentials', 100), text(says, `credentials.${name}`));
  const askAfter = team.askAfterOutsideText === undefined ? [] : texts(team.askAfterOutsideText, 'askAfterOutsideText');
  if (askAfter.some(effect => effect === 'read' || !EFFECTS.includes(effect as ToolEffect)))
    fail('askAfterOutsideText');
  const tools = new Map<string, Readonly<ToolWords>>();
  for (const [name, value] of Object.entries(record(team.tools, 'tools'))) {
    const at = `tools.${name}`;
    const words = record(value, at);
    only(words, ['does', 'effect', 'names', 'everyTime', 'uses'], at);
    if (!EFFECTS.includes(words.effect as ToolEffect)) fail(`${at}.effect`);
    if (words.everyTime !== undefined && typeof words.everyTime !== 'boolean') fail(`${at}.everyTime`);
    const uses = words.uses === undefined ? [] : texts(words.uses, `${at}.uses`);
    for (const credential of uses)
      if (!credentials.has(credential)) fail(`${at}.uses: describe ${credential} under credentials`);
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
        uses,
      }),
    );
  }
  const roles = new Map<string, Role>();
  const kinds = record(team.agents, 'agents');
  const heard = new Set<string>();
  for (const [name, value] of Object.entries(kinds)) {
    const at = `agents.${name}`;
    const role = record(value, at);
    only(
      role,
      ['job', 'owner', 'group', 'can', 'talksTo', 'sendsTo', 'maxCalls', 'hours', 'maxConcurrent', 'maxCost'],
      at,
    );
    text(name, at, 100);
    const rules = new Map<string, Rule>();
    const talksTo = new Map<string, Readonly<{ about: string; ask: boolean }>>();
    for (const [other, given] of Object.entries(
      role.talksTo === undefined ? {} : record(role.talksTo, `${at}.talksTo`),
    )) {
      const here = `${at}.talksTo.${other}`;
      if (other === name || !Object.hasOwn(kinds, other)) fail(`${here}: no other agent of that name`);
      const rule = typeof given === 'string' ? { about: given } : record(given, here);
      only(rule as Record<string, unknown>, ['about', 'ask'], here);
      const { about, ask } = rule as Record<string, unknown>;
      if (ask !== undefined && typeof ask !== 'boolean') fail(`${here}.ask`);
      talksTo.set(other, Object.freeze({ about: text(about, `${here}.about`), ask: ask === true }));
      heard.add(other);
    }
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
        group: role.group === undefined ? undefined : text(role.group, `${at}.group`, 60),
        rules,
        talksTo,
        sendsTo: role.sendsTo === undefined ? Object.freeze([]) : texts(role.sendsTo, `${at}.sendsTo`),
        maxCalls: whole(role.maxCalls, `${at}.maxCalls`, 1),
        hours: role.hours,
        maxConcurrent: role.maxConcurrent === undefined ? 1 : whole(role.maxConcurrent, `${at}.maxConcurrent`, 1),
        maxCost: role.maxCost === undefined ? 0 : whole(role.maxCost, `${at}.maxCost`, 0),
      }),
    );
  }
  if (roles.size === 0) fail('agents');
  // Conversations are permissions like any other: one resource per kind of agent.
  if (heard.size > 0) {
    for (const name of [MESSAGE_AGENT, READ_MESSAGES])
      if (tools.has(name)) fail(`tools.${name}: with talksTo, the room has its own tool of that name`);
    const names = (prefix: string, label: (kind: string) => string): Readonly<Record<string, string>> =>
      Object.freeze(Object.fromEntries([...heard].map(kind => [`${prefix}:${kind}`, label(kind)])));
    tools.set(
      MESSAGE_AGENT,
      Object.freeze({
        does: 'write to another agent',
        effect: 'talk' as const,
        names: names('agent', kind => kind),
        // Where a person reads the messages, they read every one.
        everyTime: true,
        uses: [],
      }),
    );
    tools.set(
      READ_MESSAGES,
      Object.freeze({
        does: 'read messages from other agents',
        effect: 'read' as const,
        names: names('inbox', () => 'its own inbox'),
        everyTime: false,
        uses: [],
      }),
    );
    for (const role of roles.values()) {
      const add = (tool: string, on: readonly string[], ask: readonly string[]): void => {
        (role.rules as Map<string, Rule>).set(
          tool,
          Object.freeze({
            tool,
            on: Object.freeze([...on]),
            ask: new Set(ask),
            askAfter: undefined,
            because: undefined,
          }),
        );
      };
      const others = [...role.talksTo];
      if (others.length > 0)
        add(
          MESSAGE_AGENT,
          others.map(([kind]) => `agent:${kind}`),
          others.filter(([, rule]) => rule.ask).map(([kind]) => `agent:${kind}`),
        );
      if (heard.has(role.name)) add(READ_MESSAGES, [`inbox:${role.name}`], []);
    }
  }
  return Object.freeze({
    name: text(team.name, 'name'),
    tools,
    roles,
    credentials,
    askAfterOutsideText: new Set(askAfter as ToolEffect[]),
  });
}

/** @internal True when the rule makes a person say yes to this resource. */
export function asksFor(rule: Rule, resourceId: string): boolean {
  return rule.ask.has('*') || rule.ask.has(resourceId);
}
