import type { XpmReadStatus, XpmPracticeSelection, XpmProofRequest } from './xpm-read-contracts';

export function xpmCallbackMessage(search: string): string | null {
  const messages: Record<string, string> = {
    declined: 'Xero access was not granted. You can connect again when you are ready.',
    expired: 'This Xero sign-in expired or has already been used. Start a new connection.',
    'no-practice':
      'No Practice Manager practice was available. Check your Xero account and its permission to connect apps, then connect again.',
    scope:
      'The granted permissions do not match this read-only step. Ask the app administrator to review them before reconnecting.',
    configuration: 'The app connection settings need attention before sign-in can complete.',
    'rate-limit':
      'Xero asked us to pause. Wait before starting another sign-in and refresh status first.',
    failed: 'Xero sign-in could not be completed. Refresh status before starting again.',
  };
  const values = new URLSearchParams(search).getAll('xpm_error');
  return values.length === 1 && Object.hasOwn(messages, values[0]) ? messages[values[0]] : null;
}

export function pendingPracticeChoices(data: XpmReadStatus, now: number) {
  return data.pending
    .filter((pending) => pending.expiresAt > now)
    .flatMap((pending) =>
      pending.choices.map((practice) => ({
        ...practice,
        pendingId: pending.pendingId,
        expiresAt: pending.expiresAt,
        key: `${pending.pendingId}:${practice.tenantId}`,
      })),
    );
}

export function confirmedXpmPractice(
  data: XpmReadStatus,
  key: string,
  confirmation: string,
  now: number,
): XpmPracticeSelection | null {
  if (!data.enabled || !data.configured) return null;
  const selected = pendingPracticeChoices(data, now).find((choice) => choice.key === key);
  if (!selected || confirmation.trim() !== selected.tenantId) return null;
  return {
    pendingId: selected.pendingId,
    tenantId: selected.tenantId,
    confirmation: selected.tenantId,
  };
}

export function currentXpmProof(data: XpmReadStatus) {
  const proof = data.latestProof;
  return data.connection?.connected &&
    proof &&
    proof.tenant_id === data.connection.tenantId &&
    proof.connection_revision === data.connection.revision
    ? proof
    : null;
}

export function xpmProofRequest(
  data: XpmReadStatus,
  now: number,
  retryUntil = 0,
): XpmProofRequest | null {
  const connection = data.connection;
  if (
    !data.enabled ||
    !data.configured ||
    !connection?.connected ||
    !connection.tenantId ||
    connection.reconnectRequired ||
    Math.max(connection.throttleUntil, retryUntil) > now ||
    pendingPracticeChoices(data, now).length
  )
    return null;
  return { tenantId: connection.tenantId, expectedRevision: connection.revision };
}

export function formatXpmTime(timestamp: number): string {
  return (
    new Intl.DateTimeFormat('en-AU', {
      timeZone: 'Australia/Brisbane',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(timestamp) + ' Brisbane'
  );
}
