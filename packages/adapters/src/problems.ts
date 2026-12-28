import type { GuardDescription } from '@shieldaai/agent-guard';
import type { PermissionView, RoomSnapshot } from './control.js';

/** Something on the page a person should look at, in plain words. */
export interface Problem {
  /** `now`: act on it. `look`: decide whether it is meant to be so. `tidy`: when there is time. */
  readonly level: 'now' | 'look' | 'tidy';
  readonly code:
    | 'OUTSIDE_TEXT_AND_FREE_HAND'
    | 'EVERYTHING'
    | 'NO_ONE_ASKED'
    | 'WORDS_DO_NOT_MATCH'
    | 'WANTED_MORE'
    | 'WAITING_LONG'
    | 'TOO_MANY_QUESTIONS'
    | 'QUESTIONS_LOST'
    | 'SAME_YES_AGAIN'
    | 'NEAR_LIMIT'
    | 'CALLS_FAILED'
    | 'NEVER_USED';
  /** The kind of agent it is about, when it is about one. */
  readonly role?: string;
  readonly tool?: string;
  readonly text: string;
  /** What to do about it. */
  readonly fix: string;
  /** Where in the team file, for the person who changes it. */
  readonly change?: string;
}

const RANK = { now: 0, look: 1, tidy: 2 } as const;
const title = (name: string): string => {
  const plain = name.replace(/[-_]+/g, ' ');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
const times = (n: number): string => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n.toLocaleString('en-US')} times`);
const list = (items: readonly string[]): string =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/**
 * @internal Finds what looks wrong in a snapshot. Fixed rules on the team file and on what
 * happened: no model, no score. An empty list means none of these rules matched, not that
 * everything is safe.
 */
export function findProblems(room: Omit<RoomSnapshot, 'problems'>, guard: GuardDescription): readonly Problem[] {
  const found: Problem[] = [];
  const declared = new Map(guard.tools.map(tool => [tool.name, tool]));
  /** Runs without a person for at least one resource, unless the tool itself always asks. */
  const free = (item: PermissionView): boolean => item.ask !== 'always' && !declared.get(item.tool)?.requiresApproval;
  const leaves = (item: PermissionView): boolean =>
    item.effect === 'send' || item.effect === 'pay' || declared.get(item.tool)?.sendsExternal === true;

  for (const tool of room.tools) {
    const real = declared.get(tool.tool);
    if (real?.sendsExternal === true && tool.effect !== 'send' && tool.effect !== 'pay')
      found.push({
        level: 'now',
        code: 'WORDS_DO_NOT_MATCH',
        tool: tool.tool,
        text: `The team file calls "${tool.does}" a ${tool.effect} tool, but the tool itself sends data out.`,
        fix: `Set effect: 'send' for ${tool.tool} in the team file.`,
      });
  }
  for (const role of room.roles) {
    const who = title(role.role);
    const about = { role: role.role };
    const outside = role.can.filter(item => declared.get(item.tool)?.readsUntrusted === true);
    const risky = role.can.filter(item => free(item) && item.because === undefined && item.effect !== 'read');
    const exposed = risky.filter(item => leaves(item) && declared.get(item.tool)?.untrustedContext == null);
    if (outside.length > 0 && exposed.length > 0 && guard.untrustedContextDefault === 'allow')
      found.push({
        level: 'now',
        code: 'OUTSIDE_TEXT_AND_FREE_HAND',
        ...about,
        text: `${who} reads text written by people outside (${list(outside.map(item => item.does))}) and can ${list(exposed.map(item => item.does))} without asking anyone. A message could trick it into doing that.`,
        fix: `Make it ask first: ask: true on ${list(exposed.map(item => item.tool))}.`,
      });
    for (const item of role.can) {
      if (item.because !== undefined) continue;
      if (item.on.some(place => place.id === '*') && item.effect !== 'read' && item.ask !== 'always')
        found.push({
          level: 'look',
          code: 'EVERYTHING',
          ...about,
          tool: item.tool,
          text: `${who} can ${item.does} anywhere, with no list of what it may touch.`,
          fix: `List the exact things it needs under ${item.tool}.`,
        });
      else if (free(item) && leaves(item) && !(outside.length > 0 && exposed.includes(item)))
        found.push({
          level: 'look',
          code: 'NO_ONE_ASKED',
          ...about,
          tool: item.tool,
          text: `${who} can ${item.does} without asking anyone, and that cannot be taken back.`,
          fix: `Add ask: true, or say why it is fine with because: '…'. askAfter: 2 lets it do the first two alone.`,
        });
    }
    if (role.tried.length > 0) {
      const most = [...role.tried].sort((a, b) => b.times - a.times);
      const rest = most.length - 3;
      const named = most.slice(0, rest === 1 ? 4 : 3).map(item => `${item.does} (${times(item.times)})`);
      found.push({
        level: 'look',
        code: 'WANTED_MORE',
        ...about,
        tool: most[0]!.tool,
        text: `${who} tried to ${list(rest > 1 ? [...named, `do ${rest} other things`] : named)} and was stopped. That is not one of its jobs.`,
        fix: 'It was stopped, so you need do nothing. If its job really needs this, whoever set up the agents can allow it.',
        change: `${role.role}: ${list(most.slice(0, 3).map(item => item.tool))}`,
      });
    }
    for (const item of role.can)
      if (item.refused > 0 && !item.off && !role.paused)
        found.push({
          level: 'look',
          code: 'WANTED_MORE',
          ...about,
          tool: item.tool,
          text: `${who} may ${item.does}, but ${item.refused === 1 ? 'one of its tries was' : `${item.refused.toLocaleString('en-US')} of its tries were`} stopped.`,
          fix: `See the history for what it asked for, and add that to ${item.tool} only if it needs it.`,
        });
    if (role.mostCalls >= role.maxCalls * 0.8)
      found.push({
        level: 'look',
        code: 'NEAR_LIMIT',
        ...about,
        text: `${who} has used ${role.mostCalls.toLocaleString('en-US')} of its ${role.maxCalls.toLocaleString('en-US')} calls. At the limit it stops.`,
        fix: 'Check that it is not going in circles. Raise maxCalls if the work needs it.',
      });
    if (role.counts.failed > 0)
      found.push({
        level: 'look',
        code: 'CALLS_FAILED',
        ...about,
        text: `${role.counts.failed === 1 ? 'A call' : `${role.counts.failed.toLocaleString('en-US')} calls`} by ${who} started and did not finish. It may have done part of the work.`,
        fix: 'Look at the system it was working on before letting it try again.',
      });
    // Only once there is enough history for "never" to mean something.
    if (role.counts.ran >= 50)
      for (const item of role.can)
        if (item.ran + item.asked + item.refused === 0)
          found.push({
            level: 'tidy',
            code: 'NEVER_USED',
            ...about,
            tool: item.tool,
            text: `${who} has never used its permission to ${item.does}.`,
            fix: `Remove ${item.tool} from ${role.role} if it does not need it.`,
          });
  }
  const old = room.waitingLong;
  if (old > 0)
    found.push({
      level: 'now',
      code: 'WAITING_LONG',
      text: `${old === 1 ? 'One thing has' : `${old} things have`} been waiting for an answer for over an hour.`,
      fix: 'Answer them, or say no: the agent cannot go on without you.',
    });
  if (room.turnedAway > 0)
    found.push({
      level: 'now',
      code: 'QUESTIONS_LOST',
      text: `${room.turnedAway === 1 ? 'One question was' : `${room.turnedAway.toLocaleString('en-US')} questions were`} stopped before anyone saw ${room.turnedAway === 1 ? 'it' : 'them'}, because too many were already waiting.`,
      fix: 'Answer what is waiting. If this keeps happening, the agents ask about too much: give the harmless things a narrow permission of their own.',
    });
  if (room.waitingTotal >= 20)
    found.push({
      level: 'now',
      code: 'TOO_MANY_QUESTIONS',
      text: `${room.waitingTotal.toLocaleString('en-US')} things are waiting. Nobody reads that many carefully.`,
      fix: 'Let the harmless ones run on their own under a narrow permission, and keep the questions for what cannot be undone.',
    });
  const repeated = room.waiting.find(item => item.before >= 3 && item.canRepeat);
  if (repeated)
    found.push({
      level: 'tidy',
      code: 'SAME_YES_AGAIN',
      role: repeated.role,
      tool: repeated.tool,
      text: `People said yes to ${title(repeated.role)} for the same thing ${times(repeated.before)}: ${repeated.does}, ${repeated.on}.`,
      fix: 'Use "Yes, and 5 more like it" for a while, or give it that one permission in the team file.',
    });
  return Object.freeze(found.sort((a, b) => RANK[a.level] - RANK[b.level]).map(item => Object.freeze(item)));
}
