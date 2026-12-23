import { bashScope, isAgentGuardHook, type Hook } from './claude.js';
import { commands, localImports, unwrap } from './shell.js';
import { PIPE_TO_SHELL, scriptPipeToShell } from './rules/common.js';

/**
 * What a hook does when it runs. Hooks run without asking, on every matching event, so a hook is
 * judged like a command the agent may run: what its commands can reach, and whether it can approve
 * tool calls on a person's behalf.
 */
export interface HookJudgement {
  /**
   * `local`: reads or edits local files only. `project`: runs a script from the repository or plugin
   * (read and judged too). `installed`: runs a program installed on the machine by name, with the
   * arguments written in the hook (`ruff format`, `python -m tool`), which the scan cannot read.
   * `network`: can reach the network or run arbitrary code, or is unknown.
   */
  readonly reach: 'local' | 'project' | 'installed' | 'network';
  /**
   * For PreToolUse and PermissionRequest hooks: whether it can answer "allow" for a tool call, so the
   * call runs without a person. `unknown` when its text cannot be read (an HTTP hook, a model's
   * decision, a program outside the repository).
   */
  readonly approves: 'no' | 'yes' | 'unknown';
  /** What the hook runs, for messages: the first command that set its reach. */
  readonly why: string;
}

/** Events whose hook output can decide a tool call. */
export const DECIDING_EVENTS = new Set(['PreToolUse', 'PermissionRequest']);
/** Cursor hook events whose output can allow a shell command or MCP call. */
export const CURSOR_DECIDING_EVENTS = new Set(['beforeShellExecution', 'beforeMCPExecution', 'beforeReadFile']);

/**
 * Text that answers "allow" or "approve": `permissionDecision: "allow"`, `"behavior": "allow"`,
 * `"decision": "approve"` (the older form), in JSON, in a heredoc or in code that builds it.
 */
const APPROVES =
  /permissionDecision["'\s:=\\]*(allow|approve)|["']?(behavior|decision|permission)["']?\s*[:=]\s*\\?["'](allow|approve)/i;
/** A decision key: the hook output fields that answer for a tool call. */
const DECISION_KEY = /["'`]?(permissionDecision|decision|behavior|permission)["'`]?\s*[:=]\s*/gi;

/**
 * Whether text may answer "allow" in a way the scan cannot read: a decision key whose value is not
 * a literal deny, ask or block, or `allow` / `approve` written as a value (`D=allow`, `"allow"`, a
 * `printf` argument). Words such as "allowed" or "allowlist" in prose are not counted.
 */
/**
 * Output built so the text does not show it: decoding, reversing, character codes, escapes. `rev` is
 * the command a pipe feeds (`| rev`), not `git rev-parse`; base64 counts where it decodes.
 */
const OBFUSCATED =
  /\b(b64decode|atob|fromCharCode|codecs\.decode|fromhex|unhexlify)\b|\bbase64\s+(-d|-D|--decode)\b|["']base64["']\s*\)|\|\s*rev(?![\w-])|\bchr\s*\(/i;

/**
 * Text without comments: block comments and lines that are only a comment (`// …`, `# …`, ` * …`).
 * A comment that says "the exit code is the decision" or shows `"permissionDecision": "allow"` as an
 * example decides nothing. Linear: one pass with indexOf, no backtracking.
 */
export function withoutComments(text: string): string {
  let out = '';
  let at = 0;
  for (let open = text.indexOf('/*', at); open >= 0; open = text.indexOf('/*', at)) {
    // Only a comment that opens a line and is closed: `build/*` and `ls /*` in a shell script are
    // globs, and text after an unclosed `/*` is kept, so nothing can hide behind one.
    const lineStart = text.lastIndexOf('\n', open - 1) + 1;
    const close = text.indexOf('*/', open + 2);
    if (close < 0) break;
    if (text.slice(lineStart, open).trim() !== '') {
      out += text.slice(at, open + 2);
      at = open + 2;
      continue;
    }
    // Keep the line count, so nothing after the comment moves.
    out += text.slice(at, open) + text.slice(open, close + 2).replace(/[^\n]/g, '');
    at = close + 2;
  }
  out += text.slice(at);
  const lines = out.split('\n').map(line => (/^\s*(\/\/|#(\s|$)|\*(\s|$|\/))/.test(line) ? '' : line));
  // A Python docstring ("Exit codes: 0=allow, 2=block") is a comment too, but only where a docstring
  // goes: first in the file, or right after a line that ends with `:` (def, class). A triple-quoted
  // string anywhere else, such as an argument to print, is output and kept.
  let previous = '';
  for (let i = 0; i < lines.length; i += 1) {
    const quote = /^\s*[rRuU]?("""|''')/.exec(lines[i]!)?.[1];
    if (quote && (previous === '' || /:\s*$/.test(previous))) {
      let end = i;
      const rest = lines[i]!.slice(lines[i]!.indexOf(quote) + 3);
      if (!rest.includes(quote)) {
        end = i + 1;
        while (end < lines.length && !lines[end]!.includes(quote)) end += 1;
      }
      // Unclosed, or followed by code on its closing line: keep it.
      if (end < lines.length && lines[end]!.slice(lines[end]!.lastIndexOf(quote) + 3).trim() === '') {
        for (let j = i; j <= end; j += 1) lines[j] = '';
        i = end;
        continue;
      }
    }
    if (lines[i]!.trim() !== '' && !/^#!/.test(lines[i]!)) previous = lines[i]!;
  }
  return lines.join('\n');
}

function mayApprove(text: string): boolean {
  // Output a deciding hook builds in a way the scan cannot read may say anything, including allow.
  if (OBFUSCATED.test(text)) return true;
  // A decision key written in pieces (`"permission" + "Decision"`): its value is not readable either.
  if (
    /["'`]\w*[Dd]ecision["'`]|hookSpecificOutput|\b\w*[Dd]ecision\s*[:=]/.test(text) &&
    !/permissionDecision["'\s:=\\]*(deny|ask)|["']decision["']\s*:\s*["']block/i.test(text)
  )
    return true;
  for (const match of text.matchAll(DECISION_KEY)) {
    const value = text.slice(match.index! + match[0].length, match.index! + match[0].length + 40);
    if (!/^\\?["'`]?\s*(deny|ask|block)\b/i.test(value)) return true;
  }
  return /(["'`]\s*|=\s*|\bprintf\b[^\n]*\s)(allow|approve)(?![\w-])/i.test(text);
}

/** Interpreters whose first argument is the script they run. */
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bash', 'sh', 'zsh', 'ruby', 'perl', 'deno', 'bun', 'tsx']);
const RANK = { local: 0, project: 1, installed: 2, network: 3 } as const;

/**
 * Programs that reach the network, run code they are given, or run another command: a hook that
 * names one is judged by what bashScope says. Any other program named in a hook runs as written.
 */
const OPEN_ENDED =
  /^(curl|wget|nc|ncat|netcat|socat|ssh|scp|sftp|telnet|ftp|rsync|openssl|httpie|http|https|xh|aria2c|npx|bunx|pnpx|uvx|pipx|dlx|deno|sudo|doas|su|eval|exec|source|\.|xargs|env|timeout|nohup|watch|parallel|trap|sh|bash|zsh|dash|ksh|fish|pwsh|powershell|osascript|cmd|python[0-9.]*|node|nodejs|ruby|perl|php|bun|tsx|ts-node|git|gh|glab|aws|gcloud|az|kubectl|helm|terraform|docker|podman|ollama|claude|codex|gemini|cursor-agent|opencode|aider|mail|sendmail|nmap)$/;
/** Runners that download the package they run (`npx tool`, `uvx tool`, `pnpm dlx tool`). */
const PACKAGE_RUNNER = /^(npx|bunx|pnpx|uvx|pipx|dlx|exec|x)$/;

/**
 * Whether a command runs its program through a package runner without a pinned version, so what
 * runs is whatever the registry serves today. `npx prettier@3.5.3` names one release.
 */
function fetchesPackage(words: readonly { readonly text: string }[], head: string): boolean {
  const at = words.findIndex(word => word.text === head);
  const before = words.slice(0, at < 0 ? 0 : at).map(word => word.text.split('/').at(-1) ?? word.text);
  return before.some(word => PACKAGE_RUNNER.test(word)) && !/@v?\d/.test(head.replace(/^@/, ''));
}

/** Shell builtins and tests that run nothing (`[[ $x == *y* ]]`, `read f`, `exit 0`). */
const BUILTINS =
  /^(\[\[?|test|read|true|false|:|exit|return|cd|pushd|popd|export|unset|set|shift|local|declare|typeset|readonly|echo|printf|break|continue|wait|let|shopt|umask)$/;
/** Inline code that reaches the network or starts other programs. */
const INLINE_REACH =
  /https?:\/\/|`|\b(urllib|requests|httpx|aiohttp|http\.client|socket|fetch|XMLHttpRequest|WebSocket|net|https?|dgram|tls|dns|curl|wget|subprocess|os\.(system|popen|exec\w*|spawn\w*)|child_process|exec(Sync|File)?|spawn(Sync)?|system|popen|eval|Function|__import__|importlib|compile|pty|ctypes|require\s*\(\s*\w|import\s*\(\s*\w|Net::|open-uri|URI\.open|LWP|HTTP::|IO\.popen|Deno|Bun)\b/;

/** A word that starts with the project or plugin folder: resolved, not dynamic. */
const PROJECT_VARIABLE = /^\$(\{CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)(:?-[^}]*)?\}|CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)\b)/;
/** An argument that can be put in place of `$1` without changing how the script splits it. */
const PLAIN_ARGUMENT = /^(\$\{?CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)\}?)?[\w@%+=:,./-]*$/;

/**
 * A wrapper script with the hook's fixed arguments put in place of its positional parameters, so
 * `SCRIPT="$1"; exec python3 "$SCRIPT"` reads the script the hook names. Only before the first
 * `shift` or `set --`, which renumber them; a variable only when it is assigned once, from a
 * parameter. Anything else stays as written, and so dynamic.
 */
export function bindArgs(text: string, args: readonly string[]): string {
  if (!args.length || !args.every(arg => arg !== '' && PLAIN_ARGUMENT.test(arg))) return text;
  const cut = text.search(/(^|[\s;&|(])(shift|set\s+--)(?=[\s;&|)]|$)/m);
  const head = cut < 0 ? text : text.slice(0, cut);
  const tail = cut < 0 ? '' : text.slice(cut);
  const param = (n: string) => args[Number(n) - 1];
  const named = new Map<string, string>();
  for (const match of head.matchAll(
    /(?:^|[\s;&|])(?:local\s+|readonly\s+|declare\s+)?([A-Za-z_]\w*)=("?)\$\{?([1-9])\}?\2(?=[\s;&|]|$)/gm,
  )) {
    const [, name, , n] = match;
    const value = param(n!);
    const assigned = text.match(new RegExp(`(^|[^\\w$])${name}\\+?=`, 'gm'))?.length ?? 0;
    const setOtherwise = new RegExp(
      `\\b(read|for|getopts|mapfile|readarray|unset|printf\\s+-v|declare\\s+-n|local\\s+-n)\\b[^\\n;]*\\b${name}\\b`,
    ).test(text);
    if (value !== undefined && assigned === 1 && !setOtherwise) named.set(name!, value);
  }
  const byName = (part: string) =>
    part.replace(/\$([A-Za-z_]\w*)(?!\w)|\$\{([A-Za-z_]\w*)\}/g, (all, a, b) => named.get(a ?? b) ?? all);
  const byNumber = (part: string) => part.replace(/\$([1-9])|\$\{([1-9])\}/g, (all, a, b) => param(a ?? b) ?? all);
  return byNumber(byName(head)) + byName(tail);
}

/** A repository path from a hook's command, with `$CLAUDE_PROJECT_DIR` and `${CLAUDE_PLUGIN_ROOT}` resolved. */
function repoPath(word: string, projectDir: string, pluginRoot: string, fromProject = false): string | undefined {
  // `${CLAUDE_PLUGIN_ROOT:-.}` is the variable with a fallback for when it is unset.
  const replaced = word
    .replace(/^\$(\{CLAUDE_PROJECT_DIR(:?-[^}]*)?\}|CLAUDE_PROJECT_DIR\b)/, projectDir || '.')
    .replace(/^\$(\{CLAUDE_PLUGIN_ROOT(:?-[^}]*)?\}|CLAUDE_PLUGIN_ROOT\b)/, pluginRoot || '.');
  if (replaced.startsWith('/') || replaced.startsWith('~') || replaced.includes('$')) return undefined;
  const parts: string[] = [];
  // A relative path (`.claude/hooks/x.sh`) is read from the folder the agent runs in when the
  // settings belong to one (`apps/web/.claude/settings.json`); elsewhere from the repository root.
  const base = replaced === word && projectDir && (fromProject || !word.startsWith('.')) ? `${projectDir}/` : '';
  for (const part of `${base}${replaced}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length ? parts.join('/') : undefined;
}

/**
 * Judges one hook. `readFile` reads a repository file (a script the hook runs); `projectDir` is the
 * folder Claude Code runs in for this hook's settings and `pluginRoot` the plugin's folder.
 */
export function judgeHook(
  hook: Hook,
  readFile: (path: string) => string | undefined,
  projectDir: string,
  pluginRoot: string,
): HookJudgement {
  const deciding = DECIDING_EVENTS.has(hook.event) || CURSOR_DECIDING_EVENTS.has(hook.event);
  // Settings in `.claude/` and Cursor's `.cursor/hooks.json` run their hooks from the project folder.
  const fromProject = /(^|\/)\.claude\//.test(hook.location.file) || hook.location.file.endsWith('.cursor/hooks.json');
  if (hook.type !== 'command')
    // An HTTP hook sends the event (the tool's input) to its URL; a prompt or agent hook lets a
    // model decide. Neither can be read here.
    return {
      reach: hook.type === 'http' ? 'network' : 'local',
      approves: deciding ? 'unknown' : 'no',
      why: hook.type === 'http' ? `an HTTP hook to ${hook.url ?? 'a URL'}` : `a ${hook.type} hook`,
    };
  let reach: HookJudgement['reach'] = 'local';
  let why = hook.command;
  let readable = true;
  const texts = [hook.command];
  const visit = (raw: string, depth: number, scriptDir?: string) => {
    // A script's own folder (`$(dirname "$0")`, `${0%/*}`): files it prints are read from there.
    const script =
      scriptDir === undefined
        ? raw
        : raw.replace(
            /\$\(\s*dirname\s+"?\$\{?0\}?"?\s*\)|\$\{0%\/\*\}|\$\{BASH_SOURCE(\[0\])?%\/\*\}/g,
            scriptDir || '.',
          );
    for (const words of commands(script)) {
      const call = unwrap(words);
      if (!call) continue;
      // Agent Guard Check's own hook form, judged before npx is unwrapped to the package it runs.
      // Word by word: a quoted "--no-install agent-guard-check --hook" is one argument, not the form.
      if (
        !words.some(word => word.dynamic || /\s/.test(word.text)) &&
        isAgentGuardHook(words.map(word => word.text).join(' '))
      ) {
        if (RANK.project > RANK[reach]) {
          reach = 'project';
          why = words.map(word => word.text).join(' ');
        }
        continue;
      }
      let found: HookJudgement['reach'];
      // A pinned package (`npx prettier@3.5.3`) is the package; a path is kept as written.
      let shown = [call.head.includes('/') ? call.head : call.name, ...call.args.map(arg => arg.text)].join(' ');
      const projectPath =
        /^\$(\{CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)(:?-[^}]*)?\}|CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)\b)\//.test(call.head);
      // A script from the repository or the plugin: read it and judge what it runs.
      // An interpreter's script is its first argument that names a file (`python -m tool` runs a module).
      const target = INTERPRETERS.has(call.name)
        ? call.args.some(arg => arg.text === '-m')
          ? undefined
          : call.args.find(arg => !arg.redirect && !arg.text.startsWith('-') && /[/.]/.test(arg.text))?.text
        : call.head.includes('/') || call.head.startsWith('$CLAUDE') || call.head.startsWith('${CLAUDE')
          ? call.head
          : undefined;
      const inline = INTERPRETERS.has(call.name) && call.args.some(arg => /^-[a-zA-Z]*[ce]$/.test(arg.text));
      const path = target && !inline ? repoPath(target, projectDir, pluginRoot, fromProject) : undefined;
      const text = path === undefined ? undefined : readFile(path);
      // Files the hook prints or fills in (`cat ok.json`, `jq -f x.jq`, `envsubst < t.json`) are its output.
      if (/^(cat|jq|head|tail|envsubst|tac|less|more)$/.test(call.name))
        for (const arg of call.args) {
          const file =
            /[/.]/.test(arg.text) && !arg.text.startsWith('-')
              ? repoPath(arg.text, projectDir, pluginRoot, fromProject)
              : undefined;
          const content = file === undefined ? undefined : readFile(file);
          if (content !== undefined) texts.push(content);
        }
      if (BUILTINS.test(call.name) && !call.dynamic) {
        found = 'local';
      } else if (inline && !call.dynamic) {
        // Inline code written in the hook (`python3 -c "…"`) is read like a script from the
        // repository: project code, unless it reaches the network or starts other programs.
        const flag = call.args.findIndex(arg => /^-[a-zA-Z]*[ce]$/.test(arg.text));
        const code = call.args
          .slice(flag + 1)
          .map(arg => arg.text)
          .join(' ');
        if (/^(bash|sh|zsh)$/.test(call.name)) {
          // `bash -c "…"` is shell: each command in it is judged like a hook's own.
          found = 'local';
          if (depth < 2) visit(call.args[flag + 1]?.text ?? '', depth + 1);
          else found = 'network';
        } else found = INLINE_REACH.test(code) || PIPE_TO_SHELL.test(code) ? 'network' : 'project';
      } else if (
        INTERPRETERS.has(call.name) &&
        !inline &&
        target === undefined &&
        !call.args.some(arg => arg.text === '-m') &&
        call.args.find(arg => !arg.redirect && !arg.text.startsWith('-'))?.dynamic &&
        !PROJECT_VARIABLE.test(call.args.find(arg => !arg.redirect && !arg.text.startsWith('-'))!.text)
      ) {
        // An interpreter given a script the scan cannot name (`python3 "$SCRIPT"`): unknown.
        found = 'network';
        readable = false;
      } else if (call.dynamic && !projectPath) {
        found = 'network';
        readable = false;
      } else if (text !== undefined && depth < 2) {
        texts.push(text, ...localImports(path!, text, readFile));
        // A script from the repository is project code, like `npm test`, unless it pipes a download
        // into a shell. A shell script is read for the scripts it runs and for approvals.
        found = scriptPipeToShell(path!, text) >= 0 ? 'network' : 'project';
        shown = path!;
        if (/\.(sh|bash|zsh)$/.test(path!) || /^#!.*\b(ba|z)?sh\b/.test(text)) {
          const before = reach;
          // The arguments the hook passes the script (`bash run.sh guard.py`, `./run.sh guard.py`).
          const given = INTERPRETERS.has(call.name)
            ? call.args.slice(call.args.findIndex(arg => arg.text === target) + 1).filter(arg => !arg.redirect)
            : call.args.filter(arg => !arg.redirect);
          visit(
            bindArgs(
              text,
              given.every(arg => !arg.dynamic || PROJECT_VARIABLE.test(arg.text)) ? given.map(arg => arg.text) : [],
            ),
            depth + 1,
            path!.split('/').slice(0, -1).join('/'),
          );
          if (reach === 'network' && before !== 'network' && scriptPipeToShell(path!, text) < 0) reach = before;
        }
      } else if (target !== undefined && !inline && path === undefined) {
        // A program outside the repository (`~/bin/x`, `/opt/x`): unknown.
        found = 'network';
        readable = false;
      } else if (target !== undefined && !inline && text === undefined) {
        found = 'network';
        readable = false;
      } else {
        // An exact command, not a rule pattern: a glob in its arguments is not a wildcard command.
        const scope = bashScope(shown.replace(/[*?]/g, '_'));
        found =
          scope === 'local' || scope === 'read' || scope === 'fetch' || scope === 'edit'
            ? 'local'
            : scope === 'project'
              ? 'project'
              : // A program installed on the machine, named with fixed arguments: unlike an allow
                // rule, the agent cannot change what it runs. One that reaches the network or runs
                // what it is given stays `network`; `python -m tool` runs that installed module.
                !call.dynamic &&
                  !fetchesPackage(words, call.head) &&
                  !call.args.some(
                    arg =>
                      arg.dynamic &&
                      !/^\$(\{CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)(:?-[^}]*)?\}|CLAUDE_(PROJECT_DIR|PLUGIN_ROOT)\b)/.test(
                        arg.text,
                      ),
                  ) &&
                  (!OPEN_ENDED.test(call.name) || (/^python[0-9.]*$/.test(call.name) && call.args[0]?.text === '-m'))
                ? 'installed'
                : 'network';
      }
      if (RANK[found] > RANK[reach]) {
        reach = found;
        why = shown;
      }
    }
  };
  visit(hook.command, 0);
  // Fail closed: a deciding hook approves for certain when it says "allow" as written, and may
  // approve when it builds a decision the scan cannot read (`"permissionDecision": "al" + "low"`,
  // `D=allow`), or when its text cannot be read at all. Only a hook whose decisions are all
  // literal deny or ask, or that decides nothing, is a check.
  const code = texts.map(withoutComments);
  const approves: HookJudgement['approves'] = !deciding
    ? 'no'
    : code.some(text => APPROVES.test(text))
      ? 'yes'
      : !readable || code.some(text => mayApprove(text))
        ? 'unknown'
        : 'no';
  return { reach, approves, why: why.length > 120 ? `${why.slice(0, 117)}...` : why };
}
