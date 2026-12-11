import { createApp } from './index';
import type { Env } from './env';

// Separate deployment entry: only the authenticated XPM setup APIs are reachable.
// Do not export the production scheduled handler from this deployment.
const app = createApp(undefined, { xpmReadOnly: true });

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
