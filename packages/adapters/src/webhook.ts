import type { RoomAlert, RoomQuestion } from './alerts.js';
import { AdapterError } from './errors.js';

/** Options for `webhook()`. */
export interface WebhookOptions {
  /** The address your chat gave you. Whoever has it can post there: keep it in an environment variable. */
  url: string;
  /** What the service expects. Found from the address for Slack, Discord and Teams; `json` otherwise. */
  format?: 'slack' | 'discord' | 'teams' | 'json';
  /** Where the page is, put at the end of each message. Never a person's own link: it holds their key. */
  page?: string;
  /** `urgent` leaves out the alerts that are only worth knowing. Default: all. */
  only?: 'urgent';
  /** Told when a message did not arrive. Default: a process warning. The address is never in it. */
  onError?: (error: Error) => void;
}
/** Sends what a control room reports to a chat. Give both functions to the `ControlRoom`. */
export interface Webhook {
  onAlert(alert: RoomAlert): Promise<void>;
  onWaiting(question: RoomQuestion): Promise<void>;
  /** Sends a text of your own, for example to try the connection. True when the service took it. */
  send(text: string): Promise<boolean>;
}

/** Questions that come in quick succession are one message. */
const TOGETHER = 60_000;
const FORMATS = ['slack', 'discord', 'teams', 'json'];

function formatOf(host: string): NonNullable<WebhookOptions['format']> {
  const is = (...names: string[]): boolean => names.some(name => host === name || host.endsWith(`.${name}`));
  if (is('hooks.slack.com', 'hooks.slack-gov.com')) return 'slack';
  if (is('discord.com', 'discordapp.com')) return 'discord';
  if (is('webhook.office.com', 'logic.azure.com', 'powerplatform.com')) return 'teams';
  return 'json';
}

/** Posts alerts and waiting questions to a chat webhook: Slack, Discord, Teams, or plain JSON for anything else. */
export function webhook(options: WebhookOptions): Webhook {
  const bad = (name: string): never => {
    throw new AdapterError('INVALID_OPTIONS', name);
  };
  // The messages of these errors name the option and never repeat the address.
  if (typeof options?.url !== 'string' || !URL.canParse(options.url)) bad('WEBHOOK_URL');
  const url = new URL(options.url);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) bad('WEBHOOK_URL');
  const format = options.format ?? formatOf(url.hostname);
  if (!FORMATS.includes(format)) bad('WEBHOOK_FORMAT');
  if (options.only !== undefined && options.only !== 'urgent') bad('WEBHOOK_ONLY');
  if (options.page !== undefined && (!URL.canParse(options.page) || new URL(options.page).hash !== ''))
    bad('WEBHOOK_PAGE');
  const failed = (reason: string): false => {
    const error = new Error(`the webhook did not take a message: ${reason}`);
    if (options.onError) options.onError(error);
    else process.emitWarning(error.message, { code: 'AGENT_GUARD_WEBHOOK' });
    return false;
  };
  const body = (text: string, facts: object): unknown => {
    if (format === 'slack')
      return { text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') };
    if (format === 'discord') return { content: text.slice(0, 2_000), allowed_mentions: { parse: [] } };
    if (format === 'teams')
      return {
        type: 'message',
        attachments: [
          {
            contentType: 'application/vnd.microsoft.card.adaptive',
            content: {
              $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
              type: 'AdaptiveCard',
              version: '1.4',
              body: [{ type: 'TextBlock', text, wrap: true }],
            },
          },
        ],
      };
    return { ...facts, text };
  };
  const post = async (text: string, facts: object = {}): Promise<boolean> => {
    const message = JSON.stringify(body(options.page === undefined ? text : `${text}\n${options.page}`, facts));
    for (let attempt = 1; ; attempt += 1) {
      let reason: string;
      try {
        const answer = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: message,
          signal: AbortSignal.timeout(10_000),
        });
        await answer.body?.cancel();
        if (answer.ok) return true;
        reason = `it answered ${answer.status}`;
        // Asked wrongly: the same message will not do better a second time.
        if (answer.status < 500 && answer.status !== 429) return failed(reason);
      } catch (error) {
        reason = error instanceof Error && error.name === 'TimeoutError' ? 'no answer in 10 seconds' : 'not reachable';
      }
      if (attempt === 3) return failed(reason);
      await new Promise(resolve => setTimeout(resolve, attempt * 1_000));
    }
  };

  let quiet: ReturnType<typeof setTimeout> | undefined;
  let more = 0;
  let latest: RoomQuestion | undefined;
  const pause = (): void => {
    quiet = setTimeout(() => {
      quiet = undefined;
      if (more === 0 || !latest) return;
      const [count, last] = [more, latest];
      more = 0;
      pause();
      void post(
        `Waiting for a yes or no: ${count === 1 ? '1 more question' : `${count} more questions`} in the last minute. ${last.waiting} in all. The latest: ${last.text}`,
        { ...last, code: 'WAITING' },
      );
    }, TOGETHER);
    quiet.unref?.();
  };
  const charge = (owner: string | undefined): string => (owner === undefined ? '' : ` In charge: ${owner}.`);
  return Object.freeze({
    async onAlert(alert: RoomAlert) {
      if (options.only === 'urgent' && alert.level !== 'urgent') return;
      const times = alert.times > 1 ? ` ${alert.times} times within the hour.` : '';
      await post(
        `${alert.level === 'urgent' ? 'URGENT: ' : ''}${alert.text}${times} ${alert.fix}${charge(alert.owner)}`,
        alert,
      );
    },
    async onWaiting(question: RoomQuestion) {
      if (quiet !== undefined) {
        more += 1;
        latest = question;
        return;
      }
      pause();
      await post(`Waiting for a yes or no: ${question.text}${charge(question.owner)}`, {
        ...question,
        code: 'WAITING',
      });
    },
    send: (text: string) => post(text, { code: 'MESSAGE' }),
  });
}
