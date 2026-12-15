import { buildServer } from './api.js';
import { finishSetup, seedStack } from './bootstrap.js';
import { db } from './db.js';
import { startEngine } from './pipeline.js';

db();
seedStack();
const app = buildServer();
const port = Number(process.env.PORT || 8787);
await app.listen({ host: '0.0.0.0', port });
console.log(`ultiarr listening on http://localhost:${port}`);
startEngine();
void finishSetup();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    void app.close().finally(() => process.exit(0));
  });
}
