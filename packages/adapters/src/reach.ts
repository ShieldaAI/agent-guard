import type { RoleView } from './control.js';
import { READ_MESSAGES, type ToolEffect } from './team.js';

/** What one kind of agent could get done if it were taken over, by itself or through another one. */
export interface ReachView {
  /** Whose permission it is. The agent itself when `via` is empty. */
  readonly role: string;
  /** The agents a request would pass, first to last, ending with `role`. Empty for its own permissions. */
  readonly via: readonly string[];
  /** A person reads at least one message on the way. */
  readonly personOnTheWay: boolean;
  readonly can: readonly {
    readonly tool: string;
    readonly does: string;
    readonly effect: ToolEffect;
    /** What it may do this to, and whether a person has to say yes for that one. */
    readonly on: readonly { readonly name: string; readonly ask: boolean }[];
    readonly uses: readonly string[];
  }[];
}

/** A kind of agent that has no tool for a credential, but could get one used through others. */
export interface KeyWay {
  readonly role: string;
  /** Who the request would pass, ending with the agent that has the tool. */
  readonly via: readonly string[];
  /** A person is always asked before the credential is used, or reads a message on the way. */
  readonly person: boolean;
}

type Kind = Omit<RoleView, 'reach'>;

/**
 * @internal Everything `start` could cause. Follows the allowed conversations, first those nobody
 * reads, then the ones a person does, so a shorter supervised way never hides an open one.
 * `outside`: the start reads text from outside, so the mark is on everything it writes, and
 * `asksAfter` holds all the way. For any other start only the permissions themselves count.
 */
export function reachOf(
  start: Kind,
  roles: ReadonlyMap<string, Kind>,
  asksAfter: ReadonlySet<ToolEffect>,
  outside: boolean,
): readonly ReachView[] {
  const paths = new Map<string, { via: readonly string[]; person: boolean }>([
    [start.role, { via: [], person: false }],
  ]);
  for (const supervised of [false, true]) {
    for (const [name, path] of paths)
      for (const talk of roles.get(name)?.talksTo ?? [])
        if (!paths.has(talk.role) && (supervised || !talk.ask))
          paths.set(talk.role, { via: [...path.via, talk.role], person: path.person || talk.ask });
  }
  return [...paths].map(([name, { via, person }]) =>
    Object.freeze({
      role: name,
      via: Object.freeze([...via]),
      personOnTheWay: person,
      can: (roles.get(name)?.can ?? [])
        .filter(item => item.effect !== 'talk' && item.tool !== READ_MESSAGES && !item.off)
        .map(item => ({
          tool: item.tool,
          does: item.does,
          effect: item.effect,
          on: item.on.map(({ name, ask }) => ({ name, ask: ask || (outside && asksAfter.has(item.effect)) })),
          uses: item.uses,
        })),
    }),
  );
}

/** @internal Who could get a credential used without having a tool for it. The open ways win over the ones a person sees. */
export function keyWays(credential: string, roles: readonly RoleView[]): readonly KeyWay[] {
  const found: KeyWay[] = [];
  for (const role of roles) {
    let best: KeyWay | undefined;
    let holds = false;
    for (const way of role.reach)
      for (const item of way.can) {
        if (!item.uses.includes(credential)) continue;
        if (way.via.length === 0) holds = true;
        const person = way.personOnTheWay || item.on.every(place => place.ask);
        if (!best || (best.person && !person) || (best.person === person && way.via.length < best.via.length))
          best = { role: role.role, via: way.via, person };
      }
    if (best && !holds) found.push(Object.freeze(best));
  }
  return Object.freeze(found);
}

/**
 * @internal The one conversation that, with a person reading it, closes every open way from
 * `starts` to `end`. One between two groups comes first: fewest messages of the daily work pass there.
 */
export function gate(
  starts: readonly string[],
  end: string,
  roles: readonly RoleView[],
): { from: string; to: string } | undefined {
  const by = new Map(roles.map(role => [role.role, role]));
  const open = (from: string, to: string): boolean => {
    const seen = new Set(starts);
    for (const name of seen)
      for (const talk of by.get(name)?.talksTo ?? [])
        if (!talk.ask && !(name === from && talk.role === to)) seen.add(talk.role);
    return seen.has(end);
  };
  const all = roles.flatMap(role =>
    role.talksTo.filter(talk => !talk.ask).map(talk => ({ from: role.role, to: talk.role })),
  );
  const closing = all.filter(way => !open(way.from, way.to));
  return closing.find(way => by.get(way.from)?.group !== by.get(way.to)?.group) ?? closing.at(-1);
}
