/**
 * Mandate schema versions and allowlist semantics.
 *
 * v1 (legacy): merchants/categories/skus optional; absent or empty = unrestricted.
 *              Kept so existing v1 signatures stay valid (Invariant 1).
 * v2:          merchants and categories REQUIRED, minItems 1. The only special value
 *              is the wildcard "*", which must be the sole entry ("*" = any). Empty
 *              lists and "*" mixed with other entries make the mandate invalid.
 *              skus stays optional; if present: minItems 1, no wildcard.
 */
import type { Mandate } from './types.js';

export const WILDCARD = '*';
export const CURRENT_MANDATE_VERSION = '2' as const;

export function isWildcard(list: readonly string[] | undefined): boolean {
  return !!list && list.length === 1 && list[0] === WILDCARD;
}

function checkList(name: string, list: unknown, required: boolean, wildcardAllowed: boolean): string | null {
  if (list === undefined) return required ? `${name} is required in v2` : null;
  if (!Array.isArray(list)) return `${name} must be an array`;
  if (list.length === 0) return `${name} must not be empty in v2 (use ["*"] for any)`;
  if (list.some((x) => typeof x !== 'string' || x.length === 0)) return `${name} entries must be non-empty strings`;
  if (list.includes(WILDCARD)) {
    if (!wildcardAllowed) return `${name} does not allow the wildcard`;
    if (list.length !== 1) return `${name}: "*" must be the only entry`;
  }
  return null;
}

/** Structural validation of a mandate. Returns an error string or null. */
export function validateMandateStructure(m: Pick<Mandate, 'version' | 'constraints'>): string | null {
  if (m.version === '1') return null; // legacy semantics, nothing to add
  if (m.version !== '2') return `unknown mandate version ${String((m as { version: unknown }).version)}`;
  const c = m.constraints;
  return checkList('merchants', c.merchants, true, true)
    ?? checkList('categories', c.categories, true, true)
    ?? checkList('skus', c.skus, false, false);
}

/** Does the allowlist permit `value` under the mandate's version semantics? */
export function listAllows(version: string, list: readonly string[] | undefined, value: string): boolean {
  if (version === '1') return !list || list.length === 0 || list.includes(value);
  if (isWildcard(list)) return true;
  return !!list && list.includes(value);
}
