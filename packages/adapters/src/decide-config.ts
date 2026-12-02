import { AgentGuard, type Json, type Policy, type ResolvedAction, type TaskIdentity } from '@shieldaai/agent-guard';
import { jsonSchemaParser } from './json-schema.js';
import {
  combinePolicies,
  denyTools,
  requireApprovalAfterUntrusted,
  requireApprovalForExternal,
  requireApprovalForTools,
  withinHours,
} from './policies.js';
import { RateLimiter, type RateLimitRule } from './rate-limit.js';
import { registerApprovedTools } from './tools.js';
import { DecisionError, DecisionService, type DecisionServiceOptions, type DecisionToolDefinition } from './decide.js';

/**
 * A decision service described in JSON, for hosts that are not written in JavaScript. Tools
 * are declared rather than coded: the resource a call touches is built from its arguments
 * with a template such as `ticket:{id}`. The schema is
 * `schemas/agent-guard-decide-config-v1.schema.json`.
 */
export interface DecisionConfig {
  version: 1;
  tools: readonly DecisionToolConfig[];
  policies?: DecisionPolicyConfig;
  /** untrustedContext for tools that do not set it. Default `allow`. */
  untrustedContextDefault?: 'allow' | 'require_approval' | 'deny';
  /** Names of environment variables whose values must never leave in an external call's arguments. */
  secretEnv?: readonly string[];
  /** Expected tool fingerprints by name. A tool that differs, or has no pin when pins are given, stops the start. */
  pinned?: Readonly<Record<string, string>>;
  /** Limits of the HTTP server `agent-guard-decide` runs (see `DecisionServerOptions`). */
  server?: {
    maxActiveRequests?: number;
    maxActiveRequestsPerCredential?: number;
    requestsPerMinutePerCredential?: number;
    maxRequestBytes?: number;
    requestTimeoutMs?: number;
  };
  service?: Omit<DecisionServiceOptions, 'guard' | 'clock'> & {
    /** Largest arguments of one call, in bytes of compact JSON. Integer 65,536-16,777,216, default 65,536. */
    maxArgumentBytes?: number;
  };
}
/** One declared tool. */
export interface DecisionToolConfig {
  name: string;
  description: string;
  /** A JSON Schema object; arguments are checked against it before anything else. */
  inputSchema: { readonly [key: string]: Json };
  /**
   * The resource the call touches, checked against the task's grants. `{field}` or
   * `{field.sub}` inserts a string or integer argument; the top-level field must be required
   * by the schema. Without placeholders the resource is fixed.
   */
  resource: string;
  /** The call sends data outside the trust boundary; it then needs `recipient`. Default false. */
  external?: boolean;
  /** Template for where an external call sends data, checked against the task's allowed recipients. */
  recipient?: string;
  /** The call reads sensitive data, which blocks later external calls in the task. Default false. */
  sensitive?: boolean;
  requiresApproval?: boolean;
  maxCost?: number;
  readsUntrusted?: boolean;
  untrustedContext?: 'allow' | 'require_approval' | 'deny';
  sendsExternal?: boolean;
  /** Recorded in the fingerprint, not interpreted. */
  metadata?: Json;
}
/** Built-in policies, combined so that the most restrictive answer wins. */
export interface DecisionPolicyConfig {
  denyTools?: readonly string[];
  requireApprovalForTools?: readonly string[];
  requireApprovalForExternal?: boolean;
  requireApprovalAfterUntrusted?: boolean | { except?: readonly string[] };
  withinHours?: readonly {
    timeZone: string;
    days?: readonly number[];
    from: number;
    to: number;
    outside?: 'deny' | 'require_approval';
    tools?: readonly string[];
  }[];
  rateLimits?: readonly RateLimitRule[];
}

/** What `loadDecisionConfig()` builds. */
export interface LoadedDecisionConfig {
  readonly guard: AgentGuard;
  readonly service: DecisionService;
  /** Fingerprint of each registered tool, by name. */
  readonly fingerprints: Readonly<Record<string, string>>;
  /** The `server` section, for `startDecisionServer()`; checked there. */
  readonly server: Readonly<Record<string, number>>;
}

const TOP_KEYS = new Set([
  '$schema',
  'version',
  'tools',
  'policies',
  'untrustedContextDefault',
  'secretEnv',
  'pinned',
  'service',
  'server',
]);
const TOOL_KEYS = new Set([
  'name',
  'description',
  'inputSchema',
  'resource',
  'external',
  'recipient',
  'sensitive',
  'requiresApproval',
  'maxCost',
  'readsUntrusted',
  'untrustedContext',
  'sendsExternal',
  'metadata',
]);
const POLICY_KEYS = new Set([
  'denyTools',
  'requireApprovalForTools',
  'requireApprovalForExternal',
  'requireApprovalAfterUntrusted',
  'withinHours',
  'rateLimits',
]);
const SERVICE_KEYS = new Set([
  'maxArgumentBytes',
  'leaseMs',
  'maxTaskTtlMs',
  'maxTasks',
  'maxPending',
  'maxPendingPerTask',
  'maxWaitMs',
  'approvalTtlMs',
]);
// The ranges startDecisionServer() accepts, so --check refuses what serving would.
const SERVER_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  maxActiveRequests: [2, 4_096],
  maxActiveRequestsPerCredential: [1, 4_096],
  requestsPerMinutePerCredential: [1, 1_000_000],
  maxRequestBytes: [1_024, 16_777_216],
  requestTimeoutMs: [1_000, 120_000],
};
const SERVER_KEYS = new Set(Object.keys(SERVER_RANGES));
const MODES = new Set(['allow', 'require_approval', 'deny']);
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
const PLACEHOLDER = /\{([^{}]*)\}/g;
const PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,7}$/;
const ENV = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

type Obj = { readonly [key: string]: unknown };
function wrong(pointer: string): never {
  throw new DecisionError('INVALID_OPTIONS', pointer);
}
function object(value: unknown, pointer: string, keys?: ReadonlySet<string>): Obj {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) wrong(pointer);
  if (keys) for (const key of Object.keys(value)) if (!keys.has(key)) wrong(`${pointer}/${escape(key)}`);
  return value as Obj;
}
function escape(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}
function optionalBoolean(value: unknown, pointer: string): boolean | undefined {
  if (value !== undefined && typeof value !== 'boolean') wrong(pointer);
  return value as boolean | undefined;
}
function stringList(value: unknown, pointer: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || item.length === 0)) wrong(pointer);
  return [...(value as string[])];
}

/**
 * The pointer of the first `additionalProperties: true` (or `{}`) in a schema. Such an object
 * takes fields nobody checked, and the caller would run the tool with them.
 */
function openObject(schema: unknown, pointer: string): string | undefined {
  if (Array.isArray(schema)) {
    for (const [index, item] of schema.entries()) {
      const found = openObject(item, `${pointer}/${index}`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (schema === null || typeof schema !== 'object') return undefined;
  for (const [key, value] of Object.entries(schema)) {
    const here = `${pointer}/${escape(key)}`;
    // Under these keywords the keys are field names: only their values are schemas.
    if (
      (key === 'properties' || key === 'patternProperties' || key === '$defs') &&
      value !== null &&
      typeof value === 'object'
    ) {
      for (const [name, field] of Object.entries(value)) {
        // A field must say what it holds: `{}` would carry objects nobody checked.
        if (key !== '$defs' && !constrained(field)) return `${here}/${escape(name)}`;
        const found = openObject(field, `${here}/${escape(name)}`);
        if (found !== undefined) return found;
      }
      continue;
    }
    if (key === 'additionalProperties' && value !== false && !constrained(value)) return here;
    // A list must say what its items are, or it carries objects nobody checked.
    if (key === 'type' && (value === 'array' || (Array.isArray(value) && value.includes('array')))) {
      const items = (schema as { items?: unknown }).items;
      if (!Array.isArray(items) && !constrained(items)) return `${pointer}/items`;
    }
    // `properties` holds field names, not keywords: look inside each field's schema.
    const found = openObject(value, here);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** A schema that says what its values are: a `type`, an `enum` or a `const`. */
function constrained(schema: unknown): boolean {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return false;
  if ('type' in schema || 'enum' in schema || 'const' in schema) return true;
  // An anyOf, oneOf or allOf whose every branch says what it holds, as pydantic writes an optional field.
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    const branches = (schema as Record<string, unknown>)[key];
    if (Array.isArray(branches) && branches.length > 0 && branches.every(constrained)) return true;
  }
  return false;
}

/** The placeholders in a template; throws on a malformed one. */
function placeholders(template: string, pointer: string): string[] {
  if (template.length === 0 || template.length > 1024) wrong(pointer);
  const found: string[] = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    if (!PATH.test(match[1]!)) wrong(pointer);
    found.push(match[1]!);
  }
  // Braces left after removing well-formed placeholders mean a typo such as `{id`.
  if (/[{}]/.test(template.replace(PLACEHOLDER, ''))) wrong(pointer);
  // Between two placeholders there must be a separator (not a letter or digit), which values may
  // not contain: `{a}{b}` or `{a}x{b}` could name one resource from different arguments.
  for (const gap of gaps(template)) if (separators(gap).size === 0) wrong(pointer);
  return found;
}
/** The literal text between consecutive placeholders. */
function gaps(template: string): string[] {
  return template
    .split(PLACEHOLDER)
    .filter((_part, index, parts) => index % 2 === 0 && index > 0 && index < parts.length - 1);
}
function separators(text: string): Set<string> {
  return new Set([...text].filter(char => !/[\p{L}\p{N}]/u.test(char)));
}

/**
 * Builds the value of a template from parsed arguments. A missing or non-scalar value fails the
 * call, and so does a value holding a separator from between two placeholders: with `{a}-{b}`,
 * `a: "x-y", b: "z"` and `a: "x", b: "y-z"` would otherwise name the same resource. `*` is
 * refused in every value.
 */
function fill(template: string, args: Json): string {
  const forbidden = new Set(['*', ...gaps(template).flatMap(gap => [...separators(gap)])]);
  return template.replace(PLACEHOLDER, (_whole, path: string) => {
    let value: unknown = args;
    for (const key of path.split('.')) {
      if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, key))
        throw Object.assign(new Error('Template value missing'), { code: 'TEMPLATE_VALUE_MISSING' });
      value = (value as Obj)[key];
    }
    const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
    if (typeof text === 'string' && text.length > 0 && text.length <= 512 && ![...text].some(c => forbidden.has(c)))
      return text;
    throw Object.assign(new Error('Template value invalid'), { code: 'TEMPLATE_VALUE_INVALID' });
  });
}

function toolDefinition(value: unknown, index: number): DecisionToolDefinition {
  const pointer = `/tools/${index}`;
  const tool = object(value, pointer, TOOL_KEYS);
  if (typeof tool.name !== 'string' || !NAME.test(tool.name)) wrong(`${pointer}/name`);
  if (typeof tool.description !== 'string' || tool.description.trim() === '') wrong(`${pointer}/description`);
  const schema = object(tool.inputSchema, `${pointer}/inputSchema`);
  if (schema.type !== 'object') wrong(`${pointer}/inputSchema/type`);
  // The arguments themselves take no extra fields at all; deeper down, a map must say what its
  // values are.
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false)
    wrong(`${pointer}/inputSchema/additionalProperties`);
  const open = openObject(schema, `${pointer}/inputSchema`);
  if (open !== undefined) wrong(open);
  let parse: (input: Json) => Json;
  try {
    // Fields the schema does not list are refused: the caller runs the tool with these arguments,
    // so one the checks never saw (a `bcc` next to a checked `to`) must not get through.
    parse = jsonSchemaParser(schema, { additionalProperties: 'reject' });
  } catch {
    wrong(`${pointer}/inputSchema`);
  }
  const required = new Set(Array.isArray(schema.required) ? (schema.required as unknown[]) : []);
  if (typeof tool.resource !== 'string') wrong(`${pointer}/resource`);
  const resource = tool.resource;
  const external = optionalBoolean(tool.external, `${pointer}/external`) ?? false;
  const recipient = tool.recipient;
  if (recipient !== undefined && typeof recipient !== 'string') wrong(`${pointer}/recipient`);
  if (external !== (recipient !== undefined)) wrong(`${pointer}/${external ? 'recipient' : 'external'}`);
  for (const [field, template] of [
    ['resource', resource],
    ['recipient', recipient],
  ] as const) {
    if (template === undefined) continue;
    for (const path of placeholders(template, `${pointer}/${field}`))
      if (!required.has(path.split('.')[0])) wrong(`${pointer}/${field}`);
  }
  const sensitive = optionalBoolean(tool.sensitive, `${pointer}/sensitive`) ?? false;
  const sendsExternal = optionalBoolean(tool.sendsExternal, `${pointer}/sendsExternal`);
  if (sendsExternal === false && external) wrong(`${pointer}/sendsExternal`);
  const requiresApproval = optionalBoolean(tool.requiresApproval, `${pointer}/requiresApproval`);
  const readsUntrusted = optionalBoolean(tool.readsUntrusted, `${pointer}/readsUntrusted`);
  if (tool.maxCost !== undefined && (!Number.isSafeInteger(tool.maxCost) || (tool.maxCost as number) < 0))
    wrong(`${pointer}/maxCost`);
  if (tool.untrustedContext !== undefined && !MODES.has(tool.untrustedContext as string))
    wrong(`${pointer}/untrustedContext`);
  const resolve = (args: Json, task: Readonly<TaskIdentity>): ResolvedAction => ({
    resourceId: fill(resource, args),
    // A template cannot look up who owns a resource: the task's own tenant is the only answer.
    tenantId: task.tenantId,
    ...(external ? { external: true, recipient: fill(recipient as string, args) } : {}),
    ...(sensitive ? { sensitive: true } : {}),
  });
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: schema as Json,
    // The fingerprint covers the templates and flags, so changing how a resource is named
    // needs a new approval, as changing the schema does.
    metadata: {
      decide: {
        resource,
        ...(recipient === undefined ? {} : { recipient }),
        external,
        sensitive,
      },
      ...(tool.metadata === undefined ? {} : { tool: tool.metadata as Json }),
    },
    ...(requiresApproval === undefined ? {} : { requiresApproval }),
    ...(tool.maxCost === undefined ? {} : { maxCost: tool.maxCost as number }),
    ...(readsUntrusted === undefined ? {} : { readsUntrusted }),
    ...(tool.untrustedContext === undefined
      ? {}
      : { untrustedContext: tool.untrustedContext as 'allow' | 'require_approval' | 'deny' }),
    ...(sendsExternal === undefined ? {} : { sendsExternal }),
    parse: parse!,
    resolve,
  };
}

function policyFrom(value: unknown, names: ReadonlySet<string>, clock: () => number) {
  const policies: Policy[] = [];
  let limiter: RateLimiter | undefined;
  if (value === undefined) return { policies, limiter };
  const config = object(value, '/policies', POLICY_KEYS);
  const known = (list: string[], pointer: string) => {
    list.forEach((name, index) => {
      if (!names.has(name)) wrong(`${pointer}/${index}`);
    });
    return list;
  };
  if (config.denyTools !== undefined)
    policies.push(denyTools(known(stringList(config.denyTools, '/policies/denyTools'), '/policies/denyTools')));
  if (config.requireApprovalForTools !== undefined)
    policies.push(
      requireApprovalForTools(
        known(
          stringList(config.requireApprovalForTools, '/policies/requireApprovalForTools'),
          '/policies/requireApprovalForTools',
        ),
      ),
    );
  if (optionalBoolean(config.requireApprovalForExternal, '/policies/requireApprovalForExternal'))
    policies.push(requireApprovalForExternal());
  const afterUntrusted = config.requireApprovalAfterUntrusted;
  if (afterUntrusted === true) policies.push(requireApprovalAfterUntrusted());
  else if (afterUntrusted !== undefined && afterUntrusted !== false) {
    const options = object(afterUntrusted, '/policies/requireApprovalAfterUntrusted', new Set(['except']));
    const except =
      options.except === undefined
        ? []
        : known(
            stringList(options.except, '/policies/requireApprovalAfterUntrusted/except'),
            '/policies/requireApprovalAfterUntrusted/except',
          );
    policies.push(requireApprovalAfterUntrusted({ except }));
  }
  if (config.withinHours !== undefined) {
    if (!Array.isArray(config.withinHours)) wrong('/policies/withinHours');
    config.withinHours.forEach((rule, index) => {
      const pointer = `/policies/withinHours/${index}`;
      const options = object(rule, pointer, new Set(['timeZone', 'days', 'from', 'to', 'outside', 'tools']));
      if (options.tools !== undefined) known(stringList(options.tools, `${pointer}/tools`), `${pointer}/tools`);
      try {
        policies.push(withinHours({ ...(options as Parameters<typeof withinHours>[0]), clock }));
      } catch {
        wrong(pointer);
      }
    });
  }
  if (config.rateLimits !== undefined) {
    if (!Array.isArray(config.rateLimits) || config.rateLimits.length === 0) wrong('/policies/rateLimits');
    config.rateLimits.forEach((rule, index) => {
      const pointer = `/policies/rateLimits/${index}`;
      const options = object(rule, pointer, new Set(['tools', 'max', 'windowMs', 'per', 'over']));
      if (options.tools !== undefined) known(stringList(options.tools, `${pointer}/tools`), `${pointer}/tools`);
      try {
        new RateLimiter([options as unknown as RateLimitRule]);
      } catch {
        wrong(pointer);
      }
    });
    limiter = new RateLimiter(config.rateLimits as RateLimitRule[], { clock });
    policies.push(limiter.policy);
  }
  return { policies, limiter };
}

/**
 * Validates a parsed JSON configuration and builds the guard and decision service it
 * describes, with every tool registered and approved. Throws INVALID_OPTIONS with a JSON
 * Pointer to the first wrong value. `env` supplies the values named in `secretEnv`.
 */
export function loadDecisionConfig(
  value: unknown,
  options: { env?: Readonly<Record<string, string | undefined>>; clock?: () => number } = {},
): LoadedDecisionConfig {
  const config = object(value, '', TOP_KEYS);
  if (config.version !== 1) wrong('/version');
  if (!Array.isArray(config.tools) || config.tools.length === 0 || config.tools.length > 1_000) wrong('/tools');
  const clock = options.clock ?? Date.now;
  const definitions = config.tools.map((tool, index) => toolDefinition(tool, index));
  const names = new Set<string>();
  definitions.forEach((definition, index) => {
    if (names.has(definition.name)) wrong(`/tools/${index}/name`);
    names.add(definition.name);
  });
  if (config.untrustedContextDefault !== undefined && !MODES.has(config.untrustedContextDefault as string))
    wrong('/untrustedContextDefault');
  const secretValues: string[] = [];
  if (config.secretEnv !== undefined) {
    const env = options.env ?? {};
    stringList(config.secretEnv, '/secretEnv').forEach((name, index) => {
      const secret = ENV.test(name) ? env[name] : undefined;
      if (typeof secret !== 'string' || secret.length < 8) wrong(`/secretEnv/${index}`);
      secretValues.push(secret);
    });
  }
  let pinned: Record<string, string> | undefined;
  if (config.pinned !== undefined) {
    const pins = object(config.pinned, '/pinned');
    for (const [name, pin] of Object.entries(pins))
      if (typeof pin !== 'string' || !names.has(name)) wrong(`/pinned/${escape(name)}`);
    pinned = pins as Record<string, string>;
  }
  const { maxArgumentBytes, ...serviceOptions } =
    config.service === undefined ? ({} as Obj) : object(config.service, '/service', SERVICE_KEYS);
  // Arguments are kept while a call waits for a person: a small bound keeps that memory small.
  if (
    maxArgumentBytes !== undefined &&
    (!Number.isSafeInteger(maxArgumentBytes) ||
      (maxArgumentBytes as number) < 65_536 ||
      (maxArgumentBytes as number) > 16_777_216)
  )
    wrong('/service/maxArgumentBytes');
  const { policies, limiter } = policyFrom(config.policies, names, clock);
  const guard = new AgentGuard({
    clock,
    limits: { maxJsonBytes: (maxArgumentBytes as number | undefined) ?? 65_536 },
    ...(policies.length === 0 ? {} : { policy: policies.length === 1 ? policies[0]! : combinePolicies(...policies) }),
    ...(limiter === undefined ? {} : { onDecision: limiter.hook }),
    ...(secretValues.length === 0 ? {} : { secretValues }),
    ...(config.untrustedContextDefault === undefined
      ? {}
      : { untrustedContextDefault: config.untrustedContextDefault as 'allow' | 'require_approval' | 'deny' }),
  });
  let service: DecisionService;
  try {
    service = new DecisionService({ guard, clock, ...(serviceOptions as Omit<DecisionServiceOptions, 'guard'>) });
  } catch (error) {
    if (error instanceof DecisionError && error.detail !== undefined) wrong(`/service/${error.detail}`);
    throw error;
  }
  let fingerprints: Readonly<Record<string, string>>;
  try {
    fingerprints = registerApprovedTools(
      guard,
      definitions.map(definition => service.tool(definition)),
      pinned === undefined ? {} : { pinned },
    );
  } catch (error) {
    if ((error as { code?: unknown }).code === 'TOOL_PIN_MISMATCH')
      throw new DecisionError('INVALID_OPTIONS', `/pinned (${(error as { detail?: string }).detail ?? ''})`);
    // The guard rejected a definition the checks above let through.
    throw new DecisionError('INVALID_OPTIONS', '/tools');
  }
  const server: Record<string, number> = {};
  if (config.server !== undefined)
    for (const [key, value] of Object.entries(object(config.server, '/server', SERVER_KEYS))) {
      const [min, max] = SERVER_RANGES[key]!;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
        wrong(`/server/${key}`);
      server[key] = value;
    }
  return Object.freeze({ guard, service, fingerprints, server: Object.freeze(server) });
}
