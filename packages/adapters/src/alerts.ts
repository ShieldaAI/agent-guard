/** A question that has just started to wait for a person. */
export interface RoomQuestion {
  readonly at: number;
  /** One sentence, made only of words from the team file: nothing an agent wrote is in it. */
  readonly text: string;
  readonly agent: string;
  readonly role: string;
  /** Who is in charge of that kind of agent, from the team file. */
  readonly owner?: string;
  readonly tool: string;
  /** How many wait now, this one included. */
  readonly waiting: number;
}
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
    /** More alerts than anyone reads, about one kind of agent (`role`) or in all (no `role`). The rest waits. */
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
/** Of those, about one kind of agent: a flood from one must not hide what another does. */
const MOST_OF_ONE = 10;
/** @internal Different things one agent may try before it looks like searching for a way. */
export const DIFFERENT = 3;
const MAX_KEYS = 10_000;

const tenfold = (n: number): boolean => /^10*$/.test(String(n));

/** @internal Decides which alerts reach a person: the first of its kind at once, repeats rarely. */
export class Alerts {
  readonly #send: (alert: RoomAlert) => unknown;
  readonly #failed: (error: unknown) => void;
  readonly #seen = new Map<string, { since: number; times: number; owed: boolean }>();
  /** Sent within the hour, by level and by level and kind of agent. */
  readonly #sent = new Map<string, { since: number; sent: number; told: boolean }>();

  constructor(send: (alert: RoomAlert) => unknown, failed: (error: unknown) => void) {
    this.#send = send;
    this.#failed = failed;
  }

  /** `key` says what counts as the same thing happening again. False when it was held back. */
  raise(key: string, alert: Omit<RoomAlert, 'times'>): boolean {
    let seen = this.#seen.get(key);
    if (!seen || alert.at - seen.since >= HOUR) {
      this.#seen.delete(key);
      if (this.#seen.size >= MAX_KEYS) this.#seen.delete(this.#seen.keys().next().value!);
      this.#seen.set(key, (seen = { since: alert.at, times: 0, owed: false }));
    }
    seen.times += 1;
    if (!seen.owed && !tenfold(seen.times)) return true;
    // Counted per level, so a flood of small ones cannot use up the room for an urgent one.
    const ofOne = this.#count(`${alert.level}|${alert.role ?? ''}`, alert.at);
    const inAll = this.#count(alert.level, alert.at);
    // Held back is not told: it goes out with the next try once there is room again.
    seen.owed = ofOne.sent >= MOST_OF_ONE || inAll.sent >= MOST;
    if (!seen.owed) {
      ofOne.sent += 1;
      inAll.sent += 1;
      this.#deliver({ ...alert, times: seen.times });
      return true;
    }
    const full = ofOne.sent >= MOST_OF_ONE ? ofOne : inAll;
    if (full.told) return false;
    full.told = true;
    const about = full === ofOne && alert.role !== undefined ? alert.role : undefined;
    this.#deliver({
      at: alert.at,
      level: 'urgent',
      code: 'TOO_MANY',
      ...(about === undefined ? {} : { role: about, ...(alert.owner === undefined ? {} : { owner: alert.owner }) }),
      text:
        about === undefined
          ? `More than ${MOST} alerts within an hour. Further ones of this level are held back until the hour is over.`
          : `More than ${MOST_OF_ONE} alerts about ${about} within an hour. Further ones of this level about it are held back until the hour is over.`,
      fix: 'Open the page and look at what the agents are doing. Pause them if you are not sure.',
      times: 1,
    });
    return false;
  }
  #count(key: string, at: number): { since: number; sent: number; told: boolean } {
    let count = this.#sent.get(key);
    if (!count || at - count.since >= HOUR) this.#sent.set(key, (count = { since: at, sent: 0, told: false }));
    return count;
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
