import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { XpmReadSetupView } from '../src/XpmReadSetup';
import { xpmReadScopes, type XpmReadStatus } from '../src/xpm-read-contracts';

const practiceId = '11111111-1111-4111-8111-111111111111';
const pendingId = '22222222-2222-4222-8222-222222222222';
const now = Date.parse('2026-12-11T00:00:00Z');
function status(): XpmReadStatus {
  return {
    readOnly: true,
    coverage: 'bounded-response-only',
    catalogueComplete: false,
    enabled: true,
    configured: true,
    allowedScopes: [...xpmReadScopes],
    connection: {
      connected: true,
      reconnectRequired: false,
      tenantId: practiceId,
      tenantName: 'Example Practice',
      tenantType: 'PRACTICEMANAGER',
      revision: 3,
      grantedScopes: [...xpmReadScopes],
      throttleUntil: 0,
    },
    pending: [],
    latestProof: null,
  };
}
type Props = Parameters<typeof XpmReadSetupView>[0];
function render(data: XpmReadStatus | null, changes: Partial<Props> = {}) {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(XpmReadSetupView, {
      data,
      now,
      busy: null,
      fresh: true,
      csrfReady: true,
      problem: '',
      notice: '',
      callbackProblem: null,
      retryUntil: 0,
      selection: '',
      confirmation: '',
      disconnectConfirmed: false,
      onAction: noop,
      onSelection: noop,
      onConfirmation: noop,
      onDisconnectConfirmation: noop,
      ...changes,
    }),
  );
}
function disabled(html: string, label: string): boolean {
  const tag = html.match(new RegExp('<button([^>]*)>' + label + '</button>'));
  expect(tag, label).not.toBeNull();
  return /\bdisabled=/.test(tag![1]);
}

describe('XPM read setup presentation', () => {
  it('explains hidden disabled status and still offers explicitly confirmed local removal', () => {
    const html = render(
      { ...status(), enabled: false, configured: false, connection: null },
      { disconnectConfirmed: true },
    );
    expect(html).toContain('Saved connection details are hidden');
    expect(html).not.toContain('Xero refused');
    expect(disabled(html, 'Connect with Xero')).toBe(true);
    expect(disabled(html, 'Remove saved connection')).toBe(false);
    expect(html).toContain('Your consent at Xero and past check records remain');
  });
  it('blocks remote actions when settings are incomplete even if a practice was previously selected', () => {
    const html = render({ ...status(), configured: false });
    expect(html).toContain('Example Practice');
    expect(disabled(html, 'Reconnect with Xero')).toBe(true);
    expect(disabled(html, 'Check read access')).toBe(true);
  });
  it('does not preselect the only practice or enable confirmation without its UUID', () => {
    const data = status();
    data.pending = [
      {
        pendingId,
        expiresAt: now + 60_000,
        choices: [
          {
            tenantId: practiceId,
            connectionId: pendingId,
            tenantName: null,
            tenantType: 'PRACTICEMANAGER',
          },
        ],
      },
    ];
    const html = render(data);
    expect(html).toContain('<option value="" selected="">Choose a practice</option>');
    expect(html).toContain('Practice name unavailable');
    expect(disabled(html, 'Confirm practice')).toBe(true);
    expect(disabled(html, 'Check read access')).toBe(true);
    const confirmed = render(data, {
      selection: `${pendingId}:${practiceId}`,
      confirmation: practiceId,
    });
    expect(disabled(confirmed, 'Confirm practice')).toBe(false);
    expect(disabled(confirmed, 'Check read access')).toBe(true);
  });
  it('clearly labels an expired authorisation instead of presenting an actionable old choice', () => {
    const data = status();
    data.pending = [
      {
        pendingId,
        expiresAt: now,
        choices: [
          {
            tenantId: practiceId,
            connectionId: pendingId,
            tenantName: 'Example Practice',
            tenantType: 'PRACTICEMANAGER',
          },
        ],
      },
    ];
    const html = render(data, {
      selection: `${pendingId}:${practiceId}`,
      confirmation: practiceId,
    });
    expect(html).toContain('This authorisation has expired');
    expect(html).not.toContain('id="xpm-practice-choice"');
  });
  it('shows zero and nonzero counts with the server completion time and a bounded-coverage explanation', () => {
    const data = status();
    data.latestProof = {
      id: pendingId,
      tenant_id: practiceId,
      connection_revision: 3,
      status: 'completed',
      started_at: now - 1000,
      finished_at: now,
      client_count: 0,
      job_count: 12,
      error_code: null,
    };
    const html = render(data);
    expect(html).toContain('Last read check passed for this connection');
    expect(html).toContain('<dd>0</dd>');
    expect(html).toContain('<dd>12</dd>');
    expect(html).toMatch(/datetime="2026-12-11T00:00:00.000Z"/i);
    expect(html).toContain('Brisbane');
    expect(html).toContain('may not cover every client or job');
    data.connection!.revision = 4;
    const historical = render(data);
    expect(historical).not.toContain('Last read check passed for this connection');
    expect(historical).not.toContain('Clients in response');
    expect(historical).toContain('earlier check is retained for a previous connection');
  });
  it('does not claim that an unfinished persisted check is still running', () => {
    const data = status();
    data.latestProof = {
      id: pendingId,
      tenant_id: practiceId,
      connection_revision: 3,
      status: 'running',
      started_at: now - 86_400_000,
      finished_at: null,
      client_count: null,
      job_count: null,
      error_code: null,
    };
    const html = render(data);
    expect(html).toContain('previous check has no completion recorded');
    expect(disabled(html, 'Check read access')).toBe(false);
  });
  it('invalidates remote actions after a failed refresh without blocking local removal', () => {
    const html = render(status(), { fresh: false, disconnectConfirmed: true });
    expect(disabled(html, 'Reconnect with Xero')).toBe(true);
    expect(disabled(html, 'Check read access')).toBe(true);
    expect(disabled(html, 'Refresh status')).toBe(false);
    expect(disabled(html, 'Remove saved connection')).toBe(false);
  });
  it('shows a retry time and blocks another check while rate limited', () => {
    const html = render(status(), { retryUntil: now + 60_000 });
    expect(html).toContain('Please wait until');
    expect(disabled(html, 'Check read access')).toBe(true);
  });
  it('disables other actions while a check request is in flight', () => {
    const html = render(status(), { busy: 'proof', disconnectConfirmed: true });
    expect(disabled(html, 'Checking access…')).toBe(true);
    expect(disabled(html, 'Reconnect with Xero')).toBe(true);
    expect(disabled(html, 'Refresh status')).toBe(true);
    expect(disabled(html, 'Remove saved connection')).toBe(true);
  });
  it('shows a failed initial load and a usable retry instead of an endless loading screen', () => {
    const html = render(null, { fresh: false, problem: 'Your session needs to be renewed.' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('Connection status is unavailable');
    expect(html).not.toContain('Loading connection status');
    expect(disabled(html, 'Refresh status')).toBe(false);
  });
});
