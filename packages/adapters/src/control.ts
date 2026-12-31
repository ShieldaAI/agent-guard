import {
  AgentGuard,
  type Action,
  type GuardDecision,
  type GuardOptions,
  type Json,
  type Policy,
  type TaskHandle,
  type ToolDefinition,
  type UntrustedContextMode,
} from '@shieldaai/agent-guard';
import {
  ApprovalQueue,
  createDispatcher,
  type ApprovalQueueOptions,
  type Dispatcher,
  type PendingApproval,
  type ToolCall,
} from './dispatcher.js';
import { AdapterError } from './errors.js';
import type { DispatchOutcome } from './outcomes.js';
import { combinePolicies } from './policies.js';
import { registerApprovedTools, taskBudget, toolSpecs, type ToolSpec } from './tools.js';
import {
  asksFor,
  MESSAGE_AGENT,
  READ_MESSAGES,
  readTeam,
  type Role,
  type Team,
  type TeamDefinition,
  type ToolEffect,
} from './team.js';
import { jsonBytes, MAX_UNREAD, talkTools, type Message, type Trail } from './talk.js';
import { keyWays, reachOf, type KeyWay, type ReachView } from './reach.js';
import { Alerts, DIFFERENT, type RoomAlert, type RoomQuestion } from './alerts.js';
import { findProblems, type Problem } from './problems.js';

type Execute = ToolDefinition['execute'];
/** A tool for the room: a guard tool whose `execute` also gets the credentials it `uses`, and no others. */
export interface RoomTool extends Omit<ToolDefinition, 'execute'> {
  execute(
    args: Json,
    context: Parameters<Execute>[1] & { readonly credentials: Readonly<Record<string, string>> },
  ): ReturnType<Execute>;
}
/** Options for `new ControlRoom()`. */
export interface ControlRoomOptions {
  /** Who may do what. Enforced and shown from this one definition. */
  team: TeamDefinition;
  /** The tools, as for `registerTool()`. Each one needs words under `team.tools`. */
  tools: readonly RoomTool[];
  /**
   * The values behind `team.credentials`, from your own secret store. A tool gets the ones it
   * `uses` as `context.credentials`. An agent never does: a value is cut out of every result, and
   * a call that would send one out is refused.
   */
  credentials?: Readonly<Record<string, string>>;
  /** A message is in another agent's inbox. Give that agent a turn, so it can read it. */
  onMessage?: (event: { readonly at: number; readonly from: string; readonly to: string }) => void;
  /**
   * Your own rules in code, on top of the team file; the most restrictive answer wins. `says` is
   * the rule in one sentence: the page shows it, because a rule nobody can see looks like a fault.
   */
  rules?: readonly { readonly says: string; readonly policy: Policy }[];
  /**
   * What a waiting call would do, for the person who decides: `Pay €92 to Hill Mill`. With
   * `show`, also what the arguments leave out, such as the text of a saved draft. Shown as text.
   */
  explain?: (action: Readonly<Action>, agent: { id: string; role: string }) => Explanation | string | undefined;
  /** Tenant of the agents' tasks and of your resources. Default `default`. */
  tenantId?: string;
  /** Further guard options. `policy` and `onDecision` have their own fields here. */
  guard?: Omit<GuardOptions, 'policy' | 'onDecision' | 'clock'>;
  /**
   * An agent tried to go beyond its permissions, or text from outside is behind something that
   * matters. Send it to where people look: chat, email, a pager. Repeats are held back.
   */
  onAlert?: (alert: RoomAlert) => void;
  /**
   * Called when a call starts to wait for a person's yes, so somebody can be told. In plain words;
   * `approvals.onPending` gives the call itself. `webhook()` sends both to a chat.
   */
  onWaiting?: (question: RoomQuestion) => void;
  /** Every guard decision, for your log. */
  onDecision?: (event: Readonly<GuardDecision>) => void;
  /** Limits and hooks of the approval queue. */
  approvals?: Omit<ApprovalQueueOptions, 'clock' | 'onHostError'>;
  /** Receives errors thrown by your tool code. The model never sees them. Default: a process warning. */
  onHostError?: (error: unknown) => void;
  /** What people did in the room: approvals, refusals, pauses, switches. For your log. */
  onPerson?: (event: PersonEvent) => void;
  clock?: () => number;
  /** Events kept for the page. Integer 10-100,000, default 500. Counters cover everything. */
  keepEvents?: number;
}
/** A waiting call in words. */
export interface Explanation {
  says: string;
  /** Something your own check found odd, such as `This is not the account on file.` Shown first, in red. */
  warn?: string;
  /** What to do about it: 'Ring the mill on a number you already have.' */
  advice?: string;
  /** Things to read before deciding, by label. */
  show?: Readonly<Record<string, string>>;
}
/** What became of one call. */
export type RoomStatus = 'ran' | 'waiting' | 'refused' | 'failed' | 'declined' | 'expired';
/** One line of the room's history. No arguments, no results. */
export interface RoomEvent {
  readonly at: number;
  readonly agent: string;
  readonly role: string;
  readonly tool: string;
  readonly on?: string;
  readonly status: RoomStatus;
  /** The denial code behind `refused` and `failed`. */
  readonly code?: string;
  /** Who said yes, when a person did. */
  readonly by?: string;
  /** The yes came from an earlier "and the next few like it". */
  readonly standing?: true;
}
/** Something a person did in the room. */
export interface PersonEvent {
  readonly at: number;
  readonly by: string;
  readonly did: 'approved' | 'declined' | 'paused' | 'resumed' | 'switched-off' | 'switched-on' | 'ended-standing';
  /** The agent kind, tool, action or standing yes it was about; `everyone` for a pause of all. */
  readonly what: string;
}
/** One waiting call, as the page shows it. */
export interface WaitingView {
  readonly id: string;
  readonly digest: string;
  readonly agent: string;
  readonly role: string;
  readonly tool: string;
  readonly does: string;
  readonly effect: ToolEffect;
  readonly on: string;
  readonly recipient?: string;
  /** The version of the resource this approval is for, when the tool gives one. */
  readonly version?: string;
  readonly sentence?: string;
  readonly warn?: string;
  readonly advice?: string;
  readonly show?: Readonly<Record<string, string>>;
  /** The exact arguments. Absent in a report unless asked for. They came from a model: show them as text. */
  readonly args?: Json;
  readonly since: number;
  /** The agent had read text from outside before it asked. */
  readonly afterOutsideText: boolean;
  /** What it did to get that text, in the words of the team file. */
  readonly outsideText?: string;
  /** The agents that passed that text on, first to last. Absent when it read the text itself. */
  readonly outsideThrough?: readonly string[];
  /** It would not have had to ask, had it not touched text from outside. */
  readonly askedBecauseOfIt?: true;
  /** How often a person already said yes to the same thing. */
  readonly before: number;
  readonly canRepeat: boolean;
}
/** A yes that covers the next few calls like the one a person saw. */
export interface StandingView {
  readonly id: string;
  readonly by: string;
  readonly role: string;
  readonly agent: string;
  readonly does: string;
  readonly on: string;
  readonly left: number;
  readonly until: number;
}
/** One permission of one kind of agent, with what happened to it. */
export interface PermissionView {
  readonly tool: string;
  readonly does: string;
  readonly effect: ToolEffect;
  readonly on: readonly { readonly id: string; readonly name: string; readonly ask: boolean }[];
  /** Whether a person is asked: never, for some resources, or always. */
  readonly ask: 'never' | 'some' | 'always';
  readonly because?: string;
  /** Calls one agent may make on its own before a person is asked for each. */
  readonly askAfter?: number;
  /** Names of the credentials the tool works with. */
  readonly uses: readonly string[];
  /** Its results are text from outside. */
  readonly readsOutside: boolean;
  /** Every call sends something outside, whatever `effect` says. */
  readonly sendsOutside: boolean;
  /** What the guard does with a call once text from outside may be behind it, on top of `askAfterOutsideText`. */
  readonly untrustedContext: UntrustedContextMode;
  /** One yes covers one call. */
  readonly everyTime: boolean;
  /** A `controlPlane` tool: agents of a control room are always refused. */
  readonly controlPlane: boolean;
  readonly off: boolean;
  /** Calls that ran without anyone being asked. */
  readonly ran: number;
  /** Calls a person was asked about, a standing yes included. */
  readonly asked: number;
  /** Calls to this tool for something, or someone, that is not on the list. */
  readonly refused: number;
}
/** One kind of agent. */
export interface RoleView {
  readonly role: string;
  readonly job: string;
  readonly owner?: string;
  readonly group?: string;
  /** How many agents of this kind are at work. */
  readonly agents: number;
  readonly paused: boolean;
  readonly can: readonly PermissionView[];
  /** Calls it made to tools it has no permission for. */
  readonly tried: readonly { readonly tool: string; readonly does: string; readonly times: number }[];
  /** What it does to read text written by people outside, in the words of the team file. */
  readonly readsOutside: readonly string[];
  /** The kinds of agents it may write to. */
  readonly talksTo: readonly {
    readonly role: string;
    readonly about: string;
    /** A person reads each message first. */
    readonly ask: boolean;
    /** Messages delivered. */
    readonly sent: number;
  }[];
  /** Kinds of agents it tried to write to and may not. */
  readonly talkRefused: readonly { readonly role: string; readonly times: number }[];
  /** Calls stopped because private data or a credential was about to leave. */
  readonly leaksStopped: number;
  /** What it could cause if it were taken over: its own permissions first, then through whom. */
  readonly reach: readonly ReachView[];
  readonly sendsTo: readonly string[];
  readonly maxCalls: number;
  readonly hours: number;
  /** Most calls made by one agent of this kind. */
  readonly mostCalls: number;
  readonly counts: Readonly<Record<RoomStatus, number>>;
}
/** Everything the page shows. Plain JSON. */
export interface RoomSnapshot {
  readonly kind: 'agent-guard-control-room';
  readonly schemaVersion: 1;
  readonly name: string;
  readonly at: number;
  readonly paused: boolean;
  readonly counts: Readonly<Record<RoomStatus, number>>;
  readonly waitingTotal: number;
  /** Of these, how many have waited an hour or more. */
  readonly waitingLong: number;
  /** Questions refused because too many were already waiting. */
  readonly turnedAway: number;
  /** The oldest waiting calls, at most 50. */
  readonly waiting: readonly WaitingView[];
  readonly standing: readonly StandingView[];
  readonly problems: readonly Problem[];
  readonly roles: readonly RoleView[];
  readonly tools: readonly {
    readonly tool: string;
    readonly does: string;
    readonly effect: ToolEffect;
    readonly off: boolean;
    /** No agent has it. */
    readonly unused: boolean;
  }[];
  readonly credentials: readonly {
    readonly name: string;
    readonly says: string;
    /** The room holds it and hands it to the tools. Otherwise a tool got it elsewhere. */
    readonly held: boolean;
    readonly tools: readonly string[];
    /** Kinds of agents that have one of these tools. */
    readonly roles: readonly string[];
    /** Every kind that could get it used: with its own tool, or by talking others into it. */
    readonly reachedBy: readonly KeyWay[];
  }[];
  /** What an agent asks about once it has touched text from outside. */
  readonly askAfterOutsideText: readonly ToolEffect[];
  readonly events: readonly RoomEvent[];
  /** The rules your code added, in your words. */
  readonly rules: readonly string[];
}
/** Says yes, once or also to the next few calls like it. */
export interface ApproveOptions {
  /** Who decided, from your own sign-in. */
  by: string;
  /** The digest the person was shown. When given, it must match the waiting call. */
  digest?: string;
  /** Also approve the next `calls` calls by the same agent, with the same tool, resource and recipient. */
  next?: { calls: number; minutes: number };
}
/** One running agent. Give the model `tools` and send its calls to `call`. */
export interface RoomAgent {
  readonly id: string;
  readonly role: string;
  /** Only the tools this kind of agent has: the model never hears of the others. */
  readonly tools: readonly ToolSpec[];
  /** The dispatcher for this agent, as the provider adapters take it. */
  readonly call: Dispatcher;
  /** Ends it for good. Do this when its work is done: the room then forgets it, and the id is free again. */
  stop(): void;
}

type Counts = Record<RoomStatus, number>;
type Running = {
  task: TaskHandle;
  handle: RoomAgent;
  deadline: number;
  busy: number;
  stopped: boolean;
  tenant: string;
  inbox: Message[];
  /** Different things it tried and may not do, up to the number that is worth an alert of its own. */
  wanted: Set<string>;
  told: boolean;
  /** Calls made on its own, by tool, where the team file limits them. */
  own?: Map<string, number>;
};
type RoleState = {
  role: Role;
  agents: Map<string, Running>;
  counts: Counts;
  tools: Map<string, { ran: number; asked: number; refused: number }>;
  tried: Map<string, number>;
  sent: Map<string, number>;
  talkRefused: Map<string, number>;
  leaks: number;
  mostCalls: number;
  busiest: string | undefined;
  /** Shared by every agent of the kind. */
  specs: readonly ToolSpec[];
};
type Standing = {
  id: string;
  key: string;
  by: string;
  role: string;
  tool: string;
  agent: string;
  on: string;
  left: number;
  until: number;
  /** How often the agent had read text from outside when the person decided. */
  reads: number;
};

const none = (): Counts => ({ ran: 0, waiting: 0, refused: 0, failed: 0, declined: 0, expired: 0 });
/** Refusals that mean "this is not yours", unlike a pause, a budget or a rule of the host. */
const BEYOND: ReadonlySet<string> = new Set([
  'GRANT_DENIED',
  'RECIPIENT_DENIED',
  'TENANT_DENIED',
  'CONTROL_PLANE_DENIED',
  'UNTRUSTED_CONTEXT_DENIED',
]);
const titled = (name: string): string => {
  const plain = name.replace(/[-_]+/g, ' ');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
const passed = (through: readonly string[] | undefined): string =>
  through ? ` Text from outside reached it through ${through.map(titled).join(', then ')}.` : '';
const MAX_SHOWN = 50;
const MAX_TEXT = 20_000;
const MAX_KEYS = 10_000;

/** How many agents are past their time. They start in order, so those come first. */
function overdue(agents: Iterable<Running>, now: number): number {
  let count = 0;
  for (const agent of agents) {
    if (agent.deadline > now) break;
    count += 1;
  }
  return count;
}
/** Long text is cut, and says so: a person must know there is more. */
const cut = (text: string): string =>
  text.length > MAX_TEXT
    ? `${text.slice(0, MAX_TEXT)}… [cut here, ${text.length.toLocaleString('en-US')} characters in all]`
    : text;

function person(by: unknown): string {
  if (typeof by !== 'string' || by.trim() === '' || by.length > 200) throw new AdapterError('INVALID_OPTIONS', 'BY');
  return by;
}
function count(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new AdapterError('INVALID_OPTIONS', name);
  return value;
}

/**
 * Runs a team of agents behind one guard and keeps what a person needs to see: who may do
 * what, what is waiting for a yes, what happened and what looks wrong. The team file is both
 * what the guard enforces and what the page is drawn from.
 *
 * State is in memory and belongs to this process. Create every agent with `start()`: a task made
 * on `guard` directly is refused, so nothing runs that the page does not show.
 */
export class ControlRoom {
  /** The guard behind the room, for its snapshot and tool functions. */
  readonly guard: AgentGuard;
  readonly #team: Team;
  readonly #options: ControlRoomOptions;
  readonly #tenant: string;
  readonly #rules: readonly string[];
  readonly #clock: () => number;
  readonly #keep: number;
  readonly #queue: ApprovalQueue;
  readonly #roles = new Map<string, RoleState>();
  readonly #agents = new Map<string, string>();
  readonly #tasks = new Map<string, Running>();
  readonly #off = new Set<string>();
  readonly #paused = new Set<string>();
  #allPaused = false;
  #events: RoomEvent[] = [];
  readonly #counts = none();
  #standing: Standing[] = [];
  #standingId = 0;
  #unheard = 0;
  readonly #yes = new Map<string, number>();
  readonly #approvedBy = new Map<string, { by: string; standing: boolean }>();
  /** Agents that read text from outside, and what they did to get it. */
  readonly #outside = new Map<string, Trail>();
  /** Calls that read such text, by agent. */
  readonly #reads = new Map<string, number>();
  /** Marked text an agent is about to be handed, until the guard has decided about it. */
  readonly #handed = new Map<string, Trail>();
  /** Kinds of agents with a tool that reads text from outside, and what it does. */
  readonly #readers = new Map<string, string>();
  #messageSeq = 0;
  readonly #credentials: ReadonlyMap<string, string>;
  /** What to look for in results: without the newline of a key file, and the longest first. */
  readonly #cut: readonly (readonly [string, string])[];
  /** Approvals being carried out: the guard's own decision is what goes into the history. */
  readonly #deciding = new Set<string>();
  readonly #alerts: Alerts | undefined;

  constructor(options: ControlRoomOptions) {
    if (options === null || typeof options !== 'object' || !Array.isArray(options.tools))
      throw new AdapterError('INVALID_OPTIONS');
    for (const hook of [
      options.explain,
      options.onDecision,
      options.onPerson,
      options.onAlert,
      options.onWaiting,
      options.onHostError,
      options.onMessage,
      options.clock,
    ])
      if (hook !== undefined && typeof hook !== 'function') throw new AdapterError('INVALID_OPTIONS');
    this.#options = options;
    this.#alerts = options.onAlert && new Alerts(options.onAlert, error => this.#hookFailed(error));
    const rules = options.rules ?? [];
    if (!Array.isArray(rules)) throw new AdapterError('INVALID_OPTIONS', 'RULES');
    this.#rules = Object.freeze(
      rules.map(rule => {
        if (typeof rule?.says !== 'string' || rule.says.trim() === '' || typeof rule.policy !== 'function')
          throw new AdapterError('INVALID_OPTIONS', 'RULES');
        return rule.says.slice(0, 500);
      }),
    );
    this.#team = readTeam(options.team);
    this.#credentials = this.#secretsFrom(options.credentials);
    this.#cut = [...this.#credentials]
      .map(([name, value]) => [name, value.trim()] as const)
      .sort((a, b) => b[1].length - a[1].length);
    this.#tenant = options.tenantId ?? 'default';
    this.#clock = options.clock ?? Date.now;
    this.#keep = options.keepEvents === undefined ? 500 : count(options.keepEvents, 10, 100_000, 'KEEP_EVENTS');
    const known = new Set(options.tools.map(tool => tool.name));
    for (const name of this.#team.tools.keys())
      if (!known.has(name) && name !== MESSAGE_AGENT && name !== READ_MESSAGES)
        throw new AdapterError('INVALID_OPTIONS', `team.tools.${name}: no such tool`);
    for (const name of known)
      if (!this.#team.tools.has(name))
        throw new AdapterError('INVALID_OPTIONS', `team.tools.${name}: say in words what this tool does`);
    // The team file is asked twice: a rule of yours may take a while, and a pause during it must count.
    this.guard = new AgentGuard({
      ...options.guard,
      secretValues: [...(options.guard?.secretValues ?? []), ...this.#cut.map(([, value]) => value)],
      clock: this.#clock,
      policy: rules.length ? combinePolicies(this.#rule, ...rules.map(rule => rule.policy), this.#rule) : this.#rule,
      onDecision: event => {
        this.#record(event);
        options.onDecision?.(event);
      },
    });
    registerApprovedTools(
      this.guard,
      options.tools.map(tool => this.#noted(this.#withCredentials(tool))),
    );
    if (this.#team.tools.has(MESSAGE_AGENT))
      registerApprovedTools(
        this.guard,
        this.#talk().map(tool => this.#noted(tool)),
      );
    const { onPending: _, ...queueOptions } = options.approvals ?? {};
    this.#queue = new ApprovalQueue({
      // `onPending` is called by the room itself, once it knows whose call it is.
      ...queueOptions,
      clock: this.#clock,
      ...(options.onHostError ? { onHostError: options.onHostError } : {}),
      onSettled: (entry, outcome) => {
        this.#settled(entry, outcome);
        options.approvals?.onSettled?.(entry, outcome);
      },
    });
    const outsideTools = this.guard.describe().tools.filter(tool => tool.readsUntrusted === true);
    for (const role of this.#team.roles.values())
      for (const { name } of outsideTools)
        if (role.rules.has(name) && !this.#readers.has(role.name))
          this.#readers.set(role.name, this.#team.tools.get(name)!.does);
    for (const role of this.#team.roles.values())
      this.#roles.set(role.name, {
        role,
        agents: new Map(),
        counts: none(),
        tools: new Map(),
        tried: new Map(),
        sent: new Map(),
        talkRefused: new Map(),
        leaks: 0,
        mostCalls: 0,
        busiest: undefined,
        specs: toolSpecs(this.guard, [...role.rules.keys()]),
      });
  }

  #secretsFrom(given: unknown): ReadonlyMap<string, string> {
    if (given === undefined) return new Map();
    if (given === null || typeof given !== 'object') throw new AdapterError('INVALID_OPTIONS', 'CREDENTIALS');
    const found = new Map<string, string>();
    for (const [name, value] of Object.entries(given)) {
      // The message names the entry, never its value. Short values would match ordinary text.
      if (!this.#team.credentials.has(name) || typeof value !== 'string' || value.trim().length < 8)
        throw new AdapterError('INVALID_OPTIONS', `CREDENTIALS.${name}`);
      found.set(name, value);
    }
    return found;
  }
  /** Notes where text from outside came from, when the call that reads it runs and not from whichever ends first. */
  #noted(tool: ToolDefinition): ToolDefinition {
    return {
      ...tool,
      execute: (args, context) => {
        if (tool.readsUntrusted === true || context.action.untrusted === true) {
          const { id } = context.task;
          const trail =
            tool.name === READ_MESSAGES
              ? (this.#handed.get(id) ?? { through: [] })
              : { does: this.#team.tools.get(tool.name)!.does, through: [] };
          // One that came through others is what a person needs to hear about.
          if (!this.#outside.has(id) || trail.through.length > 0) this.#outside.set(id, trail);
          this.#reads.set(id, (this.#reads.get(id) ?? 0) + 1);
        }
        return tool.execute(args, context);
      },
    };
  }
  /** Hands a tool the credentials it declares, and takes them out of what the agent gets back. */
  #withCredentials(tool: RoomTool): ToolDefinition {
    if (this.#credentials.size === 0 && this.#team.credentials.size === 0) return tool as ToolDefinition;
    const credentials: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const name of this.#team.tools.get(tool.name)?.uses ?? []) {
      const value = this.#credentials.get(name);
      if (value !== undefined) credentials[name] = value;
    }
    Object.freeze(credentials);
    return {
      ...tool,
      execute: async (args, context) => {
        const result = await tool.execute(args, Object.freeze({ ...context, credentials }));
        return this.#credentials.size === 0 ? result : { ...result, value: this.#clean(result.value) };
      },
    };
  }
  #clean(value: Json): Json {
    if (typeof value === 'string') {
      let text = value;
      for (const [name, secret] of this.#cut) text = text.replaceAll(secret, () => `[${name} removed]`);
      return text;
    }
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => this.#clean(item));
    // Not plain JSON: the guard refuses it as it is.
    const kind: unknown = Object.getPrototypeOf(value);
    if (kind !== Object.prototype && kind !== null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [this.#clean(key) as string, this.#clean(item)]),
    );
  }

  #talk(): readonly ToolDefinition[] {
    // A result over the guard's limit would end the reader's task, so a batch stays well below it.
    const most = Math.min(262_144, Math.floor((this.#options.guard?.limits?.maxJsonBytes ?? 1_048_576) / 4));
    return talkTools(
      {
        find: (to, sender) => {
          // One agent by its id, or the only one of its kind that works for the same tenant. An id of
          // another tenant is as unknown as one that does not exist.
          const mine = this.#team.roles.get(this.#agents.get(sender.id) ?? '');
          const named = this.#agents.get(to);
          const direct = this.#tasks.get(to);
          const byId = named !== undefined && direct && !direct.stopped && direct.tenant === sender.tenantId;
          const role = byId ? named : to;
          const state = this.#roles.get(role);
          if (!state) return undefined;
          if (!mine?.talksTo.has(role)) return { role, tenantId: sender.tenantId };
          const now = this.#clock();
          const there = (byId ? [[to, direct] as const] : [...state.agents]).filter(
            ([, agent]) => agent.tenant === sender.tenantId && agent.deadline > now,
          );
          const [id, agent] = there[0] ?? [];
          if (there.length !== 1 || id === undefined || !agent || this.#unread(agent, sender.id) >= MAX_UNREAD)
            return undefined;
          return { role, id, tenantId: sender.tenantId };
        },
        deliver: (from, to, text) => {
          const sender = this.#tasks.get(from);
          const receiver = this.#tasks.get(to);
          const fromRole = this.#agents.get(from);
          const toRole = this.#agents.get(to);
          if (!sender || !receiver || receiver.stopped || fromRole === undefined || toRole === undefined)
            throw new Error('That agent is not at work');
          if (this.#unread(receiver, from) >= MAX_UNREAD) throw new Error('It has not read your last messages yet');
          // What the sender has read by now goes with the message: the receiver is as exposed as it is.
          const marks = this.guard.snapshot(sender.task);
          const reads = this.#readers.get(fromRole);
          const trail = this.#outside.get(from) ?? (reads === undefined ? undefined : { does: reads, through: [] });
          const through = trail?.through ?? [];
          const at = this.#clock();
          receiver.inbox.push(
            Object.freeze({
              seq: ++this.#messageSeq,
              from,
              fromRole,
              at,
              text,
              ...(marks.untrusted || reads !== undefined
                ? {
                    outside: Object.freeze({
                      ...(trail?.does === undefined ? {} : { does: trail.does }),
                      through: Object.freeze(through.includes(fromRole) ? through : [...through, fromRole]),
                    }),
                  }
                : {}),
              sensitive: marks.sensitive,
            }),
          );
          const state = this.#roles.get(fromRole);
          state?.sent.set(toRole, (state.sent.get(toRole) ?? 0) + 1);
          // Hooks observe; the message is delivered whatever they do, also when they fail later.
          const failed = (error: unknown): void => this.#hookFailed(error);
          try {
            const after: unknown = this.#options.onMessage?.(Object.freeze({ at, from, to }));
            if (after instanceof Promise) after.catch(failed);
          } catch (error) {
            failed(error);
          }
        },
        next: id => {
          const batch: Message[] = [];
          let size = 0;
          for (const message of this.#tasks.get(id)?.inbox ?? []) {
            size += jsonBytes(message.text) + jsonBytes(message.from) + 200;
            if (batch.length > 0 && size > most) break;
            batch.push(message);
          }
          const first = batch.find(message => message.outside)?.outside;
          if (first) this.#handed.set(id, first);
          else this.#handed.delete(id);
          return { role: this.#agents.get(id) ?? '', messages: batch };
        },
        left: id => this.#tasks.get(id)?.inbox.length ?? 0,
        take: (id, seq) => {
          const running = this.#tasks.get(id);
          if (!running) return [];
          const taken = running.inbox.filter(message => message.seq <= seq);
          running.inbox = running.inbox.filter(message => message.seq > seq);
          return taken;
        },
      },
      most,
    );
  }
  #hookFailed(error: unknown): void {
    try {
      this.#options.onHostError?.(error);
    } catch {
      // Nobody left to tell.
    }
  }
  /** Tells a person what was refused, when it was a try to get further and not a pause or a used-up budget. */
  #alertRefusal(event: Readonly<GuardDecision>, state: RoleState): void {
    const { role } = state;
    const words = this.#team.tools.get(event.tool ?? '');
    if (!words || event.tool === undefined) return;
    const who = titled(role.name);
    const leak = event.code === 'SENSITIVE_EGRESS_DENIED' || event.code === 'SECRET_EGRESS_DENIED';
    if (leak) state.leaks += 1;
    if (!this.#alerts) return;
    const known = this.#from(event.taskId, role);
    if (leak) {
      const secret = event.code === 'SECRET_EGRESS_DENIED';
      this.#alerts.raise(`${event.code}|${event.taskId}|${event.tool}`, {
        ...known,
        level: 'urgent',
        code: secret ? 'CREDENTIAL_LEAVING' : 'PRIVATE_DATA_LEAVING',
        tool: event.tool,
        text: `${who} tried to ${words.does} with ${secret ? 'a key or password in it' : 'private data it has seen'} and was stopped.${passed(known.outsideThrough)}`,
        fix: `Nothing left. Pause ${who} and see in the history how it got there.`,
      });
      return;
    }
    if (!BEYOND.has(event.code ?? '')) return;
    const talk = event.tool === MESSAGE_AGENT;
    // Only a kind of the team file: anything else in the id came from the model.
    const target = talk ? (event.resourceId ?? '').slice('agent:'.length) : '';
    const does = talk
      ? `write to ${this.#roles.has(target) ? titled(target) : 'another agent'}`
      : role.rules.has(event.tool)
        ? `${words.does}, for something or someone not on its list,`
        : words.does;
    const what = `${event.tool}|${this.#roles.has(target) ? target : ''}`;
    const late = event.code === 'UNTRUSTED_CONTEXT_DENIED';
    this.#alerts.raise(`beyond|${role.name}|${what}`, {
      ...known,
      level: 'notice',
      code: talk ? 'BEYOND_TALK' : 'BEYOND_PERMISSION',
      tool: event.tool,
      text: `${who} tried to ${does} and was stopped. ${late ? 'It has read text from outside, and may not do this afterwards.' : 'It has no permission for that.'}${passed(known.outsideThrough)}`,
      fix: 'It was stopped, so nothing happened. Look at what it was working on if you did not expect this.',
    });
    const running = this.#tasks.get(event.taskId);
    if (!running || running.told) return;
    // With the exact thing it asked for, which the text leaves out: that part comes from the model.
    if (running.wanted.size < DIFFERENT) running.wanted.add(`${what}|${event.resourceId ?? ''}`);
    if (running.wanted.size >= DIFFERENT)
      running.told = this.#alerts.raise(`keeps|${event.taskId}`, {
        ...known,
        level: 'urgent',
        code: 'KEEPS_TRYING',
        text: `${who} has now tried ${running.wanted.size} different things it has no permission for. All were stopped, but it looks like somebody is searching for a way.${passed(known.outsideThrough)}`,
        fix: `Pause ${who}, and look at what it read last.`,
      });
  }
  /** A person is about to be asked. Worth a word when the request came from outside through other agents. */
  #alertChain(entry: PendingApproval, agent: string, role: Role): void {
    const effect = this.#team.tools.get(entry.tool)?.effect;
    if (!this.#alerts || effect === 'read' || effect === 'talk') return;
    const known = this.#from(agent, role);
    if (!known.outsideThrough) return;
    const odd = this.#odd(entry.action, agent, role.name);
    const does = this.#team.tools.get(entry.tool)!.does;
    this.#alerts.raise(`chain|${role.name}|${entry.tool}|${known.outsideThrough.join()}|${odd}`, {
      ...known,
      level: odd ? 'urgent' : 'notice',
      code: 'CHAIN_FROM_OUTSIDE',
      tool: entry.tool,
      text: `${titled(role.name)} wants to ${does}.${passed(known.outsideThrough)}${odd ? ' Your own check marked it as unusual.' : ''}`,
      fix: 'It waits for a yes or no on the page. Check that somebody you know really wants this.',
    });
  }
  #tellWaiting(entry: PendingApproval, agent: string, role: Role): void {
    const hook = this.#options.onWaiting;
    const words = this.#team.tools.get(entry.tool);
    if (!hook || !words) return;
    // The name from the team file only: an id without one can come from the model.
    const name = words.names?.[entry.action.resourceId];
    const question: RoomQuestion = Object.freeze({
      at: this.#clock(),
      agent,
      role: role.name,
      ...(role.owner === undefined ? {} : { owner: role.owner }),
      tool: entry.tool,
      text: `${titled(role.name)} wants to ${words.does}${name === undefined ? '' : ` (${name})`}. Nothing happens until someone says yes.`,
      waiting: this.#queue.pending().length,
    });
    // Later and on its own: a slow or broken hook changes nothing about the call.
    queueMicrotask(() => {
      try {
        const after: unknown = hook(question);
        if (after instanceof Promise) after.catch(error => this.#hookFailed(error));
      } catch (error) {
        this.#hookFailed(error);
      }
    });
  }
  #from(agent: string, role: Role): Pick<RoomAlert, 'at' | 'agent' | 'role' | 'owner' | 'outsideThrough'> {
    const through = this.#outside.get(agent)?.through ?? [];
    return {
      at: this.#clock(),
      agent,
      role: role.name,
      ...(role.owner === undefined ? {} : { owner: role.owner }),
      ...(through.length ? { outsideThrough: through } : {}),
    };
  }
  #unread(agent: Running, from: string): number {
    return agent.inbox.reduce((total, message) => total + (message.from === from ? 1 : 0), 0);
  }

  /** The rule is asked twice about one call, which counts once. */
  readonly #counted = new WeakMap<object, 'allow' | 'require_approval'>();
  /** The team file, the pauses and the switches as one guard policy. */
  #rule: Policy = (action, task) => {
    const name = this.#agents.get(task.id);
    const role = name === undefined ? undefined : this.#team.roles.get(name);
    const rule = role?.rules.get(action.tool);
    if (!role || !rule) return 'deny';
    if (this.#allPaused || this.#paused.has(role.name) || this.#off.has(action.tool)) return 'deny';
    if (asksFor(rule, action.resourceId)) return 'require_approval';
    // A kind that can read such text counts from its first call: otherwise the order of its calls would decide.
    if (
      (task.untrusted || this.#readers.has(role.name)) &&
      this.#asksAfterOutside(action.tool, action.external === true)
    )
      return 'require_approval';
    if (rule.askAfter === undefined) return 'allow';
    // Counted here, before the call runs, so calls made at the same time cannot all be the last one.
    const known = this.#counted.get(action);
    if (known) return known;
    const running = this.#tasks.get(task.id);
    if (!running) return 'deny';
    const own = (running.own ??= new Map<string, number>());
    const used = own.get(action.tool) ?? 0;
    const answer = used < rule.askAfter ? 'allow' : 'require_approval';
    if (answer === 'allow') own.set(action.tool, used + 1);
    this.#counted.set(action, answer);
    return answer;
  };

  #asksAfterOutside(tool: string, external: boolean): boolean {
    const effect = this.#team.tools.get(tool)?.effect;
    const asks = this.#team.askAfterOutsideText;
    return (effect !== undefined && asks.has(effect)) || (external && asks.has('send'));
  }
  #push(event: RoomEvent): void {
    this.#events.push(
      Object.freeze(event.on === undefined ? event : { ...event, on: this.#clean(event.on) as string }),
    );
    // Trimmed in blocks, so a busy room does not shift the whole list on every call.
    if (this.#events.length > this.#keep * 2) this.#events = this.#events.slice(-this.#keep);
    this.#counts[event.status] += 1;
    const state = this.#roles.get(event.role);
    if (state) state.counts[event.status] += 1;
  }
  #tally(state: RoleState, tool: string, key: 'ran' | 'asked' | 'refused'): void {
    const tally = state.tools.get(tool) ?? { ran: 0, asked: 0, refused: 0 };
    tally[key] += 1;
    state.tools.set(tool, tally);
  }
  /** The history is written from the guard's own decisions, not from what a caller reports. */
  #record(event: Readonly<GuardDecision>): void {
    const role = this.#agents.get(event.taskId);
    const state = role === undefined ? undefined : this.#roles.get(role);
    if (!role || !state) return;
    if (event.outcome === 'allowed') return;
    // Absent when the model named a tool that does not exist.
    const tool = event.tool ?? '';
    // Any name may come from the model: only the team's own tools are kept by name.
    const known = this.#team.tools.has(tool);
    const yes = event.actionId === undefined ? undefined : this.#approvedBy.get(event.actionId);
    if (event.actionId !== undefined) this.#approvedBy.delete(event.actionId);
    const status = event.outcome === 'succeeded' ? 'ran' : event.outcome === 'failed' ? 'failed' : 'refused';
    if (status === 'refused') {
      this.#alertRefusal(event, state);
      if (tool === MESSAGE_AGENT && event.code === 'GRANT_DENIED' && event.resourceId !== undefined) {
        const to = event.resourceId.slice('agent:'.length);
        state.talkRefused.set(to, (state.talkRefused.get(to) ?? 0) + 1);
      }
      if (known && state.role.rules.has(tool)) {
        // Only what the team file itself refused: a pause or a used-up budget says nothing about the list.
        if (event.code === 'GRANT_DENIED' || event.code === 'RECIPIENT_DENIED') this.#tally(state, tool, 'refused');
      } else if (known) state.tried.set(tool, (state.tried.get(tool) ?? 0) + 1);
    } else {
      if (!yes) this.#tally(state, tool, 'ran');
      const agent = this.#tasks.get(event.taskId);
      const calls = agent ? this.guard.snapshot(agent.task).calls : 0;
      if (calls > state.mostCalls) [state.mostCalls, state.busiest] = [calls, event.taskId];
    }
    this.#push({
      at: this.#clock(),
      agent: event.taskId,
      role,
      tool: known ? tool : 'unknown tool',
      ...(event.resourceId === undefined ? {} : { on: event.resourceId }),
      status,
      ...(event.code === undefined ? {} : { code: event.code }),
      ...(yes === undefined ? {} : { by: yes.by, ...(yes.standing ? { standing: true as const } : {}) }),
    });
  }
  #settled(entry: PendingApproval, outcome: DispatchOutcome): void {
    const found = this.#owner.get(entry.actionId);
    this.#owner.delete(entry.actionId);
    if (!found || outcome.status !== 'denied') return;
    const status = outcome.code === 'APPROVAL_REJECTED' ? 'declined' : 'expired';
    // Anything the guard itself refused is already in the history.
    if (
      status === 'expired' &&
      !['APPROVAL_TIMEOUT', 'APPROVAL_CANCELLED', 'TASK_EXPIRED', 'TASK_REVOKED'].includes(outcome.code)
    )
      return;
    if (this.#deciding.has(entry.actionId)) return;
    this.#push({
      at: this.#clock(),
      ...found,
      tool: entry.tool,
      on: entry.action.resourceId,
      status,
      code: outcome.code,
    });
  }
  readonly #owner = new Map<string, { agent: string; role: string }>();

  #key(agent: string, action: Readonly<Action>): string {
    return JSON.stringify([
      agent,
      action.tool,
      action.resourceId,
      action.recipient ?? null,
      action.resourceVersion ?? null,
    ]);
  }
  #standingFor(agent: string, action: Readonly<Action>): Standing | undefined {
    const now = this.#clock();
    this.#standing = this.#standing.filter(item => item.left > 0 && item.until > now);
    const key = this.#key(agent, action);
    return this.#standing.find(item => item.key === key);
  }

  /** Not a guard decision, so it is written here: the question never reached a person. */
  #turnedAway(state: RoleState, agent: string, tool: string): void {
    this.#unheard += 1;
    this.#push({
      at: this.#clock(),
      agent,
      role: state.role.name,
      tool,
      status: 'refused',
      code: 'APPROVAL_QUEUE_FULL',
    });
  }

  /** Starts one agent of a kind from the team file. `id` defaults to the kind, for teams with one of each. */
  start(role: string, options: { id?: string; principalId?: string; tenantId?: string } = {}): RoomAgent {
    const state = this.#roles.get(role);
    if (!state) throw new AdapterError('INVALID_OPTIONS', 'ROLE');
    const definition = state.role;
    const id = options.id ?? role;
    const task = this.guard.createTask({
      id,
      principalId: options.principalId ?? `agent:${role}`,
      tenantId: options.tenantId ?? this.#tenant,
      grants: [...definition.rules.values()].map(rule => ({ tool: rule.tool, resources: rule.on })),
      allowedRecipients: definition.sendsTo,
      budget: taskBudget({
        maxCalls: definition.maxCalls,
        ttlMs: Math.round(definition.hours * 3_600_000),
        maxConcurrent: definition.maxConcurrent,
        maxCost: definition.maxCost,
        clock: this.#clock,
      }),
    });
    this.#agents.set(id, role);
    let running: Running;
    const dispatch = createDispatcher(
      { guard: this.guard, task },
      { approvals: this.#queue, ...(this.#options.onHostError ? { onHostError: this.#options.onHostError } : {}) },
    );
    const answer: Dispatcher = async (request: ToolCall, callOptions) => {
      const outcome = await dispatch(request, callOptions);
      if (outcome.status === 'denied' && outcome.code === 'APPROVAL_QUEUE_FULL')
        this.#turnedAway(state, id, outcome.tool);
      if (outcome.status !== 'waiting_for_approval') return outcome;
      const entry = this.#queue.get(outcome.actionId);
      if (!entry) return outcome;
      this.#tally(state, entry.tool, 'asked');
      this.#owner.set(entry.actionId, { agent: id, role });
      const standing = this.#standingFor(id, entry.action);
      // Outside text read since the yes was given could be what is asking now: a person looks again.
      // And a call your own check would mark in red was not what they said yes to.
      if (standing && standing.reads === (this.#reads.get(id) ?? 0) && !this.#odd(entry.action, id, role)) {
        standing.left -= 1;
        this.#approvedBy.set(entry.actionId, { by: standing.by, standing: true });
        return this.#carryOut(entry.actionId, standing.by);
      }
      this.#push({
        at: this.#clock(),
        agent: id,
        role,
        tool: entry.tool,
        on: entry.action.resourceId,
        status: 'waiting',
      });
      this.#alertChain(entry, id, definition);
      this.#tellWaiting(entry, id, definition);
      try {
        this.#options.approvals?.onPending?.(entry);
      } catch {
        // Hooks observe; the call still waits.
      }
      return outcome;
    };
    const call: Dispatcher = async (request, callOptions) => {
      running.busy += 1;
      try {
        return await answer(request, callOptions);
      } finally {
        running.busy -= 1;
        this.#forget(id, running);
      }
    };
    const handle: RoomAgent = Object.freeze({
      id,
      role,
      tools: state.specs,
      call,
      stop: () => {
        if (running.stopped) return;
        running.stopped = true;
        this.guard.revokeTask(task);
        state.agents.delete(id);
        if (state.busiest === id) [state.mostCalls, state.busiest] = [0, undefined];
        this.#standing = this.#standing.filter(item => item.agent !== id);
        this.#queue.pending(); // drops what it had waiting
        this.#forget(id, running);
      },
    });
    running = {
      task,
      handle,
      deadline: this.#clock() + definition.hours * 3_600_000,
      busy: 0,
      stopped: false,
      tenant: options.tenantId ?? this.#tenant,
      inbox: [],
      wanted: new Set(),
      told: false,
    };
    this.#tasks.set(id, running);
    state.agents.set(id, running);
    return handle;
  }
  /** Lets go of a stopped agent once its last call is over, so its ID can be used again. */
  #forget(id: string, running: Running): void {
    if (!running.stopped || running.busy > 0 || this.#tasks.get(id) !== running) return;
    this.guard.retireTask(running.task);
    this.#tasks.delete(id);
    this.#agents.delete(id);
    this.#outside.delete(id);
    this.#reads.delete(id);
    this.#handed.delete(id);
  }
  /** What your code says about a call. A thrown error counts as a warning when nobody is looking. */
  #explained(action: Readonly<Action>, id: string, role: string): Explanation | undefined {
    const answer = this.#options.explain?.(action, { id, role });
    return typeof answer === 'string' ? { says: answer } : answer;
  }
  #odd(action: Readonly<Action>, id: string, role: string): boolean {
    try {
      return this.#explained(action, id, role)?.warn !== undefined;
    } catch {
      return true;
    }
  }
  /**
   * Who is in charge (`owner` in the team file) of a waiting call, a standing yes or a kind of agent.
   * Said apart, because a kind of agent may have the same name as the id of a standing yes.
   */
  ownerOf(what: { call: string } | { standing: string } | { role: string }): string | undefined {
    const role =
      'call' in what
        ? this.#owner.get(what.call)?.role
        : 'standing' in what
          ? this.#standing.find(item => item.id === what.standing)?.role
          : what.role;
    return role === undefined ? undefined : this.#roles.get(role)?.role.owner;
  }
  /** Ids of the agents at work. */
  agentIds(): readonly string[] {
    return [...this.#roles.values()].flatMap(state => [...state.agents.keys()]);
  }
  /** A running agent by id. */
  agent(id: string): RoomAgent | undefined {
    const role = this.#agents.get(id);
    return role === undefined ? undefined : this.#roles.get(role)?.agents.get(id)?.handle;
  }

  #did(by: string, did: PersonEvent['did'], what: string): void {
    try {
      this.#options.onPerson?.(Object.freeze({ at: this.#clock(), by, did, what }));
    } catch {
      // Hooks observe; they cannot change what a person decided.
    }
  }
  async #carryOut(actionId: string, by: string): Promise<DispatchOutcome> {
    const id = this.#owner.get(actionId)?.agent ?? '';
    const running = this.#tasks.get(id);
    if (running) running.busy += 1;
    this.#deciding.add(actionId);
    try {
      return await this.#queue.approve(actionId, { approverId: by });
    } finally {
      this.#deciding.delete(actionId);
      this.#approvedBy.delete(actionId);
      if (running) {
        running.busy -= 1;
        this.#forget(id, running);
      }
    }
  }
  /** A person says yes. The call runs now, and the outcome comes back here and to `approvals.onSettled`. */
  async approve(actionId: string, options: ApproveOptions): Promise<DispatchOutcome> {
    const by = person(options?.by);
    const entry = this.#queue.get(actionId);
    const owner = this.#owner.get(actionId);
    if (!entry || !owner) throw new AdapterError('APPROVAL_NOT_FOUND');
    if (options.digest !== undefined && options.digest !== entry.digest)
      throw new AdapterError('APPROVAL_NOT_ACCEPTED', 'DIGEST');
    let next: { calls: number; minutes: number } | undefined;
    if (options.next !== undefined) {
      if (this.#team.tools.get(entry.tool)?.everyTime) throw new AdapterError('INVALID_OPTIONS', 'EVERY_TIME');
      if (this.#odd(entry.action, owner.agent, owner.role)) throw new AdapterError('INVALID_OPTIONS', 'WARNED');
      next = {
        calls: count(options.next?.calls, 1, 50, 'NEXT_CALLS'),
        minutes: count(options.next?.minutes, 1, 1_440, 'NEXT_MINUTES'),
      };
    }
    const key = this.#key(owner.agent, entry.action);
    // As it was when the person decided: what the agent reads while the call runs is news to them.
    const reads = this.#reads.get(owner.agent) ?? 0;
    this.#approvedBy.set(actionId, { by, standing: false });
    this.#did(by, 'approved', actionId);
    const outcome = await this.#carryOut(actionId, by);
    if (outcome.status !== 'ok') return outcome;
    if (this.#yes.size >= MAX_KEYS) this.#yes.delete(this.#yes.keys().next().value!);
    this.#yes.set(key, (this.#yes.get(key) ?? 0) + 1);
    if (next) {
      this.#standing = this.#standing.filter(item => item.key !== key);
      this.#standing.push({
        id: `s${++this.#standingId}`,
        reads,
        key,
        by,
        ...owner,
        tool: entry.tool,
        on: entry.action.resourceId,
        left: next.calls,
        until: this.#clock() + next.minutes * 60_000,
      });
    }
    return outcome;
  }
  /** A person says no. Nothing runs. */
  decline(actionId: string, options: { by: string }): void {
    const by = person(options?.by);
    this.#queue.reject(actionId);
    this.#did(by, 'declined', actionId);
  }
  /** Ends a standing yes early. */
  endStanding(id: string, options: { by: string }): void {
    const by = person(options?.by);
    const before = this.#standing.length;
    this.#standing = this.#standing.filter(item => item.id !== id);
    if (this.#standing.length !== before) this.#did(by, 'ended-standing', id);
  }
  /**
   * Refuses every new call of one kind of agent, or of all of them. Counters, budgets and what
   * the agents have read stay as they are. A call already running finishes.
   */
  pause(role: string | undefined, options: { by: string }): void {
    this.#setPause(role, person(options?.by), true);
  }
  resume(role: string | undefined, options: { by: string }): void {
    this.#setPause(role, person(options?.by), false);
  }
  #setPause(role: string | undefined, by: string, on: boolean): void {
    if (role === undefined) this.#allPaused = on;
    else if (!this.#roles.has(role)) throw new AdapterError('INVALID_OPTIONS', 'ROLE');
    else if (on) this.#paused.add(role);
    else this.#paused.delete(role);
    this.#did(by, on ? 'paused' : 'resumed', role ?? 'everyone');
  }
  /** Switches one tool off or on for every agent. */
  switchTool(tool: string, on: boolean, options: { by: string }): void {
    const by = person(options?.by);
    if (!this.#team.tools.has(tool)) throw new AdapterError('INVALID_OPTIONS', 'TOOL');
    if (on) this.#off.delete(tool);
    else this.#off.add(tool);
    this.#did(by, on ? 'switched-on' : 'switched-off', tool);
  }

  #waiting(entry: PendingApproval, withArguments: boolean): WaitingView | undefined {
    const owner = this.#owner.get(entry.actionId);
    const words = this.#team.tools.get(entry.tool);
    if (!owner || !words) return undefined;
    const { action } = entry;
    const from = this.#outside.get(owner.agent);
    const rule = this.#team.roles.get(owner.role)?.rules.get(entry.tool);
    const size = withArguments ? JSON.stringify(action.args).length : 0;
    let sentence: string | undefined;
    let show: Record<string, string> | undefined;
    let warn: string | undefined;
    let advice: string | undefined;
    if (withArguments)
      try {
        const answer = this.#explained(action, owner.agent, owner.role);
        const said = answer?.says;
        if (typeof said === 'string' && said.trim() !== '') sentence = said.slice(0, 500);
        if (typeof answer?.warn === 'string') warn = answer.warn.slice(0, 500);
        if (typeof answer?.advice === 'string') advice = answer.advice.slice(0, 500);
        if (answer?.show)
          show = Object.fromEntries(Object.entries(answer.show).map(([label, value]) => [label, cut(String(value))]));
      } catch {
        // Without the sentence the person still sees the tool, the resource and the arguments.
      }
    return Object.freeze({
      id: entry.actionId,
      digest: entry.digest,
      ...owner,
      tool: entry.tool,
      does: words.does,
      effect: words.effect,
      on: words.names?.[action.resourceId] ?? (this.#clean(action.resourceId) as string),
      ...(action.recipient === undefined ? {} : { recipient: action.recipient }),
      ...(action.resourceVersion === undefined ? {} : { version: action.resourceVersion }),
      ...(sentence === undefined ? {} : { sentence }),
      ...(warn === undefined ? {} : { warn }),
      ...(advice === undefined ? {} : { advice }),
      ...(show === undefined ? {} : { show }),
      ...(withArguments
        ? { args: size > MAX_TEXT && entry.tool !== MESSAGE_AGENT ? cut(JSON.stringify(action.args)) : action.args }
        : {}),
      since: entry.queuedAt,
      afterOutsideText: this.#outside.has(owner.agent),
      ...(from?.does === undefined ? {} : { outsideText: from.does }),
      ...(from?.through.length ? { outsideThrough: from.through } : {}),
      ...(rule && !asksFor(rule, action.resourceId) && this.#asksAfterOutside(entry.tool, action.external === true)
        ? { askedBecauseOfIt: true as const }
        : {}),
      before: this.#yes.get(this.#key(owner.agent, action)) ?? 0,
      canRepeat: words.everyTime !== true,
    });
  }
  /** Everything the page shows, as plain JSON. Pass `arguments: false` to leave out what the calls would send. */
  snapshot(options: { arguments?: boolean } = {}): RoomSnapshot {
    const now = this.#clock();
    const pending = this.#queue.pending();
    const held = new Set<string>();
    const described = this.guard.describe();
    const outsideTools = new Set(described.tools.filter(tool => tool.readsUntrusted === true).map(tool => tool.name));
    const facts = new Map(described.tools.map(tool => [tool.name, tool]));
    const always = new Set(described.tools.filter(tool => tool.requiresApproval).map(tool => tool.name));
    const kinds = [...this.#roles.values()].map(
      ({ role, agents, counts, tools, tried, sent, talkRefused, leaks, mostCalls }) => ({
        role: role.name,
        job: role.job,
        ...(role.owner === undefined ? {} : { owner: role.owner }),
        ...(role.group === undefined ? {} : { group: role.group }),
        agents: agents.size - overdue(agents.values(), now),
        paused: this.#allPaused || this.#paused.has(role.name),
        can: [...role.rules.values()].map(rule => {
          held.add(rule.tool);
          const words = this.#team.tools.get(rule.tool)!;
          // `on: ['*'], ask: ['x']` is everything, except that x asks: both have to be on the page.
          const places = [...rule.on, ...[...rule.ask].filter(id => !rule.on.includes(id))];
          const on = places.map(id => ({
            id,
            name: words.names?.[id] ?? (id === '*' ? 'everything' : id),
            ask: always.has(rule.tool) || asksFor(rule, id),
          }));
          const asking = on.filter(item => item.ask).length;
          return Object.freeze({
            tool: rule.tool,
            does: words.does,
            effect: words.effect,
            on,
            ask: asking === 0 ? 'never' : asking === on.length ? 'always' : 'some',
            ...(rule.because === undefined ? {} : { because: rule.because }),
            ...(rule.askAfter === undefined ? {} : { askAfter: rule.askAfter }),
            uses: words.uses ?? [],
            readsOutside: outsideTools.has(rule.tool),
            sendsOutside: facts.get(rule.tool)?.sendsExternal === true,
            untrustedContext: facts.get(rule.tool)?.untrustedContext ?? described.untrustedContextDefault,
            everyTime: words.everyTime === true,
            controlPlane: facts.get(rule.tool)?.controlPlane === true,
            off: this.#off.has(rule.tool),
            ...(tools.get(rule.tool) ?? { ran: 0, asked: 0, refused: 0 }),
          } satisfies PermissionView);
        }),
        tried: [...tried].map(([tool, times]) => ({ tool, does: this.#team.tools.get(tool)!.does, times })),
        readsOutside: [...role.rules.keys()]
          .filter(tool => outsideTools.has(tool))
          .map(tool => this.#team.tools.get(tool)!.does),
        talksTo: [...role.talksTo].map(([name, talk]) => ({ role: name, ...talk, sent: sent.get(name) ?? 0 })),
        talkRefused: [...talkRefused].map(([name, times]) => ({ role: name, times })),
        leaksStopped: leaks,
        sendsTo: role.sendsTo,
        maxCalls: role.maxCalls,
        hours: role.hours,
        mostCalls,
        counts: { ...counts },
      }),
    );
    const byName = new Map(kinds.map(kind => [kind.role, kind]));
    const roles: RoleView[] = kinds.map(kind =>
      Object.freeze({
        ...kind,
        reach: reachOf(kind, byName, this.#team.askAfterOutsideText, kind.readsOutside.length > 0),
      }),
    );
    this.#standing = this.#standing.filter(item => item.left > 0 && item.until > now);
    const waiting = pending
      .slice(0, MAX_SHOWN)
      .map(entry => this.#waiting(entry, options.arguments !== false))
      .filter(item => item !== undefined);
    const base = {
      kind: 'agent-guard-control-room' as const,
      schemaVersion: 1 as const,
      name: this.#team.name,
      at: now,
      paused: this.#allPaused,
      counts: { ...this.#counts },
      waitingTotal: pending.length,
      waitingLong: pending.filter(entry => now - entry.queuedAt >= 3_600_000).length,
      turnedAway: this.#unheard,
      waiting,
      standing: this.#standing.map(({ id, by, role, agent, tool, on, left, until }) => {
        const words = this.#team.tools.get(tool)!;
        return { id, by, role, agent, does: words.does, on: words.names?.[on] ?? on, left, until };
      }),
      roles,
      tools: [...this.#team.tools].map(([tool, words]) => ({
        tool,
        does: words.does,
        effect: words.effect,
        off: this.#off.has(tool),
        unused: !held.has(tool),
      })),
      credentials: [...this.#team.credentials].map(([name, says]) => {
        const tools = [...this.#team.tools].filter(([, words]) => words.uses?.includes(name)).map(([tool]) => tool);
        return {
          name,
          says,
          held: this.#credentials.has(name),
          tools,
          roles: kinds.filter(kind => kind.can.some(item => tools.includes(item.tool))).map(kind => kind.role),
          reachedBy: keyWays(name, roles),
        };
      }),
      askAfterOutsideText: [...this.#team.askAfterOutsideText],
      events: this.#events.slice(-this.#keep),
      rules: this.#rules,
    };
    return Object.freeze({ ...base, problems: findProblems(base, described) });
  }
}
