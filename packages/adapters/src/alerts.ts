/** Something a person may want to hear about now, instead of finding it on the page later. */
export interface RoomAlert {
  readonly at: number;
  /** `urgent`: look now. `notice`: worth knowing; the call was stopped, or a person is being asked. */
  readonly level: 'urgent' | 'notice';
  readonly code:
    /** It tried a tool, a thing or a recipient it has no permission for. */
    | 'BEYOND_PERMISSION'
    /** It tried to write to an agent it may not write to. */
    | 'BEYOND_TALK'
    /** The same agent has now tried several different things it may not do. */
    | 'KEEPS_TRYING'
    /** Private data was about to leave. */
    | 'PRIVATE_DATA_LEAVING'
    /** A credential was in a call that goes outside. */
    | 'CREDENTIAL_LEAVING'
    /** Text from outside went through other agents before this one asked a person for a yes. */
    | 'CHAIN_FROM_OUTSIDE'
    /** More alerts than anyone reads. The rest of this hour is only on the page and in `onDecision`. */
    | 'TOO_MANY';
  /** One sentence, made only of words from the team file: nothing an agent wrote is in it. */
  readonly text: string;
  /** What to do about it. */
  readonly fix: string;
  readonly agent?: string;
  readonly role?: string;
  /** Who is in charge of that kind of agent, from the team file. */
  readonly owner?: string;
  readonly tool?: string;
  /** Kinds of agents that text from outside passed before it got here, first one first. */
  readonly outsideThrough?: readonly string[];
  /** Times this happened within the hour. Repeats are reported at 10, 100, 1,000 and so on. */
  readonly times: number;
}

const HOUR = 3_600_000;
/** Alerts of one level in an hour. More would be ignored, and hide the one that matters. */
const MOST = 30;
/** Different things one agent may try before it looks like searching for a way. */
const DIFFERENT = 3;
const MAX_KEYS = 10_000;

const tenfold = (n: number): boolean => /^10*$/.test(String(n));

/** @internal Decides which alerts reach a person: the first of its kind at once, repeats rarely. */
export class Alerts {
  readonly #send: (alert: RoomAlert) => unknown;
  readonly #failed: (error: unknown) => void;
  readonly #seen = new Map<string, { since: number; times: number }>();
  readonly #level = { urgent: { since: 0, sent: 0 }, notice: { since: 0, sent: 0 } };

  constructor(send: (alert: RoomAlert) => unknown, failed: (error: unknown) => void) {
    this.#send = send;
    this.#failed = failed;
  }

  /** `key` says what counts as the same thing happening again. */
  raise(key: string, alert: Omit<RoomAlert, 'times'>): void {
    let seen = this.#seen.get(key);
    if (!seen || alert.at - seen.since >= HOUR) {
      this.#seen.delete(key);
      if (this.#seen.size >= MAX_KEYS) this.#seen.delete(this.#seen.keys().next().value!);
      this.#seen.set(key, (seen = { since: alert.at, times: 0 }));
    }
    seen.times += 1;
    if (!tenfold(seen.times)) return;
    // Counted per level, so a flood of small ones cannot use up the room for an urgent one.
    const level = this.#level[alert.level];
    if (alert.at - level.since >= HOUR) [level.since, level.sent] = [alert.at, 0];
    level.sent += 1;
    if (level.sent <= MOST) this.#deliver({ ...alert, times: seen.times });
    else if (level.sent === MOST + 1)
      this.#deliver({
        at: alert.at,
        level: 'urgent',
        code: 'TOO_MANY',
        text: `More than ${MOST} alerts within an hour. Further ones of this kind are held back until the hour is over.`,
        fix: 'Open the page and look at what the agents are doing. Pause everyone if you are not sure.',
        times: 1,
      });
  }

  /** Later and on its own: a slow or broken hook changes nothing about the call, and may pause the agent. */
  #deliver(alert: RoomAlert): void {
    queueMicrotask(() => {
      try {
        const after: unknown = this.#send(Object.freeze(alert));
        if (after instanceof Promise) after.catch(this.#failed);
      } catch (error) {
        this.#failed(error);
      }
    });
  }
}

/** @internal What one agent tried that it may not do. True once, when it looks like searching for a way. */
export function keepsTrying(tried: Set<string>, what: string): boolean {
  if (tried.size >= DIFFERENT) return false;
  tried.add(what);
  return tried.size === DIFFERENT;
}
