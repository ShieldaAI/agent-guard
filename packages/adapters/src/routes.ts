import type { PermissionView, RoleView, RoomSnapshot } from './control.js';
import { MESSAGE_AGENT, READ_MESSAGES } from './team.js';

// The first line of every file, so a check can tell a routes file from any other.
const FIRST = '# What these agents do without a person being asked. Agent Guard, routes 1.';
const HEAD = `${FIRST}
# Written by agent-guard-room --save-routes. Do not edit: change the team file and save again.
`;

/** Characters nobody sees in a review, some of which count as letters. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;
/** Names as they are, unless one could be read as something else: `a > b`, a line break, a hidden character. */
function plain(value: string): string {
  if (/^[\p{L}\p{N}_.:@/*+=~-]+$/u.test(value) && value.search(HIDDEN) < 0) return value;
  // A code point above U+FFFF is two units, each with an escape of its own.
  return JSON.stringify(value).replace(HIDDEN, char =>
    char
      .split('')
      .map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join(''),
  );
}
// Not localeCompare: the order must be the same on every machine.
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const list = (values: readonly string[]): string => values.map(plain).sort(byCode).join(', ');

/** Every kind reached through conversations no person reads, with the shortest way there. */
function openWays(start: string, roles: ReadonlyMap<string, RoleView>): ReadonlyMap<string, readonly string[]> {
  const ways = new Map<string, readonly string[]>([[start, [start]]]);
  for (const [name, way] of ways)
    for (const talk of [...(roles.get(name)?.talksTo ?? [])].sort((a, b) => byCode(a.role, b.role)))
      if (!talk.ask && !ways.has(talk.role)) ways.set(talk.role, [...way, talk.role]);
  return ways;
}

/**
 * Everything the team file lets happen without a person, as sorted text: one line for each
 * permission, conversation and way from outside text to an action. The same team gives the same
 * text, so two versions can be compared line by line. It holds resource IDs and recipients, never
 * the value of a credential.
 *
 * - `route support > billing > payouts: payout_send, key bank`: outside text can get this done.
 *   Every tool that does more than read, and every one that uses a key.
 * - `alone payouts: payout_send on bank:main`: runs without a question.
 * - `outside support: ticket_read`: the agent reads text from outside with this tool.
 * - `talk support > billing`: a message no person reads first.
 * - `sends email: ana@example.com`: a recipient the agent's tools may send to.
 * - `guard payout_send: asks after outside text`: a protection that must not go away unnoticed.
 * - `rule "Nothing on Sundays."`: a rule in your code. It may ask or refuse more than this text shows.
 */
export function roomRoutes(snapshot: Pick<RoomSnapshot, 'roles' | 'rules' | 'askAfterOutsideText'>): string {
  const roles = new Map(snapshot.roles.map(role => [role.role, role]));
  const lines = new Set<string>();
  const asks = snapshot.askAfterOutsideText;
  /** As the room decides: a call that goes outside counts as sending, whatever the team file calls it. */
  const asksAfter = (item: PermissionView): boolean =>
    asks.includes(item.effect) || (item.sendsOutside && asks.includes('send'));
  // With conversations these two names are the room's own tools. Without, they are the team's.
  const talking = snapshot.roles.some(role => role.talksTo.length > 0);
  const own = (item: PermissionView): boolean =>
    talking && (item.tool === MESSAGE_AGENT || item.tool === READ_MESSAGES);

  const said = new Map<string, number>();
  for (const says of snapshot.rules) {
    // Two rules in the same words are two rules.
    const times = (said.get(says) ?? 0) + 1;
    said.set(says, times);
    lines.add(`rule ${plain(says)}${times > 1 ? `, number ${times}` : ''}`);
  }
  for (const role of snapshot.roles) {
    const me = plain(role.role);
    const reader = role.readsOutside.length > 0;
    for (const talk of role.talksTo) if (!talk.ask) lines.add(`talk ${me} > ${plain(talk.role)}`);
    for (const recipient of role.sendsTo) lines.add(`sends ${me}: ${plain(recipient)}`);
    for (const item of role.can) {
      const tool = plain(item.tool);
      if (item.untrustedContext === 'deny') lines.add(`guard ${tool}: refused after outside text`);
      else if (item.untrustedContext === 'require_approval' || asksAfter(item))
        lines.add(`guard ${tool}: asks after outside text`);
      if (own(item)) continue;
      if (item.everyTime) lines.add(`guard ${tool}: one yes covers one call`);
      if (item.readsOutside) lines.add(`outside ${me}: ${tool}`);
      const open = item.on.filter(place => !place.ask).map(place => place.id);
      // An agent that reads outside text is asked from its first call.
      if (open.length === 0 || item.controlPlane || (reader && asksAfter(item))) continue;
      // `*` covers the ones that ask as well, so they have to be named.
      const asking = open.includes('*') ? item.on.filter(place => place.ask).map(place => place.id) : [];
      lines.add(
        `alone ${me}: ${tool} on ${list(open)}` +
          (asking.length > 0 ? `, not ${list(asking)}` : '') +
          (item.askAfter === undefined ? '' : `, asks after ${item.askAfter}`),
      );
    }
    if (!reader) continue;
    // Where the guard stops or holds messages with outside text in them, they get nowhere from here.
    const quiet = role.can.some(item => item.tool === MESSAGE_AGENT && own(item) && item.untrustedContext !== 'allow');
    for (const [end, way] of quiet ? [[role.role, [role.role]] as const] : openWays(role.role, roles))
      for (const item of roles.get(end)?.can ?? []) {
        if (own(item) || item.controlPlane) continue;
        if (item.effect === 'read' && !item.sendsOutside && item.uses.length === 0) continue;
        if (item.untrustedContext !== 'allow' || asksAfter(item) || item.on.every(place => place.ask)) continue;
        lines.add(
          `route ${way.map(plain).join(' > ')}: ${plain(item.tool)}` +
            (item.uses.length > 0 ? `, key ${list(item.uses)}` : ''),
        );
      }
  }
  return `${HEAD}${[...lines]
    .sort(byCode)
    .map(line => `${line}\n`)
    .join('')}`;
}

const NEW: readonly (readonly [string, string])[] = [
  ['route', 'NEW ROUTE: text from outside can get this done, and no person is on the way'],
  ['alone', 'New: runs without a person being asked'],
  ['talk', 'New: a conversation no person reads'],
  ['sends', 'New: may send to'],
  ['outside', 'New: reads text from outside'],
  ['guard', 'New: a protection'],
  ['rule', 'New: a rule in your code'],
];
const GONE: readonly (readonly [string, string])[] = [
  ['outside', 'GONE: no longer marked as reading text from outside, so its routes are not listed'],
  ['guard', 'GONE: a protection'],
  ['rule', 'GONE: a rule in your code'],
  ['route', 'Gone: a route from outside text'],
  ['alone', 'Gone: ran without a person being asked'],
  ['talk', 'Gone: a conversation no person read'],
  ['sends', 'Gone: could send to'],
];

/** @internal */
export const isRoutes = (text: string): boolean => text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] === FIRST;

/** @internal What changed between two texts of `roomRoutes`, for a person. Undefined when nothing did. */
export function routeChanges(saved: string, now: string): string | undefined {
  const lines = (text: string): Set<string> =>
    new Set(text.split(/\r?\n/).filter(line => line !== '' && !/^\uFEFF?#/.test(line)));
  const [before, after] = [lines(saved), lines(now)];
  const added = [...after].filter(line => !before.has(line));
  const gone = [...before].filter(line => !after.has(line));
  if (added.length + gone.length === 0) return undefined;
  const parts: string[] = [];
  for (const [sign, all, kinds] of [
    ['+', added, NEW],
    ['-', gone, GONE],
  ] as const) {
    for (const [kind, title] of kinds) {
      const mine = all.filter(line => line.startsWith(`${kind} `));
      if (mine.length > 0) parts.push([title, ...mine.map(line => `  ${sign} ${line}`)].join('\n'));
    }
    // A merge conflict, or an edit by hand.
    const other = all.filter(line => !kinds.some(([kind]) => line.startsWith(`${kind} `)));
    if (other.length > 0)
      parts.push(['Not a line of this file', ...other.map(line => `  ${sign} ${plain(line)}`)].join('\n'));
  }
  return parts.join('\n\n');
}
