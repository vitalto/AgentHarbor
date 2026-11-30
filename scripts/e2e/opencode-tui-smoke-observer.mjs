// Passive OpenCode v2 terminal plugin for opencode-tui-smoke.mjs.
import { appendFileSync } from 'node:fs';

export default {
  id: 'agentharbor.smoke-observer',
  setup(context) {
    const path = process.env.OPENCODE_SMOKE_OBSERVATIONS;
    if (!path) return;

    const record = (event) => appendFileSync(path, JSON.stringify({ pid: process.pid, ...event }) + '\n');
    let previousRoute;
    function observeRoute() {
      const route = context.ui.router.current();
      const current = JSON.stringify({ type: route.type, sessionID: route.sessionID });
      if (current !== previousRoute) {
        previousRoute = current;
        record({ kind: 'route', ...JSON.parse(current) });
      }
    }

    observeRoute();
    const timer = setInterval(observeRoute, 40);
    const events = [
      'session.text.delta',
      'session.tool.input.started',
      'session.tool.called',
      'session.tool.success',
      'session.tool.failed',
      'session.execution.started',
      'session.execution.succeeded',
      'session.execution.interrupted',
      'session.execution.failed',
      'permission.asked',
      'permission.replied',
      'form.created',
      'form.replied',
    ];
    const dispose = events.map((type) => context.data.on(type, ({ data }) => {
      record({ kind: 'event', type, data });
    }));
    return () => {
      clearInterval(timer);
      for (const unsubscribe of dispose) unsubscribe();
    };
  },
};
