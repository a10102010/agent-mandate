// Local throwaway Postgres for tests (no Docker). Data in tools/pg/data, port 54329.
import EmbeddedPostgres from 'embedded-postgres';
import { readFileSync, existsSync } from 'node:fs';
const dir = new URL('./data', import.meta.url).pathname;
const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'mandate', password: 'mandate', port: 54329, persistent: true });
if (!existsSync(dir)) { await pg.initialise(); }
await pg.start();
try { await pg.createDatabase('mandate'); } catch {}
console.log('PG_READY postgresql://mandate:mandate@127.0.0.1:54329/mandate');
process.on('SIGTERM', async () => { await pg.stop(); process.exit(0); });
process.on('SIGINT', async () => { await pg.stop(); process.exit(0); });
setInterval(() => {}, 1 << 30);
