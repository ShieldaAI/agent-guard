// A control room to run as a service: npx -p @shieldaai/agent-guard-adapters agent-guard-room room.mjs
// The two agents here are scripted, so there is something to see and to answer. Put yours in onStart.
const tool = (name, resourceId, extra = {}) => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
  parse: value => value,
  resolve: () => ({ resourceId, tenantId: 'default' }),
  execute: () => ({ value: 'done' }),
  ...extra,
});

export default {
  team: {
    name: 'Example shop',
    askAfterOutsideText: ['send', 'pay'],
    tools: {
      ticket_read: { does: 'read a support ticket', effect: 'read' },
      deploy: {
        does: 'put a new version online',
        effect: 'change',
        everyTime: true,
        names: { 'site:shop': 'the live shop' },
      },
    },
    agents: {
      support: { job: 'Reads tickets.', owner: 'Lena', can: { ticket_read: ['tickets'] }, maxCalls: 500, hours: 12 },
      deployer: {
        job: 'Puts new versions online.',
        owner: 'Mia',
        can: { deploy: { on: ['site:shop'], ask: true } },
        maxCalls: 500,
        hours: 12,
      },
    },
  },
  tools: [tool('ticket_read', 'tickets', { readsUntrusted: true }), tool('deploy', 'site:shop')],
  explain: ({ tool, args }) => (tool === 'deploy' ? `Put online: ${args.text}` : undefined),

  // Mia answers for everyone, Lena for the agents she is in charge of, Sam only looks.
  people: { Mia: 'decide', Lena: 'own', Sam: 'watch' },

  // Your program: start an agent per job, and give agent.tools and agent.call to your model loop.
  async onStart({ room }) {
    const support = room.start('support');
    const deployer = room.start('deployer');
    await support.call({ name: 'ticket_read', input: {} });
    await support.call({ name: 'deploy', input: { text: 'whatever the ticket asked for' } }); // refused, and told
    await deployer.call({ name: 'deploy', input: { text: 'version 42' } }); // waits for a yes, and told
  },
};
