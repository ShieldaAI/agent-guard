import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  Action,
  AgentGuard,
  Capability,
  ExecutionResult,
  Json,
  TaskHandle,
  TaskStatus,
  ToolDefinition,
} from '@shieldaai/agent-guard';
import { GuardErrorCatalog, isGuardError } from '@shieldaai/agent-guard';
import { modelMessage, outcomeFromError } from './outcomes.js';

/**
 * Codes a decision service throws to its host (the HTTP server turns them into error
 * responses). They never carry request data.
 * - INVALID_OPTIONS: a service option or tool definition is wrong (host configuration).
 * - REQUEST_INVALID: a request field is missing, has the wrong type or is out of range.
 * - TASK_NOT_FOUND: no live task has this ID.
 * - TASK_EXISTS: a live task already has this ID.
 * - TASK_LIMIT: the service holds `maxTasks` live tasks; retry once some have ended.
 * - ACTION_NOT_FOUND: the action is unknown to this task, or has already finished.
 * - APPROVAL_NOT_ACCEPTED: the guard refused to issue the approval (detail: its code).
 */
export type DecisionErrorCode =
  | 'INVALID_OPTIONS'
  | 'REQUEST_INVALID'
  | 'TASK_NOT_FOUND'
  | 'TASK_EXISTS'
  | 'TASK_LIMIT'
  | 'ACTION_NOT_FOUND'
  | 'APPROVAL_NOT_ACCEPTED';

/** A refused request to a decision service. `detail` is a field name or an uppercase code, never request data. */
export class DecisionError extends Error {
  readonly code: DecisionErrorCode;
  readonly detail?: string;
  constructor(code: DecisionErrorCode, detail?: string) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'DecisionError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** A tool as a decision service registers it: a guard tool definition without `execute`, because the caller runs it. */
export type DecisionToolDefinition = Omit<ToolDefinition, 'execute'>;

/** Options for `createTask()`. The budget is relative, so a remote host needs no synchronized clock. */
export interface DecisionTaskOptions {
  /** Letters, digits and `._:-`, at most 128 characters. Default: a random UUID. */
  id?: string;
  /** Who the agent acts for, as authenticated by the host. */
  principalId: string;
  /** The tenant whose resources the task may touch, as authenticated by the host. */
  tenantId: string;
  grants: readonly Capability[];
  budget: {
    maxCalls: number;
    /** How long the task lives, in milliseconds. At most `maxTaskTtlMs`. */
    ttlMs: number;
    /** Default 1. */
    maxConcurrent?: number;
    /** Default 0. */
    maxCost?: number;
  };
  /** Exact recipients an external call may target. Default none. */
  allowedRecipients?: readonly string[];
}

/** What `createTask()` returns. `token` is the only copy: hand it to the agent side and keep no other. */
export interface CreatedTask {
  readonly taskId: string;
  readonly token: string;
  /** Clock milliseconds. */
  readonly deadline: number;
}

/** The caller may run the tool now, with exactly `args`, and must then call `report()`. */
export interface AllowDecision {
  readonly decision: 'allow';
  readonly tool: string;
  readonly actionId: string;
  /** `sha256:` digest that names this exact call. */
  readonly digest: string;
  /** The arguments as the tool's parser normalized them. Run the tool with these, not the original ones. */
  readonly args: Json;
  readonly resourceId: string;
  /** Report before this time (clock milliseconds), or the call is recorded as failed with an unknown effect. */
  readonly leaseExpiresAt: number;
}
/** Nothing may run. `message` is written for the model and never contains request data. */
export interface DenyDecision {
  readonly decision: 'deny';
  readonly tool: string;
  readonly code: string;
  readonly detail?: string;
  /** True only when the same call later may succeed. */
  readonly retryable: boolean;
  readonly message: string;
  readonly actionId?: string;
}
/** A person has to approve the call first. Ask again with `wait()`. */
export interface ApprovalDecision {
  readonly decision: 'require_approval';
  readonly tool: string;
  readonly actionId: string;
  readonly digest: string;
  readonly message: string;
}
export type Decision = AllowDecision | DenyDecision | ApprovalDecision;

/** What the caller says happened after an `allow`. */
export interface DecisionReport {
  outcome: 'succeeded' | 'failed';
  /**
   * With `succeeded`: the cost the call used, a safe integer from 0 to the tool's `maxCost`.
   * Without it the full `maxCost` is charged. A failed call is always charged `maxCost`.
   */
  actualCost?: number;
}
/** How the guard recorded a reported call. */
export type ReportResult =
  | { readonly status: 'succeeded'; readonly charged: number }
  | {
      readonly status: 'failed';
      readonly code: string;
      readonly detail?: string;
      readonly message: string;
    };

/** One action waiting for a person, as `pending()` lists it. Arguments came from the model: show them as data. */
export interface PendingDecision {
  readonly actionId: string;
  readonly digest: string;
  readonly taskId: string;
  readonly principalId: string;
  readonly tenantId: string;
  readonly tool: string;
  readonly args: Json;
  readonly resourceId: string;
  readonly external: boolean;
  readonly recipient?: string;
  /** Clock milliseconds. */
  readonly queuedAt: number;
  /** `approved` once a person approved it and the agent side has not yet collected it. */
  readonly state: 'pending' | 'approved';
}

/** Options for `new DecisionService()`. Every limit has a default. */
export interface DecisionServiceOptions {
  /** The guard that decides. Register every tool through `service.tool()`. */
  guard: AgentGuard;
  /** Must be the guard's clock. Default `Date.now`. */
  clock?: () => number;
  /** How long the caller has to report after an `allow`, in milliseconds. Integer 1,000-3,600,000, default 60,000. */
  leaseMs?: number;
  /** Longest task lifetime, in milliseconds. Integer 1,000-2,592,000,000, default 86,400,000. */
  maxTaskTtlMs?: number;
  /** Live tasks at once. Integer 1-1,000,000, default 10,000. */
  maxTasks?: number;
  /** Actions waiting for a person at once. Integer 1-100,000, default 1,000. */
  maxPending?: number;
  /** Actions one task may have waiting. Integer 1-10,000, default 10. */
  maxPendingPerTask?: number;
  /** Longest an action may wait for a person, in milliseconds. Integer 1,000-2,592,000,000, default 86,400,000. */
  maxWaitMs?: number;
  /** How long a given approval stays usable before the agent side collects it. Integer 1,000-86,400,000, default 600,000. */
  approvalTtlMs?: number;
}

type TaskEntry = {
  id: string;
  handle: TaskHandle;
  tokenHash: Buffer;
  deadline: number;
  principalId: string;
  tenantId: string;
};
type Lease = {
  actionId: string;
  taskId: string;
  tool: string;
  maxCost: number;
  expiresAt: number;
  settle(result: { ok: true; actualCost?: number } | { ok: false; code: string }): void;
  run?: Promise<ExecutionResult>;
};
type Starting = { onStart(lease: Lease): void; actionId: string; taskId: string; tool: string; maxCost: number };
type PendingEntry = {
  view: PendingDecision;
  prepared: Parameters<AgentGuard['execute']>[0];
  task: TaskEntry;
  state: 'pending' | 'approved' | 'collected' | 'closed';
  /** The call itself (tool, normalized arguments, resource, recipient): a repeat of it finds this entry. */
  key: string;
  approvalId?: string;
  approvalExpiresAt?: number;
  /** Set once the entry can no longer run: the denial the agent side receives. */
  denial?: DenyDecision;
  closedAt?: number;
  waiters: Set<() => void>;
};
type Finished = { taskId: string; result: ReportResult; at: number };

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
// Unlike the in-process queue, the same call made again collects an approval: the model is told so.
const WAITING_MESSAGE =
  'This action is waiting for approval from a person. Do not repeat the call now; tell the user it is pending review. Once a person has approved it, the same call with the same arguments will run.';
const TOKEN = /^agd_[A-Za-z0-9_-]{43}$/;
const MAX_FINISHED = 100_000;
/** callIds one task may have on record at once. */
const MAX_CALLS_PER_TASK = 10_000;
/** Longest a callId is remembered: a retry after a lost answer comes within seconds. */
const MAX_CALL_RECORD_MS = 300_000;

function bounded(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    throw new DecisionError('INVALID_OPTIONS', name);
  return value;
}
function invalid(field: string): never {
  throw new DecisionError('REQUEST_INVALID', field);
}
function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max || value.includes('\0')) invalid(field);
  return value;
}
function count(value: unknown, field: string, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}
/** Refuses fields a request does not define, so a typo is an error rather than a silent default. */
function only(value: object, allowed: readonly string[], at: string): void {
  for (const key of Object.keys(value))
    // The field's name only when it looks like one: a detail never repeats request data.
    if (!allowed.includes(key)) invalid(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) ? `${at}/${key}` : at);
}
/** JSON with object keys sorted, so two equal calls give the same text however their keys were ordered. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
const digestOf = (token: string): Buffer => createHash('sha256').update(token).digest();
function callKey(action: Readonly<Action>): string {
  return canonical([action.tool, action.args, action.resourceId, action.external === true, action.recipient ?? null]);
}
function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}
function deny(tool: string, code: string, actionId?: string, retryable = false): DenyDecision {
  return Object.freeze({
    decision: 'deny',
    tool,
    code,
    retryable,
    message: modelMessage(code),
    ...(actionId === undefined ? {} : { actionId }),
  });
}
/** A denial from a guard error; anything else is a bug in host code and is rethrown. */
function denyFromError(error: unknown, tool: string, phase: 'prepare' | 'execute', actionId?: string): DenyDecision {
  const outcome = outcomeFromError(error, tool, actionId, phase);
  if (!outcome) throw error;
  return Object.freeze({
    decision: 'deny',
    tool,
    code: outcome.code,
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    retryable: outcome.retryable,
    message: outcome.message,
    ...(actionId === undefined ? {} : { actionId }),
  });
}
function failedFromError(error: unknown, tool: string, actionId: string): ReportResult {
  const outcome = outcomeFromError(error, tool, actionId, 'execute');
  if (!outcome) throw error;
  return Object.freeze({
    status: 'failed',
    code: outcome.code,
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    message: outcome.message,
  });
}

/**
 * Decision-only authorization for tools that run outside this process: a Python agent, an MCP
 * gateway, another service. The caller asks `decide()`; on `allow` it runs the tool itself with
 * the returned arguments and then calls `report()`. Every check is the guard's own: grants,
 * tenant, recipients, sensitive and untrusted data, approvals, budgets and the policy. While a
 * call is between `allow` and `report()` it counts against the task's concurrency and holds
 * its maximum cost, as an in-process call does.
 *
 * What the guard cannot do here: stop a call the caller has already started (revoking a task
 * only stops new decisions), or see the result. If the caller does not report within
 * `leaseMs`, the call is recorded as failed with an unknown effect and charged its full cost.
 */
export class DecisionService {
  readonly #guard: AgentGuard;
  readonly #clock: () => number;
  readonly #leaseMs: number;
  readonly #maxTtl: number;
  readonly #maxTasks: number;
  readonly #maxPending: number;
  readonly #maxPerTask: number;
  readonly #maxWait: number;
  readonly #approvalTtl: number;
  readonly #tools = new Map<string, number>();
  readonly #tasks = new Map<string, TaskEntry>();
  readonly #byToken = new Map<string, TaskEntry>();
  readonly #starting = new WeakMap<Readonly<Action>, Starting>();
  readonly #leases = new Map<string, Lease>();
  readonly #finished = new Map<string, Finished>();
  readonly #pending = new Map<string, PendingEntry>();
  /** Answers by task and `callId`, oldest first, kept for `leaseMs`. */
  readonly #calls = new Map<
    string,
    { asked: string; answer: Promise<Decision>; at: number; settled?: Decision; task: TaskEntry }
  >();
  readonly #callsPerTask = new Map<TaskEntry, number>();
  #sweptAt = Number.NEGATIVE_INFINITY;

  constructor(options: DecisionServiceOptions) {
    if (options === null || typeof options !== 'object') throw new DecisionError('INVALID_OPTIONS');
    const guard = options.guard;
    if (
      guard === null ||
      typeof guard !== 'object' ||
      typeof guard.prepare !== 'function' ||
      typeof guard.executeDetailed !== 'function'
    )
      throw new DecisionError('INVALID_OPTIONS', 'guard');
    if (options.clock !== undefined && typeof options.clock !== 'function')
      throw new DecisionError('INVALID_OPTIONS', 'clock');
    this.#guard = guard;
    this.#clock = options.clock ?? Date.now;
    this.#leaseMs = bounded(options.leaseMs, 60_000, 1_000, 3_600_000, 'leaseMs');
    this.#maxTtl = bounded(options.maxTaskTtlMs, 86_400_000, 1_000, 2_592_000_000, 'maxTaskTtlMs');
    this.#maxTasks = bounded(options.maxTasks, 10_000, 1, 1_000_000, 'maxTasks');
    this.#maxPending = bounded(options.maxPending, 1_000, 1, 100_000, 'maxPending');
    this.#maxPerTask = bounded(options.maxPendingPerTask, 10, 1, 10_000, 'maxPendingPerTask');
    this.#maxWait = bounded(options.maxWaitMs, 86_400_000, 1_000, 2_592_000_000, 'maxWaitMs');
    this.#approvalTtl = bounded(options.approvalTtlMs, 600_000, 1_000, 86_400_000, 'approvalTtlMs');
  }

  /**
   * A complete guard tool definition whose `execute` waits for the caller's report. Register
   * it on this service's guard, for example with `registerApprovedTools(guard, defs.map(d =>
   * service.tool(d)))`. Only tools built here can be decided; any other tool name is denied
   * with TOOL_UNKNOWN, so a tool with its own handler never runs inside `decide()`.
   */
  tool(definition: DecisionToolDefinition): ToolDefinition {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string')
      throw new DecisionError('INVALID_OPTIONS', 'tool');
    if ('execute' in definition) throw new DecisionError('INVALID_OPTIONS', 'execute');
    const maxCost = definition.maxCost ?? 0;
    this.#tools.set(definition.name, maxCost);
    return Object.freeze({
      ...definition,
      execute: (_args: Json, context: { signal: AbortSignal; action: Readonly<Action> }) =>
        this.#hold(context.action, context.signal),
    });
  }

  /** Creates a task and returns its bearer token. Throws TASK_EXISTS, TASK_LIMIT or REQUEST_INVALID. */
  createTask(options: DecisionTaskOptions): CreatedTask {
    this.#sweep();
    if (options === null || typeof options !== 'object') invalid('task');
    const id = options.id === undefined ? randomUUID() : options.id;
    if (typeof id !== 'string' || !ID.test(id)) invalid('id');
    const principalId = text(options.principalId, 'principalId');
    const tenantId = text(options.tenantId, 'tenantId');
    if (!Array.isArray(options.grants) || options.grants.length > 1_000) invalid('grants');
    const grants = options.grants.map((grant, index) => {
      if (grant === null || typeof grant !== 'object') invalid(`grants/${index}`);
      only(grant, ['tool', 'resources'], `grants/${index}`);
      if (!Array.isArray(grant.resources) || grant.resources.length === 0 || grant.resources.length > 10_000)
        invalid(`grants/${index}/resources`);
      return {
        tool: text(grant.tool, `grants/${index}/tool`, 256),
        resources: (grant.resources as readonly unknown[]).map((resource: unknown, item: number) => {
          const value = text(resource, `grants/${index}/resources/${item}`, 1024);
          // `*` is every resource; `ticket:*` would read as a prefix but match only itself.
          if (value !== '*' && value.includes('*')) invalid(`grants/${index}/resources/${item}`);
          return value;
        }),
      };
    });
    const budget = options.budget;
    if (budget === null || typeof budget !== 'object') invalid('budget');
    only(budget, ['maxCalls', 'ttlMs', 'maxConcurrent', 'maxCost'], 'budget');
    const maxCalls = count(budget.maxCalls, 'budget/maxCalls');
    const ttlMs = count(budget.ttlMs, 'budget/ttlMs');
    if (ttlMs < 1 || ttlMs > this.#maxTtl) invalid('budget/ttlMs');
    const maxConcurrent = count(budget.maxConcurrent, 'budget/maxConcurrent', 1);
    const maxCost = count(budget.maxCost, 'budget/maxCost', 0);
    let allowedRecipients: string[] | undefined;
    if (options.allowedRecipients !== undefined) {
      if (!Array.isArray(options.allowedRecipients) || options.allowedRecipients.length > 1_000)
        invalid('allowedRecipients');
      allowedRecipients = options.allowedRecipients.map((recipient, index) =>
        text(recipient, `allowedRecipients/${index}`, 1024),
      );
    }
    if (this.#tasks.has(id)) throw new DecisionError('TASK_EXISTS');
    if (this.#tasks.size >= this.#maxTasks) throw new DecisionError('TASK_LIMIT');
    const deadline = this.#clock() + ttlMs;
    let handle: TaskHandle;
    try {
      handle = this.#guard.createTask({
        id,
        principalId,
        tenantId,
        grants,
        budget: { maxCalls, maxConcurrent, maxCost, deadline },
        ...(allowedRecipients === undefined ? {} : { allowedRecipients }),
      });
    } catch (error) {
      if (isGuardError(error) && error.code === 'DUPLICATE_TASK') throw new DecisionError('TASK_EXISTS');
      if (isGuardError(error)) invalid(error.code === 'INVALID_TASK' ? 'task' : error.code);
      throw error;
    }
    const token = `agd_${randomBytes(32).toString('base64url')}`;
    const tokenHash = digestOf(token);
    const entry: TaskEntry = { id, handle, tokenHash, deadline, principalId, tenantId };
    this.#tasks.set(id, entry);
    this.#byToken.set(tokenHash.toString('hex'), entry);
    return Object.freeze({ taskId: id, token, deadline });
  }

  /**
   * The task ID a bearer token belongs to, or undefined. Comparison is by SHA-256 digest, so
   * the token itself is never kept. An expired task's token still authenticates until the task
   * is swept, so its agent can collect final reports; every decision for it is denied.
   */
  authenticate(token: string): string | undefined {
    if (typeof token !== 'string' || !TOKEN.test(token)) return undefined;
    const hash = digestOf(token);
    const entry = this.#byToken.get(hash.toString('hex'));
    return entry && timingSafeEqual(entry.tokenHash, hash) ? entry.id : undefined;
  }

  /** Stops the task and every task it could act through. Calls already allowed may still be running at the caller. */
  revokeTask(taskId: string): void {
    this.#guard.revokeTask(this.#task(taskId).handle);
    for (const entry of this.#pending.values())
      if (entry.task.id === taskId && (entry.state === 'pending' || entry.state === 'approved'))
        this.#close(entry, deny(entry.view.tool, 'TASK_REVOKED', entry.view.actionId));
  }

  /** The guard's view of the task: counters, budget and whether it is revoked. */
  status(taskId: string): Readonly<TaskStatus> {
    return this.#guard.snapshot(this.#task(taskId).handle);
  }

  /**
   * Decides one call. Never throws for a guard decision: denials come back as `deny`.
   *
   * `callId` makes the request safe to repeat: the same task sending the same `callId` again
   * within `leaseMs` gets the first answer back (the same `actionId`) instead of a second call,
   * so a caller that lost an answer to a timeout can simply ask again. Reusing a `callId` for a
   * different tool or arguments is refused with REQUEST_INVALID.
   */
  async decide(taskId: string, request: { tool: string; args?: Json; callId?: string }): Promise<Decision> {
    const task = this.#task(taskId);
    if (request === null || typeof request !== 'object') invalid('request');
    if (request.callId === undefined) return this.#decide(task, request);
    if (typeof request.callId !== 'string' || !ID.test(request.callId)) invalid('callId');
    // Keyed by the task entry's token digest, so a later task with the same ID shares nothing.
    const slot = `${task.tokenHash.toString('hex')}:${request.callId}`;
    // Only a digest of the request is kept: 32 bytes, whatever the arguments weigh.
    let asked: string;
    try {
      asked = createHash('sha256')
        .update(canonical([request.tool, request.args ?? {}]))
        .digest('hex');
    } catch {
      invalid('args'); // nested too deep to read
    }
    const earlier = this.#calls.get(slot);
    if (earlier) {
      if (earlier.asked !== asked) invalid('callId');
      // Still being decided: the same answer, once.
      if (earlier.settled === undefined) return earlier.answer;
      const first = earlier.settled;
      // An allowed call: the same answer while it runs. Once it ended, it is never handed out again.
      if (first.decision === 'allow') {
        let revoked = false;
        try {
          revoked = this.#guard.snapshot(task.handle).revoked;
        } catch {
          revoked = true;
        }
        if (revoked) return deny(first.tool, 'TASK_REVOKED', first.actionId);
        return this.#leases.has(first.actionId) ? first : deny(first.tool, 'ACTION_USED', first.actionId);
      }
      // A final denial stays final. Anything that can change (a pending approval, a denial that
      // may pass) is decided again, which also collects an approval given since.
      if (first.decision === 'deny' && !first.retryable) return first;
    } else {
      if (this.#calls.size >= MAX_FINISHED) {
        // The oldest record goes, and its task's count with it.
        const [oldest, evicted] = this.#calls.entries().next().value!;
        this.#calls.delete(oldest);
        this.#release(evicted.task);
      }
      const held = this.#callsPerTask.get(task) ?? 0;
      if (held >= MAX_CALLS_PER_TASK) throw new DecisionError('TASK_LIMIT', 'callId');
      this.#callsPerTask.set(task, held + 1);
    }
    const record: { asked: string; answer: Promise<Decision>; at: number; settled?: Decision; task: TaskEntry } = {
      asked,
      answer: this.#decide(task, request),
      at: earlier?.at ?? this.#clock(),
      task,
    };
    this.#calls.set(slot, record);
    const forget = () => {
      if (this.#calls.get(slot) !== record) return;
      this.#calls.delete(slot);
      this.#release(task);
    };
    record.answer.then(decision => {
      record.settled = decision;
      // Arguments that never passed the schema are not worth keeping: asking again decides again.
      if (decision.decision === 'deny' && (decision.code === 'ARGUMENT_INVALID' || decision.code === 'INVALID_JSON'))
        forget();
      // A request that failed (not a decision) leaves no record, so it can be sent again.
    }, forget);
    return record.answer;
  }

  #release(task: TaskEntry): void {
    const held = (this.#callsPerTask.get(task) ?? 1) - 1;
    if (held > 0) this.#callsPerTask.set(task, held);
    else this.#callsPerTask.delete(task);
  }

  async #decide(task: TaskEntry, request: { tool: string; args?: Json }): Promise<Decision> {
    const tool = text(request.tool, 'tool', 256);
    if (!this.#tools.has(tool)) return deny(tool, 'TOOL_UNKNOWN');
    let prepared: Parameters<AgentGuard['execute']>[0];
    try {
      prepared = await this.#guard.prepare(task.handle, { tool, args: request.args ?? {} });
    } catch (error) {
      return denyFromError(error, tool, 'prepare');
    }
    if (!prepared.requiresApproval) return this.#start(task, prepared, undefined);
    // Asking again for a call that already waits does not queue it twice: the agent gets the
    // same action back, and once a person approved it, this call collects the approval.
    this.#prune();
    const key = callKey(prepared.action);
    for (const entry of this.#pending.values()) {
      if (entry.task !== task || entry.key !== key) continue;
      if (entry.state === 'pending') return this.#approvalDecision(entry);
      if (entry.state === 'approved') return this.#collect(task, entry);
    }
    return this.#enqueue(task, prepared, key);
  }

  /**
   * Asks again about an action that needed approval. Returns `allow` once a person approved it
   * (the lease starts now), `deny` when it was rejected or can no longer run, and
   * `require_approval` when nobody has decided within `timeoutMs` (0-30,000, default 0).
   */
  async wait(taskId: string, actionId: string, options: { timeoutMs?: number } = {}): Promise<Decision> {
    const task = this.#task(taskId);
    const timeoutMs = options?.timeoutMs ?? 0;
    if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30_000)
      invalid('timeoutMs');
    this.#prune();
    const entry = this.#pending.get(text(actionId, 'actionId', 128));
    if (!entry || entry.task.id !== task.id) throw new DecisionError('ACTION_NOT_FOUND');
    if (entry.state === 'pending' && timeoutMs > 0) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        function done() {
          clearTimeout(timer);
          entry!.waiters.delete(done);
          resolve();
        }
        entry.waiters.add(done);
      });
      this.#prune();
    }
    switch (entry.state) {
      case 'pending':
        return this.#approvalDecision(entry);
      case 'collected':
        return deny(entry.view.tool, 'ACTION_USED', entry.view.actionId);
      case 'closed':
        return entry.denial!;
      case 'approved':
        return this.#collect(task, entry);
    }
  }

  /** Hands an approved action out, once, and starts its lease. */
  async #collect(task: TaskEntry, entry: PendingEntry): Promise<Decision> {
    // Marked before the await, so two collectors cannot both start it.
    entry.state = 'collected';
    entry.closedAt = this.#clock();
    const decision = await this.#start(task, entry.prepared, entry.approvalId);
    if (decision.decision !== 'deny') return decision;
    // The guard spends an approval only when the call starts. A denial that may pass later (too
    // many calls at once, a busy policy) keeps it for the next try; any other ends the action.
    // A full cost budget can be only cost other calls hold for now; that passes too.
    let passing = decision.retryable;
    if (!passing && decision.code === 'COST_BUDGET_EXCEEDED')
      try {
        passing = this.#guard.snapshot(task.handle).reserved > 0;
      } catch {
        passing = false;
      }
    if (passing && entry.state === 'collected') {
      entry.state = 'approved';
      delete entry.closedAt;
      // The approval is kept, so the agent side may ask again.
      if (!decision.retryable) return Object.freeze({ ...decision, retryable: true });
    } else if (entry.state === 'collected') this.#close(entry, decision);
    return decision;
  }

  /** Records what happened to an allowed call. A repeated report returns the first result. */
  async report(taskId: string, actionId: string, report: DecisionReport): Promise<ReportResult> {
    const task = this.#task(taskId);
    text(actionId, 'actionId', 128);
    if (report === null || typeof report !== 'object') invalid('report');
    if (report.outcome !== 'succeeded' && report.outcome !== 'failed') invalid('outcome');
    const lease = this.#leases.get(actionId);
    if (!lease || lease.taskId !== task.id || lease.run === undefined) {
      const finished = this.#finished.get(actionId);
      if (finished && finished.taskId === task.id) return finished.result;
      throw new DecisionError('ACTION_NOT_FOUND');
    }
    if (report.actualCost !== undefined) {
      // Checked here: the guard revokes a task whose handler reports a cost over the maximum.
      const cost = report.actualCost;
      if (report.outcome !== 'succeeded' || typeof cost !== 'number' || !Number.isSafeInteger(cost))
        invalid('actualCost');
      if (cost < 0 || cost > lease.maxCost) invalid('actualCost');
    }
    lease.settle(
      report.outcome === 'succeeded'
        ? { ok: true, ...(report.actualCost === undefined ? {} : { actualCost: report.actualCost }) }
        : { ok: false, code: 'CALLER_REPORTED_FAILURE' },
    );
    const run = lease.run;
    try {
      const result = await run;
      return this.#finished.get(actionId)?.result ?? Object.freeze({ status: 'succeeded', charged: result.charged });
    } catch (error) {
      return this.#finished.get(actionId)?.result ?? failedFromError(error, lease.tool, actionId);
    }
  }

  /** Actions waiting for a person, oldest first; `filter` narrows them to one task or tenant. */
  pending(filter: { taskId?: string; tenantId?: string } = {}): readonly PendingDecision[] {
    this.#prune();
    if (filter === null || typeof filter !== 'object') invalid('filter');
    if (filter.taskId !== undefined) text(filter.taskId, 'taskId', 128);
    if (filter.tenantId !== undefined) text(filter.tenantId, 'tenantId');
    return Object.freeze(
      [...this.#pending.values()]
        .filter(entry => entry.state === 'pending' || entry.state === 'approved')
        .filter(entry => filter.taskId === undefined || entry.task.id === filter.taskId)
        .filter(entry => filter.tenantId === undefined || entry.task.tenantId === filter.tenantId)
        .map(entry => Object.freeze({ ...entry.view, state: entry.state as 'pending' | 'approved' })),
    );
  }

  /**
   * Approves one waiting action for `approverId`, after your own code signed the reviewer in
   * and showed them the action. Nothing runs yet: the agent side collects the approval with
   * `wait()` within `approvalTtlMs`. Throws ACTION_NOT_FOUND when it is not waiting, and
   * APPROVAL_NOT_ACCEPTED (detail: the guard's code) when the guard refuses to issue it.
   */
  approve(actionId: string, options: { approverId: string }): { readonly expiresAt: number } {
    const approverId = text(options?.approverId, 'approverId');
    const entry = this.#waiting(actionId);
    const expiresAt = Math.min(this.#clock() + this.#approvalTtl, entry.task.deadline);
    let approvalId: string;
    try {
      approvalId = this.#guard.approve(entry.prepared, { approverId, expiresAt });
    } catch (error) {
      if (!isGuardError(error)) throw error;
      // An approval the guard can never issue (the task ended, its budget is spent, the tool
      // changed) ends the action, and the agent side is told why. A passing problem leaves it waiting.
      if (error.code !== 'INVALID_INPUT' && GuardErrorCatalog[error.code]?.retryable !== true)
        this.#close(
          entry,
          deny(entry.view.tool, error.code === 'INVALID_TASK' ? 'TASK_REVOKED' : error.code, actionId),
        );
      throw new DecisionError('APPROVAL_NOT_ACCEPTED', error.code);
    }
    entry.state = 'approved';
    entry.approvalId = approvalId;
    entry.approvalExpiresAt = expiresAt;
    this.#wake(entry);
    return Object.freeze({ expiresAt });
  }

  /** Denies one waiting action. Nothing runs; the agent side receives APPROVAL_REJECTED. */
  reject(actionId: string): void {
    const entry = this.#waiting(actionId);
    this.#close(entry, deny(entry.view.tool, 'APPROVAL_REJECTED', actionId));
  }

  /** Ends every task. Calls already allowed are recorded as aborted when their reports arrive. */
  close(): void {
    for (const entry of this.#tasks.values()) this.#retire(entry);
  }

  #task(taskId: string): TaskEntry {
    this.#sweep();
    const entry = typeof taskId === 'string' ? this.#tasks.get(taskId) : undefined;
    if (!entry) throw new DecisionError('TASK_NOT_FOUND');
    return entry;
  }

  /** Retires tasks whose deadline and last possible lease have passed, and drops old records. */
  #sweep(): void {
    const now = this.#clock();
    // At most once a second: the scan is linear in the number of tasks.
    if (now - this.#sweptAt < 1_000 && now >= this.#sweptAt) return;
    this.#sweptAt = now;
    for (const entry of [...this.#tasks.values()]) if (now >= entry.deadline + this.#leaseMs) this.#retire(entry);
    for (const [id, finished] of this.#finished)
      if (now - finished.at >= this.#leaseMs) this.#finished.delete(id);
      else break;
    for (const [slot, call] of this.#calls)
      if (now - call.at >= Math.min(this.#leaseMs, MAX_CALL_RECORD_MS)) {
        this.#calls.delete(slot);
        this.#release(call.task);
      } else break;
    this.#prune();
  }
  #retire(entry: TaskEntry): void {
    try {
      this.#guard.retireTask(entry.handle);
    } catch {
      // Already retired or unknown to the guard: nothing left to stop.
    }
    this.#tasks.delete(entry.id);
    this.#byToken.delete(entry.tokenHash.toString('hex'));
    for (const [slot, call] of [...this.#calls]) if (call.task === entry) this.#calls.delete(slot);
    this.#callsPerTask.delete(entry);
    for (const pending of [...this.#pending.values()])
      if (pending.task === entry) {
        // Wakes anyone waiting on it before it is forgotten.
        if (pending.state === 'pending' || pending.state === 'approved')
          this.#close(pending, deny(pending.view.tool, 'TASK_REVOKED', pending.view.actionId));
        this.#pending.delete(pending.view.actionId);
      }
  }

  #approvalDecision(entry: PendingEntry): ApprovalDecision {
    return Object.freeze({
      decision: 'require_approval',
      tool: entry.view.tool,
      actionId: entry.view.actionId,
      digest: entry.view.digest,
      message: WAITING_MESSAGE,
    });
  }

  #enqueue(task: TaskEntry, prepared: Parameters<AgentGuard['execute']>[0], key: string): Decision {
    this.#prune();
    const tool = prepared.action.tool;
    let total = 0;
    let mine = 0;
    for (const entry of this.#pending.values()) {
      if (entry.state !== 'pending' && entry.state !== 'approved') continue;
      total += 1;
      if (entry.task === task) mine += 1;
    }
    if (total >= this.#maxPending || mine >= this.#maxPerTask) return deny(tool, 'APPROVAL_QUEUE_FULL');
    const action = prepared.action;
    const view: PendingDecision = Object.freeze({
      actionId: prepared.id,
      digest: prepared.digest,
      taskId: task.id,
      principalId: task.principalId,
      tenantId: task.tenantId,
      tool,
      args: action.args,
      resourceId: action.resourceId,
      external: action.external === true,
      ...(action.recipient === undefined ? {} : { recipient: action.recipient }),
      queuedAt: this.#clock(),
      state: 'pending',
    });
    const entry: PendingEntry = { view, prepared, task, state: 'pending', key, waiters: new Set() };
    this.#pending.set(prepared.id, entry);
    return this.#approvalDecision(entry);
  }

  #waiting(actionId: string): PendingEntry {
    this.#prune();
    const entry = typeof actionId === 'string' ? this.#pending.get(actionId) : undefined;
    if (!entry || entry.state !== 'pending') throw new DecisionError('ACTION_NOT_FOUND');
    return entry;
  }
  #wake(entry: PendingEntry): void {
    for (const waiter of [...entry.waiters]) waiter();
  }
  #close(entry: PendingEntry, denial: DenyDecision): void {
    entry.state = 'closed';
    entry.denial = denial;
    entry.closedAt = this.#clock();
    this.#wake(entry);
  }

  /** Ends waiting actions that can no longer run and forgets closed ones after a while. */
  #prune(): void {
    const now = this.#clock();
    for (const entry of [...this.#pending.values()]) {
      const { tool, actionId } = entry.view;
      if (entry.state === 'closed' || entry.state === 'collected') {
        // Kept so the agent side can still learn the answer; forgotten after the longest wait.
        // An hour at most: the entry still holds the call's arguments.
        if (now - entry.closedAt! >= Math.min(this.#maxWait, 3_600_000)) this.#pending.delete(actionId);
        continue;
      }
      let code: string | undefined;
      let revoked = false;
      try {
        revoked = this.#guard.snapshot(entry.task.handle).revoked;
      } catch {
        revoked = true;
      }
      if (revoked) code = 'TASK_REVOKED';
      else if (now >= entry.task.deadline) code = 'TASK_EXPIRED';
      else if (entry.state === 'pending' && now - entry.view.queuedAt >= this.#maxWait) code = 'APPROVAL_TIMEOUT';
      else if (entry.state === 'approved' && now >= entry.approvalExpiresAt!) code = 'APPROVAL_EXPIRED';
      if (code !== undefined) this.#close(entry, deny(tool, code, actionId));
    }
  }

  /** Dispatches a prepared call through the guard and returns `allow` once its lease has started. */
  async #start(
    task: TaskEntry,
    prepared: Parameters<AgentGuard['execute']>[0],
    approvalId: string | undefined,
  ): Promise<Decision> {
    const tool = prepared.action.tool;
    let onStart!: (lease: Lease) => void;
    const started = new Promise<Lease>(resolve => {
      onStart = resolve;
    });
    this.#starting.set(prepared.action, {
      onStart,
      actionId: prepared.id,
      taskId: task.id,
      tool,
      maxCost: this.#tools.get(tool) ?? 0,
    });
    const run = this.#guard.executeDetailed(prepared, approvalId === undefined ? {} : { approvalId });
    let first: { lease: Lease } | { error: unknown } | { result: ExecutionResult };
    try {
      first = await Promise.race([
        started.then(lease => ({ lease })),
        run.then(
          result => ({ result }),
          error => ({ error }),
        ),
      ]);
    } finally {
      this.#starting.delete(prepared.action);
    }
    if ('error' in first) return denyFromError(first.error, tool, 'execute', prepared.id);
    if ('result' in first) throw new DecisionError('INVALID_OPTIONS', 'execute');
    const lease = first.lease;
    lease.run = run;
    run.then(
      result => this.#finish(lease, Object.freeze({ status: 'succeeded', charged: result.charged })),
      error => this.#finish(lease, failedFromError(error, tool, prepared.id)),
    );
    return Object.freeze({
      decision: 'allow',
      tool,
      actionId: prepared.id,
      digest: prepared.digest,
      args: prepared.action.args,
      resourceId: prepared.action.resourceId,
      leaseExpiresAt: lease.expiresAt,
    });
  }

  #finish(lease: Lease, result: ReportResult): void {
    this.#leases.delete(lease.actionId);
    if (this.#finished.size >= MAX_FINISHED) this.#finished.delete(this.#finished.keys().next().value!);
    this.#finished.set(lease.actionId, { taskId: lease.taskId, result, at: this.#clock() });
  }

  /** The tool handler: holds the guard's dispatch open until the caller reports, the lease ends or the task stops. */
  #hold(action: Readonly<Action>, signal: AbortSignal): Promise<{ value: Json; actualCost?: number }> {
    const start = this.#starting.get(action);
    if (!start) return Promise.reject(coded('DECISION_ONLY_TOOL'));
    this.#starting.delete(action);
    // Stopped at the moment of dispatch: no lease, so `decide()` answers with the guard's denial.
    if (signal.aborted) return Promise.reject(signal.reason ?? coded('ABORTED'));
    const task = this.#tasks.get(start.taskId);
    const expiresAt = Math.min(this.#clock() + this.#leaseMs, task?.deadline ?? Number.POSITIVE_INFINITY);
    return new Promise((resolve, reject) => {
      let open = true;
      const timer = setTimeout(
        () => close({ ok: false, code: 'LEASE_EXPIRED' }),
        Math.max(0, expiresAt - this.#clock()),
      );
      timer.unref?.();
      const onAbort = () => {
        if (!open) return;
        open = false;
        clearTimeout(timer);
        reject(signal.reason ?? coded('ABORTED'));
      };
      const close = (result: { ok: true; actualCost?: number } | { ok: false; code: string }) => {
        if (!open) return;
        open = false;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (result.ok)
          resolve(result.actualCost === undefined ? { value: null } : { value: null, actualCost: result.actualCost });
        else reject(coded(result.code));
      };
      const lease: Lease = {
        actionId: start.actionId,
        taskId: start.taskId,
        tool: start.tool,
        maxCost: start.maxCost,
        expiresAt,
        settle: close,
      };
      this.#leases.set(start.actionId, lease);
      signal.addEventListener('abort', onAbort, { once: true });
      start.onStart(lease);
    });
  }
}
