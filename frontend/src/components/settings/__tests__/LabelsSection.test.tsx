import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import type { Label } from '@/components/label-types';

vi.mock('@/components/ui/toast-store', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
    loading: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    isAdmin: true,
    can: () => true,
  }),
}));

vi.mock('@/hooks/useMuteRuleActions', () => ({
  useCanMuteNotifications: () => false,
}));

vi.mock('@/components/CapabilityGate', () => ({
  CapabilityGate: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../MastheadStatsContext', () => ({
  useMastheadStats: () => {},
}));

import { toast } from '@/components/ui/toast-store';
import { LabelsSection } from '../LabelsSection';

const mockedToast = toast as unknown as {
  error: ReturnType<typeof vi.fn>;
  success: ReturnType<typeof vi.fn>;
};

const SAMPLE_LABELS: Label[] = [
  { id: 1, node_id: 0, name: 'Production', color: 'teal' },
  { id: 2, node_id: 0, name: 'Staging', color: 'blue' },
];

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
    ...init,
  });
}

function getEndpoint(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  return raw.replace(/^\/api/, '');
}

describe('LabelsSection', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockedToast.error.mockReset();
    mockedToast.success.mockReset();
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('load-error feedback', () => {
    it('surfaces 403 error message and avoids misleading empty state when both endpoints return 403', async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse({ error: 'Permission denied.' }, { status: 403 }),
      );

      render(<LabelsSection />);

      await screen.findByText(/could not load labels/i);
      expect(screen.getByText(/permission denied\./i)).toBeInTheDocument();
      expect(screen.queryByText(/no labels yet/i)).not.toBeInTheDocument();
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to load labels: Permission denied.');
    });

    it('falls back safely when 403 returns a malformed body', async () => {
      fetchMock.mockImplementation(async () =>
        new Response('<html>Forbidden</html>', { status: 403, headers: { 'Content-Type': 'text/html' } }),
      );

      render(<LabelsSection />);

      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      expect(mockedToast.error).toHaveBeenCalledWith('You do not have permission to view labels.');
      expect(mockedToast.error.mock.calls[0][0]).not.toContain('<html>');
    });

    it('surfaces bounded string error on 500 and rejects malformed, stack-trace, and token payloads', async () => {
      const longError = 'Server busy '.repeat(30);
      fetchMock.mockImplementation(async () =>
        jsonResponse({ error: longError }, { status: 500 }),
      );

      const { unmount } = render(<LabelsSection />);
      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      const boundedMsg = mockedToast.error.mock.calls[0][0] as string;
      expect(boundedMsg.length).toBeLessThanOrEqual(190);
      expect(boundedMsg).toContain('...');
      unmount();

      mockedToast.error.mockReset();
      fetchMock.mockImplementation(async () =>
        jsonResponse({ error: 'Error: crash\n    at handler (/srv/app.js:12:5)' }, { status: 500 }),
      );
      const r2 = render(<LabelsSection />);
      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to load labels.');
      expect(mockedToast.error.mock.calls[0][0]).not.toContain('/srv/app.js');
      r2.unmount();

      mockedToast.error.mockReset();
      fetchMock.mockImplementation(async () =>
        jsonResponse({ error: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret' }, { status: 500 }),
      );
      const r3 = render(<LabelsSection />);
      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to load labels.');
      expect(mockedToast.error.mock.calls[0][0]).not.toContain('eyJhbGci');
      r3.unmount();

      mockedToast.error.mockReset();
      fetchMock.mockImplementation(async () =>
        jsonResponse({ error: { nested: 'raw object' } }, { status: 500 }),
      );
      render(<LabelsSection />);
      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to load labels.');
    });

    it('handles local 401 with a safe auth message while preserving global logout event', async () => {
      const onUnauthorized = vi.fn();
      window.addEventListener('sencho-unauthorized', onUnauthorized);

      fetchMock.mockImplementation(async () =>
        jsonResponse({ error: 'Invalid session token: secret-abc' }, { status: 401 }),
      );

      try {
        render(<LabelsSection />);

        await screen.findByText(/could not load labels/i);
        expect(onUnauthorized).toHaveBeenCalled();
        expect(mockedToast.error).toHaveBeenCalledTimes(1);
        expect(mockedToast.error).toHaveBeenCalledWith('Session expired. Please sign in again.');
        expect(mockedToast.error.mock.calls[0][0]).not.toContain('secret-abc');
      } finally {
        window.removeEventListener('sencho-unauthorized', onUnauthorized);
      }
    });

    it('handles proxied 401 with a safe node auth message without triggering local logout', async () => {
      const onUnauthorized = vi.fn();
      window.addEventListener('sencho-unauthorized', onUnauthorized);

      fetchMock.mockImplementation(async () =>
        jsonResponse(
          { error: 'Remote token invalid' },
          { status: 401, headers: { 'x-sencho-proxy': '1' } },
        ),
      );

      try {
        render(<LabelsSection />);

        await screen.findByText(/could not load labels/i);
        expect(onUnauthorized).not.toHaveBeenCalled();
        expect(mockedToast.error).toHaveBeenCalledTimes(1);
        expect(mockedToast.error).toHaveBeenCalledWith('Authentication failed for this node.');
      } finally {
        window.removeEventListener('sencho-unauthorized', onUnauthorized);
      }
    });

    it('handles network transport rejection with safe fallback and never leaks internal details', async () => {
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch: ECONNREFUSED 10.0.0.5:1852'));

      render(<LabelsSection />);

      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to load labels.');
      expect(mockedToast.error.mock.calls[0][0]).not.toContain('ECONNREFUSED');
      expect(mockedToast.error.mock.calls[0][0]).not.toContain('10.0.0.5');
    });

    it('keeps loaded labels when only /labels/assignments fails and indicates counts failed', async () => {
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const endpoint = getEndpoint(input);
        if (endpoint === '/labels') {
          return jsonResponse(SAMPLE_LABELS);
        }
        return jsonResponse({ error: 'Failed to fetch label assignments' }, { status: 500 });
      });

      render(<LabelsSection />);

      await screen.findByText('Production');
      expect(screen.getByText('Staging')).toBeInTheDocument();
      expect(screen.getByText(/could not load stack counts/i)).toBeInTheDocument();
      expect(screen.getAllByText('Count unavailable')).toHaveLength(2);
      expect(screen.queryByText(/0 stacks/i)).not.toBeInTheDocument();
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to fetch label assignments');
    });

    it('shows load error instead of empty state when only /labels fails and allows retry recovery', async () => {
      let labelsFail = true;
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const endpoint = getEndpoint(input);
        if (endpoint === '/labels') {
          if (labelsFail) {
            return jsonResponse({ error: 'Failed to list labels' }, { status: 500 });
          }
          return jsonResponse(SAMPLE_LABELS);
        }
        return jsonResponse({ web: [SAMPLE_LABELS[0]] });
      });

      render(<LabelsSection />);

      await screen.findByText(/could not load labels/i);
      expect(screen.queryByText(/no labels yet/i)).not.toBeInTheDocument();
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to list labels');

      labelsFail = false;
      fireEvent.click(screen.getByRole('button', { name: /retry/i }));

      await screen.findByText('Production');
      expect(screen.getByText('1 stack')).toBeInTheDocument();
      expect(screen.queryByText(/could not load labels/i)).not.toBeInTheDocument();
    });

    it('handles malformed 200 response bodies safely without crashing', async () => {
      fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
        const endpoint = getEndpoint(input);
        if (endpoint === '/labels') {
          return jsonResponse({ unexpected: true });
        }
        return jsonResponse(['not-a-map']);
      });

      render(<LabelsSection />);

      await screen.findByText(/could not load labels/i);
      expect(mockedToast.error).toHaveBeenCalledTimes(1);
      expect(mockedToast.error).toHaveBeenCalledWith('Failed to load labels.');
    });
  });

  describe('label name pre-validation', () => {
    beforeEach(() => {
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const endpoint = getEndpoint(input);
        if (endpoint === '/labels' && (!init?.method || init.method === 'GET')) {
          return jsonResponse(SAMPLE_LABELS);
        }
        if (endpoint === '/labels/assignments') {
          return jsonResponse({ web: [SAMPLE_LABELS[0]] });
        }
        if (endpoint === '/labels' && init?.method === 'POST') {
          return jsonResponse({ id: 3, node_id: 0, name: 'ops-1', color: 'teal' }, { status: 201 });
        }
        if (endpoint === '/labels/1' && init?.method === 'PUT') {
          return jsonResponse({ id: 1, node_id: 0, name: 'Prod 2', color: 'teal' }, { status: 200 });
        }
        return jsonResponse({});
      });
    });

    function postCalls() {
      return fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
    }

    function putCalls() {
      return fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    }

    it('blocks invalid and empty names on both Create button and Enter, with aria-describedby hint', async () => {
      const user = userEvent.setup();
      render(<LabelsSection />);
      await screen.findByText('Production');

      await user.click(screen.getByRole('button', { name: /new label/i }));
      const input = await screen.findByPlaceholderText('Label name');
      const createBtn = screen.getByRole('button', { name: /^create$/i });

      const hintId = input.getAttribute('aria-describedby');
      expect(hintId).toBeTruthy();
      expect(document.getElementById(hintId!)).toHaveTextContent(/letters, numbers, spaces, and hyphens/i);
      expect(createBtn).toBeDisabled();
      expect(input).toHaveAttribute('aria-invalid', 'false');

      // Whitespace-only remains disabled and Enter does not submit.
      fireEvent.change(input, { target: { value: '   ' } });
      expect(createBtn).toBeDisabled();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(postCalls()).toHaveLength(0);

      // Disallowed character shows inline error, sets aria-invalid, disables button, and blocks Enter.
      fireEvent.change(input, { target: { value: 'prod_1' } });
      expect(createBtn).toBeDisabled();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(document.getElementById(hintId!)).toHaveTextContent(/only letters, numbers, spaces, and hyphens/i);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(postCalls()).toHaveLength(0);

      // Overlong trimmed value (> 30 chars) is also rejected client-side.
      fireEvent.change(input, { target: { value: 'a'.repeat(31) } });
      expect(createBtn).toBeDisabled();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(document.getElementById(hintId!)).toHaveTextContent(/30 characters or fewer/i);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(postCalls()).toHaveLength(0);

      // Valid trimmed value enables Create and submits trimmed name on Enter.
      fireEvent.change(input, { target: { value: '  ops-1  ' } });
      expect(createBtn).toBeEnabled();
      expect(input).toHaveAttribute('aria-invalid', 'false');
      fireEvent.keyDown(input, { key: 'Enter' });

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      expect(JSON.parse(postCalls()[0][1].body as string)).toEqual({ name: 'ops-1', color: 'teal' });
    });

    it('submits valid trimmed name on Create button click', async () => {
      const user = userEvent.setup();
      render(<LabelsSection />);
      await screen.findByText('Production');

      await user.click(screen.getByRole('button', { name: /new label/i }));
      const input = await screen.findByPlaceholderText('Label name');
      fireEvent.change(input, { target: { value: '  Backend API-2  ' } });

      const createBtn = screen.getByRole('button', { name: /^create$/i });
      expect(createBtn).toBeEnabled();
      await user.click(createBtn);

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      expect(JSON.parse(postCalls()[0][1].body as string)).toEqual({ name: 'Backend API-2', color: 'teal' });
    });

    it('enforces validation in Edit modal for both Save button and Enter', async () => {
      const user = userEvent.setup();
      render(<LabelsSection />);
      await screen.findByText('Production');

      await user.click(screen.getByRole('button', { name: /edit label production/i }));
      const input = await screen.findByPlaceholderText('Label name');
      const saveBtn = screen.getByRole('button', { name: /^save$/i });

      fireEvent.change(input, { target: { value: 'Prod/Invalid' } });
      expect(saveBtn).toBeDisabled();
      expect(input).toHaveAttribute('aria-invalid', 'true');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(putCalls()).toHaveLength(0);

      fireEvent.change(input, { target: { value: '  Prod 2  ' } });
      expect(saveBtn).toBeEnabled();
      await user.click(saveBtn);

      await waitFor(() => expect(putCalls()).toHaveLength(1));
      expect(JSON.parse(putCalls()[0][1].body as string)).toEqual({ name: 'Prod 2', color: 'teal' });
    });

    it('keeps server validation authoritative when POST returns an API error', async () => {
      const user = userEvent.setup();
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const endpoint = getEndpoint(input);
        if (endpoint === '/labels' && (!init?.method || init.method === 'GET')) {
          return jsonResponse(SAMPLE_LABELS);
        }
        if (endpoint === '/labels/assignments') {
          return jsonResponse({});
        }
        if (endpoint === '/labels' && init?.method === 'POST') {
          return jsonResponse({ error: 'A label with that name already exists' }, { status: 409 });
        }
        return jsonResponse({});
      });

      render(<LabelsSection />);
      await screen.findByText('Production');

      await user.click(screen.getByRole('button', { name: /new label/i }));
      const input = await screen.findByPlaceholderText('Label name');
      fireEvent.change(input, { target: { value: 'Production' } });
      await user.click(screen.getByRole('button', { name: /^create$/i }));

      await waitFor(() => {
        expect(mockedToast.error).toHaveBeenCalledWith('A label with that name already exists');
      });
      // Modal stays open so the user can adjust the name.
      expect(screen.getByPlaceholderText('Label name')).toBeInTheDocument();
    });
  });
});
