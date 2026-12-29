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
