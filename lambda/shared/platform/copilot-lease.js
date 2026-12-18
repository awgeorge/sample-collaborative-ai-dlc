import { normalizeCredentialLease } from '../agent-credential-lease.js';

// Only unrenewable user material may cross the private runner boundary.
export function normalizeCopilotLease(lease, now = Date.now) {
  const normalized = normalizeCredentialLease(lease);
  if (
    normalized.renewal ||
    typeof normalized.material?.value !== 'string' ||
    normalized.material?.type !== 'github-user-token' ||
    !/^(gho_|ghu_)[A-Za-z0-9_]+$/.test(normalized.material.value ?? '') ||
    !normalized.expiresAt ||
    normalized.expiresAt <= now() ||
    !normalized.authorizationExpiresAt ||
    normalized.authorizationExpiresAt <= now() ||
    normalized.expiresAt > normalized.authorizationExpiresAt
  )
    throw Object.assign(
      new Error('An unexpired invocation-scoped Copilot user lease is required'),
      { code: 'COPILOT_CREDENTIAL_UNAVAILABLE' },
    );
  const {
    version,
    expiresAt,
    authorizationExpiresAt,
    material: { type, value },
  } = normalized;
  return { version, expiresAt, authorizationExpiresAt, material: { type, value } };
}
