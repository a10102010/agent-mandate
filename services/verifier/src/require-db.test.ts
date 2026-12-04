/**
 * Production default: Postgres required. Without VERIFIER_DEV_INMEMORY=1 an unreachable
 * database must give 503 (fail closed), never the in-memory fallback.
 * Also: the verifier refuses to start with a revoked signing key.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const OLD_SECRET = '2skBxmgEPSynCSr9nDkSLJw7i3Fofsw3rtiULwV2o5uKNageM4USe8CY47DqnoF8Zp477WwPEGaFmK2w6Pqy5YVr'; // public, revoked

function startVerifier(env: Record<string, string | undefined>): Promise<{ port: number; kill: () => void } | { exitOutput: string }> {
  return new Promise((resolve) => {
    const port = 40000 + Math.floor(Math.random() * 20000);
    const e: Record<string, string> = { ...process.env as Record<string, string>, PORT: String(port), DATABASE_URL: 'postgresql://x:x@127.0.0.1:1/x' };
    delete e.VERIFIER_DEV_INMEMORY; delete e.VERIFIER_SECRET_KEY;
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete e[k]; else e[k] = v; }
    const p = spawn(process.execPath, ['--import', 'tsx', 'src/start.ts'], { cwd: DIR, env: e });
    let out = '';
    const on = (d: Buffer) => { out += d; if (/on :\d+/.test(out)) resolve({ port, kill: () => p.kill() }); };
    p.stdout.on('data', on); p.stderr.on('data', on);
    p.on('exit', () => resolve({ exitOutput: out }));
  });
}

const body = JSON.stringify({ signedMandate: { mandate: { mandateId: 'x' } }, signedOrder: {}, signedAttestation: { attestationHash: 'h' } });

describe('VERIFIER_DEV_INMEMORY', () => {
  it('without the DEV flag, DB down → 503 VERIFIER_DB_UNAVAILABLE', async () => {
    const v = await startVerifier({});
    assert.ok('port' in v);
    const r = await fetch(`http://127.0.0.1:${v.port}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(r.status, 503);
    assert.equal((await r.json() as any).error, 'VERIFIER_DB_UNAVAILABLE');
    v.kill();
  });

  it('with the DEV flag, the in-memory fallback answers (not 503)', async () => {
    const v = await startVerifier({ VERIFIER_DEV_INMEMORY: '1' });
    assert.ok('port' in v);
    const r = await fetch(`http://127.0.0.1:${v.port}/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.notEqual(r.status, 503);
    v.kill();
  });

  it('refuses to start with the revoked (compromised) verifier key', async () => {
    const v = await startVerifier({ VERIFIER_SECRET_KEY: OLD_SECRET });
    assert.ok('exitOutput' in v);
    assert.match(v.exitOutput, /Refusing to start/);
  });
});
