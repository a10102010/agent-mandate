/**
 * Agent/principal side helpers used by the CI tests and the Stripe sandbox run.
 */
import {
  issueMandate, attestOrder, hashCanonicalHex, canonicalize, signEd25519, signatureToBase58,
  type KeyPair, type SignedMandate, type SignedOrder, type SignedAttestation,
} from 'agent-mandate-sdk';
export { generateEd25519KeyPair } from 'agent-mandate-sdk';

export interface MandateSpec {
  mandateId: string;
  principal: KeyPair;
  agent: KeyPair;
  agentId?: string;
  categories?: string[];
  merchants?: string[];
  maxPerOrder?: number;
  maxTotal?: number;
  validFrom?: number;
  validUntil?: number;
}

export async function makeMandate(s: MandateSpec): Promise<SignedMandate> {
  const now = Math.floor(Date.now() / 1000);
  return issueMandate({
    mandate: {
      mandateId: s.mandateId,
      principal: { scheme: 'ed25519', pubkey: s.principal.pubkey },
      agent: { id: s.agentId ?? 'agent-1', scheme: 'ed25519', pubkey: s.agent.pubkey },
      constraints: {
        currency: 'EUR',
        maxTotal: s.maxTotal ?? 1000,
        maxPerOrder: s.maxPerOrder ?? 500,
        categories: s.categories ?? ['api_credits'],
        merchants: s.merchants ?? ['north7.ai'],
      },
      validFrom: s.validFrom ?? now - 60,
      validUntil: s.validUntil ?? now + 7 * 86400,
      policy: { liabilityModel: 'mandate-scope-v1', disputeWindowSec: 604800 },
    },
    principalKeyPair: s.principal,
  });
}

export async function attest(m: SignedMandate, order: SignedOrder, agent: KeyPair, agentId = 'agent-1'): Promise<SignedAttestation> {
  const { merchantPubkey, cartSignature, ...plain } = order;
  void merchantPubkey; void cartSignature;
  return attestOrder({
    agentKeyPair: agent, agentId, modelVersion: 'stripe-sandbox-agent-v1', mandateHash: m.mandateHash,
    order: plain, traceHash: hashCanonicalHex({ trace: 'stripe-sandbox', orderId: order.orderId }),
    timestamp: Math.floor(Date.now() / 1000),
  });
}

/** Sign an arbitrary mandate object (bypasses issueMandate validation) — for negative tests only. */
export function signRawMandate(mandate: Record<string, unknown>, principal: KeyPair): SignedMandate {
  const sig = signEd25519(new TextEncoder().encode(canonicalize(mandate)), principal.secretKey);
  return { mandate: mandate as any, signature: signatureToBase58(sig), mandateHash: hashCanonicalHex(mandate) };
}

export function checkoutHeaders(m: SignedMandate, a: SignedAttestation): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-mandate': Buffer.from(JSON.stringify({ signedMandate: m })).toString('base64'),
    'x-attestation': Buffer.from(JSON.stringify(a)).toString('base64'),
  };
}

export function revocationBody(m: SignedMandate, principal: KeyPair) {
  const ts = Math.floor(Date.now() / 1000);
  const msg = new TextEncoder().encode(canonicalize({ action: 'revoke', mandateHash: m.mandateHash, mandateId: m.mandate.mandateId, ts }));
  return { mandateHash: m.mandateHash, principalPubkey: principal.pubkey, ts, signature: signatureToBase58(signEd25519(msg, principal.secretKey)) };
}
