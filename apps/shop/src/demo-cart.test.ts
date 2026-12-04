import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { verifyCartSignature } from 'agent-mandate-sdk';

const demo = nacl.sign.keyPair(), other = nacl.sign.keyPair();
let url = '', server: any;
before(async () => {
  process.env.DEMO_MERCHANT_SECRET_KEY = bs58.encode(demo.secretKey);
  process.env.DEMO_OTHER_MERCHANT_SECRET_KEY = bs58.encode(other.secretKey);
  process.env.DEMO_RATE_PER_MINUTE = '100';
  const { app } = await import('./server.js');
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { url = `http://127.0.0.1:${server.address().port}`; r(); }); });
});
after(() => server?.close());
const post = (b: unknown) => fetch(`${url}/demo/cart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

describe('demo cart', () => {
  it('signs a cart server-side with the demo merchant key', async () => {
    const r = await post({ merchant: 'demo.fivefield', category: 'api_credits', amount: 1234 });
    assert.equal(r.status, 200);
    const { signedOrder } = await r.json() as any;
    assert.equal(signedOrder.merchantPubkey, bs58.encode(demo.publicKey));
    assert.equal(signedOrder.total, 1234);
    assert.equal(signedOrder.items[0].category, 'api_credits');
    assert.equal(await verifyCartSignature(signedOrder), true);
  });
  it('demo-other uses its own key', async () => {
    const { signedOrder } = await (await post({ merchant: 'demo-other.fivefield', category: 'hardware', amount: 500 })).json() as any;
    assert.equal(signedOrder.merchantPubkey, bs58.encode(other.publicKey));
  });
  it('rejects unknown merchants, categories and bad amounts', async () => {
    assert.equal((await post({ merchant: 'north7.ai', category: 'api_credits', amount: 100 })).status, 400);
    assert.equal((await post({ merchant: 'demo.fivefield', category: 'weapons', amount: 100 })).status, 400);
    assert.equal((await post({ merchant: 'demo.fivefield', category: 'api_credits', amount: 0 })).status, 400);
    assert.equal((await post({ merchant: 'demo.fivefield', category: 'api_credits', amount: 1.5 })).status, 400);
    assert.equal((await post({ merchant: 'demo.fivefield', category: 'api_credits', amount: 100001 })).status, 400);
  });
  it('GET /demo/merchants lists public keys only', async () => {
    const j = await (await fetch(`${url}/demo/merchants`)).json() as any;
    assert.deepEqual(j, { 'demo.fivefield': bs58.encode(demo.publicKey), 'demo-other.fivefield': bs58.encode(other.publicKey) });
  });
});
