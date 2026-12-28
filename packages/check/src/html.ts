import { authority } from './authority.js';
import { groupFindings, TOOL_NAME, TOOL_VERSION, unknownServers } from './report.js';
import { RULES_BY_ID } from './rules/index.js';
import { oneLine } from './text.js';
import { CAPABILITIES, type Agent, type Capability, type Finding, type ScanResult } from './types.js';

// One page for people who do not read configuration: what to fix, and what each agent can do.
// No scripts and nothing loaded from elsewhere. Names, paths and messages come from the scanned
// repository, so every one of them goes through `esc`.

const esc = (text: string): string => oneLine(text).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** What each capability means to someone who has never seen the word. */
const WORDS: Readonly<Record<Capability, string>> = {
  privateData: 'Read private data',
  untrustedInput: 'Read text written by strangers',
  write: 'Change files or records',
  exec: 'Run programs',
  egress: 'Send data out',
  spend: 'Spend money',
  selfModify: 'Change its own settings',
};
const LEVEL: Readonly<Record<Finding['severity'], string>> = {
  critical: 'Fix now',
  high: 'Fix soon',
  medium: 'Plan a fix',
  low: 'When there is time',
  info: 'Good to know',
};

const STYLE = `:root{color-scheme:light dark;--bg:light-dark(#fff,#11141f);--ink:light-dark(#161a26,#eef0f7);--soft:light-dark(#565d70,#a9b0c4);--rule:light-dark(#d9dde8,#333a4f);--no:light-dark(#b3261a,#ff8a7a);--wait:light-dark(#8a5700,#f0ab2e)}
*{box-sizing:border-box;min-width:0}body{margin:0 auto;max-width:1160px;padding:32px max(4vw,16px) 48px;background:var(--bg);color:var(--ink);font:16px/1.5 Figtree,"Avenir Next","Segoe UI",system-ui,sans-serif}
h1{margin:0 0 6px;font-size:clamp(28px,3.6vw,42px);line-height:1.12;letter-spacing:-.02em;text-wrap:balance}h2{margin:34px 0 10px;font-size:24px}h3{margin:0;font-size:18px;line-height:1.3;overflow-wrap:anywhere}p{margin:0;overflow-wrap:anywhere}ul{list-style:none;margin:0;padding:0}
.soft,small{color:var(--soft)}small{display:block;font-size:14px;overflow-wrap:anywhere}.fix>li{display:grid;grid-template-columns:150px minmax(0,1fr);gap:4px 24px;padding:14px 0;border-top:1px solid var(--rule)}.fix b.critical,.fix b.high{color:var(--no)}.fix b.medium{color:var(--wait)}
.row,.head{display:grid;grid-template-columns:1.1fr 1.2fr 1.1fr 1.1fr;gap:8px 26px;padding:16px 0;border-top:1px solid var(--rule)}.head{padding:9px 0;font-weight:700;border-top:2px solid var(--ink)}.row li{margin-bottom:8px;line-height:1.35}
summary{cursor:pointer;font-weight:700;padding:12px 0}footer{margin-top:34px;color:var(--soft);font-size:14px}
@media(max-width:760px){.head{display:none}.row,.fix>li{grid-template-columns:minmax(0,1fr)}.row ul:empty{display:none}.row ul::before{content:attr(data-h);display:block;font-weight:700;font-size:14px;color:var(--soft)}}`;

function finding(group: { finding: Finding; also: readonly Finding[] }): string {
  const { finding: item, also } = group;
  const more = also.length ? ` and ${plural(also.length, 'more place', 'more places')}` : '';
  const title = RULES_BY_ID[item.ruleId]?.title;
  return `<li><b class="${item.severity}">${LEVEL[item.severity]}</b><div><h3>${esc(title ?? item.message)}</h3>${
    title ? `<p>${esc(item.message)}</p>` : ''
  }${item.fix ? `<p>What to do: ${esc(item.fix)}</p>` : ''}<small>${esc(item.location.file)}:${item.location.line}${more} · ${esc(item.ruleId)}${
    item.confidence === 'low' ? ' · may be a false alarm' : ''
  }</small></div></li>`;
}

function agentRow(agent: Agent): string {
  const states = authority(agent);
  const free: string[] = [];
  const asks: string[] = [];
  const unclear: string[] = [];
  const folded = unknownServers(states);
  for (const server of folded.servers)
    unclear.push(
      `<li>What its tools do<small>They come from ${esc(server.slice(5))}. Ask whoever runs it what they can do.</small></li>`,
    );
  for (const capability of CAPABILITIES) {
    const state = states[capability];
    if (state.value === 'no' || folded.covers(state)) continue;
    const via = [...new Set(state.grants.map(grant => grant.via))].slice(0, 3).join(', ');
    const into = state.value === 'unknown' ? unclear : state.approval === 'auto' ? free : asks;
    into.push(`<li>${WORDS[capability]}<small>through ${esc(via)}</small></li>`);
  }
  const column = (title: string, items: string[]): string =>
    `<ul data-h="${title}">${items.length ? items.join('') : '<li class="soft">Nothing found</li>'}</ul>`;
  return `<div class="row"><div><h3>${esc(agent.name)}</h3><small>${esc(agent.location.file)}</small></div>${column('Without asking', free)}${column('Asks a person first', asks)}${column('Not clear from the files', unclear)}</div>`;
}

/** The scan as one page to read, send or print. */
export function formatHtml(result: ScanResult): string {
  const groups = groupFindings(result.findings);
  const main = groups.filter(({ finding: item }) => item.severity !== 'low' && item.severity !== 'info');
  const rest = groups.filter(group => !main.includes(group));
  const urgent = main.filter(({ finding: item }) => item.severity !== 'medium').length;
  const unseen = result.agents.filter(agent => unknownServers(authority(agent)).servers.length > 0).length;
  const nothingRead = result.agents.length === 0 && groups.length === 0;
  const headline = nothingRead
    ? 'No agents found here'
    : urgent
      ? `${plural(urgent, 'thing', 'things')} to fix`
      : main.length
        ? `Nothing urgent, ${plural(main.length, 'thing', 'things')} to plan`
        : unseen
          ? 'Nothing to fix in what could be read'
          : 'Nothing found that needs fixing';
  const errors = result.errors.length
    ? `<h2>Could not be read</h2><p>The page says nothing about these files.</p><ul>${result.errors.map(item => `<li>${esc(item.file)}<small>${esc(item.message)}</small></li>`).join('')}</ul>`
    : '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>What the agents here can do</title><style>${STYLE}</style></head><body>
<h1>${headline}</h1><p class="soft">${plural(result.agents.length, 'agent', 'agents')} found in the files of this project. This is what the files allow; it does not show what the agents did.${unseen ? ` For ${unseen} of them the files do not say what their tools can do.` : ''}</p>
${errors}${main.length ? `<h2>What to fix</h2><ul class="fix">${main.map(finding).join('')}</ul>` : ''}
${result.agents.length ? `<h2>What each agent can do</h2><div class="head"><span>Agent</span><span>Without asking</span><span>Asks a person first</span><span>Not clear from the files</span></div>${result.agents.map(agentRow).join('')}` : ''}
${rest.length ? `<details><summary>${plural(rest.length, 'smaller note', 'smaller notes')}</summary><ul class="fix">${rest.map(finding).join('')}</ul></details>` : ''}
${result.suppressed.length ? `<p class="soft">${plural(result.suppressed.length, 'finding was', 'findings were')} set aside by this project&#39;s own settings.</p>` : ''}
<footer>${TOOL_NAME} ${esc(TOOL_VERSION)}</footer></body></html>
`;
}
