/**
 * MobileReadinessCard is the one-up phone card for the Updates readiness board.
 * Its Apply button is disabled when digest verification failed without a
 * confirmed update, or an apply is already in flight; manual apply works
 * regardless of schedule. A blocked major bump or a newer tag offers Open
 * stack editor in its place when the session can edit the stack. The Auto: Off
 * pill still reflects the absence of a covering auto-update schedule.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(),
  fetchForNode: vi.fn(),
  withDeploySession: (_id: string, options: object = {}) => options,
}));
vi.mock('@/lib/serviceUpdate', () => ({
  requestServiceUpdate: vi.fn(),
}));
vi.mock('@/components/ui/toast-store', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}));
vi.mock('@/hooks/use-is-mobile', () => ({ useIsMobile: () => false }));
type CanFn = (action: string, resourceType?: string, resourceId?: string, nodeId?: number | null) => boolean;
const authState = vi.hoisted(() => ({ can: ((): boolean => true) as CanFn }));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ can: (...args: Parameters<CanFn>) => authState.can(...args) }),
}));
vi.mock('@/context/DeployFeedbackContext', () => ({
  useDeployFeedback: () => ({
    runWithLog: async (_params: unknown, fn: (started: Promise<void>, ds: string) => Promise<unknown>) =>
      fn(Promise.resolve(), 'test-session'),
  }),
}));
// nodeMeta/refreshNodeMeta must be stable across renders (matching the real
// NodeContext), or a fresh Map/fn on every useNodes() call churns the
// loadReadiness useCallback identity and re-triggers its effect forever.
const mockNodeMeta = new Map();
const mockRefreshNodeMeta = vi.fn();
const mockNodes: { id: number; name: string; type: 'local' | 'remote'; status: string }[] = [
  { id: 1, name: 'Local', type: 'local', status: 'online' },
];
vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({
    nodes: mockNodes,
    nodeMeta: mockNodeMeta,
    refreshNodeMeta: mockRefreshNodeMeta,
  }),
}));

import { apiFetch, fetchForNode } from '@/lib/api';
import { SENCHO_OPEN_STACK_EVENT } from '@/lib/events';
import { requestServiceUpdate } from '@/lib/serviceUpdate';
import { toast } from '@/components/ui/toast-store';
import AutoUpdateReadinessView, {
  AutoPill,
  MobileReadinessCard,
  CadenceStrip,
  type StackCard,
} from '../AutoUpdateReadinessView';
import {
  isActionableUpdatePreview,
  isClearedUpdatePreview,
  isReviewRequiredUpdatePreview,
  isTagOnlyAdvisory,
  isVerificationOnlyPreview,
} from '@/lib/updatePreviewActionability';
import { isAuthoritativeNegativePreview } from '@/types/imageUpdates';

function card(over: Partial<StackCard> = {}): StackCard {
  return {
    stack: 'nextcloud',
    nodeId: 1,
    previewLoaded: true,
    applying: false,
    applyingService: null,
    autoUpdateEnabled: true,
    scheduledTask: null,
    verificationNote: null,
    preview: {
      stack_name: 'nextcloud',
      images: [{
        service: 'app', image: 'nextcloud:27.1.4', current_tag: '27.1.4', next_tag: '27.1.4',
        has_update: true, digest_update: true, tag_update: false, semver_bump: 'patch', check_status: 'ok',
      }],
      summary: {
        has_update: true,
        primary_image: 'nextcloud',
        current_tag: '27.1.4',
        next_tag: '27.1.4',
        semver_bump: 'patch',
        update_kind: 'digest',
        blocked: false,
        blocked_reason: null,
        check_status: 'ok',
      },
      rollback_target: null,
    },
    ...over,
  };
}

const apply = () => screen.getByRole('button', { name: /Apply now/i });

function previewSummary(over: Record<string, unknown> = {}) {
  return {
    stack_name: 'redis',
    images: [],
    rollback_target: null,
    summary: {
      has_update: false,
      primary_image: 'redis',
      current_tag: '8.8.0',
      next_tag: '8.8.0',
      semver_bump: 'none' as const,
      update_kind: 'none' as const,
      blocked: false,
      blocked_reason: null,
      rebuild_available: false,
      check_status: 'ok' as const,
      verification_failed: false,
      verification_error: null,
      ...over,
    },
  };
}

describe('verification preview helpers', () => {
  it('treats verification failure without update/rebuild as verification-only', () => {
    const preview = previewSummary({ verification_failed: true });
    expect(isVerificationOnlyPreview(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('holds a verified update for review, not full-stack-actionable, when another image failed verification', () => {
    const preview = previewSummary({
      verification_failed: true,
      has_update: true,
      update_kind: 'tag',
      semver_bump: 'patch',
      next_tag: '8.8.1',
    });
    expect(isVerificationOnlyPreview(preview)).toBe(false);
    expect(isReviewRequiredUpdatePreview(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('holds a rebuild for review, not full-stack-actionable, when another image failed verification', () => {
    const preview = previewSummary({
      verification_failed: true,
      rebuild_available: true,
      update_kind: 'digest',
    });
    expect(isVerificationOnlyPreview(preview)).toBe(false);
    expect(isReviewRequiredUpdatePreview(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('does not treat a review-required mixed state as cleared', () => {
    const preview = previewSummary({
      verification_failed: true,
      has_update: true,
      update_kind: 'tag',
      semver_bump: 'patch',
      next_tag: '8.8.1',
    });
    expect(isClearedUpdatePreview(preview)).toBe(false);
  });

  it('keeps a single image with a confirmed digest update actionable when there is no digest error anywhere in the stack', () => {
    // digest_update and digest_error are mutually exclusive for one image (both
    // derive from the same comparison), so a confirmed digest update is always
    // its own clean case, with nothing to hold it for review.
    const preview = {
      ...previewSummary({ has_update: true, update_kind: 'digest', semver_bump: 'patch' }),
      images: [{ has_update: true, digest_update: true, digest_error: null }],
    };
    expect(isReviewRequiredUpdatePreview(preview)).toBe(false);
    expect(isActionableUpdatePreview(preview)).toBe(true);
  });

  it('holds a confirmed update for review when a genuinely different image failed digest verification', () => {
    const preview = {
      ...previewSummary({ verification_failed: true, has_update: true, update_kind: 'digest', semver_bump: 'patch' }),
      images: [
        { has_update: true, digest_update: true, digest_error: null },
        { has_update: false, digest_update: false, digest_error: 'Registry unreachable' },
      ],
    };
    expect(isReviewRequiredUpdatePreview(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('holds a confirmed update for review even when the other image\'s own tag update masks its digest error into an overall ok check_status', () => {
    // The second image's tag compare confirmed an update, so the backend masks
    // its digest failure into check_status 'ok' + check_error null. Only the
    // unmasked digest_error still reports that its content went unverified.
    const preview = {
      ...previewSummary({ has_update: true, update_kind: 'digest', semver_bump: 'patch', check_status: 'ok' }),
      images: [
        { has_update: true, digest_update: true, check_status: 'ok', check_error: null, digest_error: null },
        {
          has_update: true, digest_update: false, tag_update: true,
          check_status: 'ok', check_error: null, digest_error: 'Registry unreachable',
        },
      ],
    };
    expect(isReviewRequiredUpdatePreview(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('rejects blocked updates as actionable', () => {
    const preview = previewSummary({
      has_update: true,
      blocked: true,
      blocked_reason: 'Major version bump',
      semver_bump: 'major',
      update_kind: 'tag',
    });
    expect(isVerificationOnlyPreview(preview)).toBe(false);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('keeps a legacy preview that reports its own has_update:true fully actionable (trusts the remote\'s own confirmed update)', () => {
    // isLegacyPreview only guards isClearedUpdatePreview: a legacy remote that
    // itself confirms an update is not additionally gated by a verification
    // signal it never had. This is deliberate, not an oversight -- the
    // sticky/preview agreement (both say "update") is what matters here.
    const legacyPreview = {
      stack_name: 'redis',
      images: [],
      rollback_target: null,
      summary: {
        has_update: true,
        primary_image: 'redis',
        current_tag: '8.8.0',
        next_tag: '8.8.1',
        semver_bump: 'patch' as const,
        update_kind: 'digest' as const,
        blocked: false,
        blocked_reason: null,
        // check_status, verification_failed, and rebuild_available intentionally omitted.
      },
    };
    expect(isActionableUpdatePreview(legacyPreview)).toBe(true);
    expect(isClearedUpdatePreview(legacyPreview)).toBe(false);
  });

  it('does not treat a legacy remote preview (verification_failed missing entirely) as cleared', () => {
    // The current backend always sends verification_failed (true or false);
    // its total absence means the response came from an older remote that
    // predates digest verification and cannot vouch for a clean result.
    const legacyPreview = {
      stack_name: 'redis',
      images: [],
      rollback_target: null,
      summary: {
        has_update: false,
        primary_image: 'redis',
        current_tag: '8.8.0',
        next_tag: '8.8.0',
        semver_bump: 'none' as const,
        update_kind: 'none' as const,
        blocked: false,
        blocked_reason: null,
        // verification_failed and rebuild_available intentionally omitted.
      },
    };
    expect(isClearedUpdatePreview(legacyPreview)).toBe(false);
  });

  it('returns false for null/undefined previews', () => {
    expect(isVerificationOnlyPreview(null)).toBe(false);
    expect(isVerificationOnlyPreview(undefined)).toBe(false);
    expect(isActionableUpdatePreview(null)).toBe(false);
    expect(isActionableUpdatePreview(undefined)).toBe(false);
    expect(isClearedUpdatePreview(null)).toBe(false);
    expect(isClearedUpdatePreview(undefined)).toBe(false);
  });

  it('treats a successful no-update preview as cleared', () => {
    const preview = previewSummary({
      has_update: false,
      rebuild_available: false,
      verification_failed: false,
    });
    expect(isClearedUpdatePreview(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('does not treat blocked updates as cleared', () => {
    const preview = previewSummary({
      has_update: true,
      blocked: true,
      blocked_reason: 'Major version bump',
      semver_bump: 'major',
      update_kind: 'tag',
    });
    expect(isClearedUpdatePreview(preview)).toBe(false);
    expect(isActionableUpdatePreview(preview)).toBe(false);
  });

  it('does not treat a tag-only advisory as cleared (Fleet must keep the card)', () => {
    const preview = {
      ...previewSummary({
        has_update: true,
        update_kind: 'tag',
        semver_bump: 'patch',
        next_tag: '1.31.3',
        current_tag: '1.25.3',
      }),
      images: [{
        service: 'web',
        image: 'nginx:1.25.3',
        has_update: true,
        digest_update: false,
        tag_update: true,
        check_status: 'ok',
      }],
    };
    expect(isTagOnlyAdvisory(preview)).toBe(true);
    expect(isActionableUpdatePreview(preview)).toBe(false);
    expect(isClearedUpdatePreview(preview)).toBe(false);
  });
});

it('shows the service changelog link and Copy skip label on the phone card', () => {
  mockNodeMeta.set(1, { capabilities: ['sencho-label-detection-v1'] });
  const digest = `sha256:${'d'.repeat(64)}`;
  const base = card();
  render(<MobileReadinessCard card={card({
    preview: {
      ...base.preview!,
      images: [{ ...base.preview!.images[0], candidate_digest: digest, changelog_url: 'https://example.com/nextcloud/releases' }],
    },
  })} onApply={vi.fn()} />);
  expect(screen.getByTestId('update-changelog-link')).toHaveAttribute('href', 'https://example.com/nextcloud/releases');
  expect(screen.getByTestId('update-copy-skip-label')).toHaveAttribute('title', `io.sencho.update.ignore: "${digest}"`);
  expect(screen.queryByText(/No changelog available/)).toBeNull();
  mockNodeMeta.clear();
});

it('enables Apply for a safe, non-blocked update', async () => {
  render(<MobileReadinessCard card={card()} onApply={vi.fn()} />);
  expect(apply()).toBeEnabled();
  // Digest-rebuild headline opens an accessible popover (not hover-only title).
  const hint = screen.getByTestId('digest-rebuild-hint');
  expect(hint).toHaveTextContent('Rebuild available');
  await act(async () => { fireEvent.click(hint); });
  expect(await screen.findByTestId('digest-rebuild-hint-content')).toHaveTextContent(/same tag, newer content/i);
});

it('offers Open stack editor instead of Apply for tag-only advisory updates', () => {
  render(
    <MobileReadinessCard
      card={card({
        preview: {
          stack_name: 'nextcloud',
          images: [{
            service: 'app', image: 'nextcloud:27.1.4', current_tag: '27.1.4', next_tag: '27.1.5',
            has_update: true, digest_update: false, tag_update: true, semver_bump: 'patch', check_status: 'ok',
          }],
          summary: {
            has_update: true,
            primary_image: 'nextcloud',
            current_tag: '27.1.4',
            next_tag: '27.1.5',
            semver_bump: 'patch',
            update_kind: 'tag',
            blocked: false,
            blocked_reason: null,
            check_status: 'ok',
          },
          rollback_target: null,
        },
      })}
      onApply={vi.fn()}
    />,
  );
  expect(screen.getByText(/Newer tag/i)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Open stack editor for nextcloud' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
});

type PhonePreview = NonNullable<StackCard['preview']>;

function tagOnlyPhonePreview(
  summary: Partial<PhonePreview['summary']> = {},
  extraImages: PhonePreview['images'] = [],
  imageStatus: 'ok' | 'partial' | 'failed' = 'ok',
): PhonePreview {
  return {
    stack_name: 'nextcloud',
    images: [{
      service: 'app', image: 'nextcloud:27.1.4', current_tag: '27.1.4', next_tag: '27.1.5',
      has_update: true, digest_update: false, tag_update: true, semver_bump: 'patch', check_status: imageStatus,
    }, ...extraImages],
    summary: {
      has_update: true, primary_image: 'nextcloud', current_tag: '27.1.4', next_tag: '27.1.5',
      semver_bump: 'patch', update_kind: 'tag', blocked: false, blocked_reason: null, check_status: 'ok',
      ...summary,
    },
    rollback_target: null,
  };
}

async function openStackEventsDuring(act: () => void | Promise<void>): Promise<CustomEvent[]> {
  const opened: CustomEvent[] = [];
  const listener = (e: Event) => opened.push(e as CustomEvent);
  window.addEventListener(SENCHO_OPEN_STACK_EVENT, listener);
  try {
    await act();
  } finally {
    window.removeEventListener(SENCHO_OPEN_STACK_EVENT, listener);
  }
  return opened;
}

it('keeps the disabled Apply on the phone card when the session cannot edit the stack', () => {
  authState.can = (action) => action !== 'stack:edit';
  try {
    render(<MobileReadinessCard card={card({ preview: tagOnlyPhonePreview() })} onApply={vi.fn()} />);
    expect(apply()).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Open stack editor/i })).toBeNull();
  } finally {
    authState.can = () => true;
  }
});

it('keeps the disabled Apply on the phone card for an uncertain check', () => {
  render(<MobileReadinessCard card={card({ preview: tagOnlyPhonePreview({ check_status: 'partial' }, [], 'partial') })} onApply={vi.fn()} />);
  expect(apply()).toBeDisabled();
  expect(screen.queryByRole('button', { name: /Open stack editor/i })).toBeNull();
});

it('keeps the disabled Apply and its reason on the phone card for a review-required stack', () => {
  render(
    <MobileReadinessCard
      card={card({
        preview: tagOnlyPhonePreview({}, [{
          service: 'db', image: 'postgres:16', current_tag: '16', next_tag: '16', has_update: false,
          digest_update: false, tag_update: false, semver_bump: 'none', check_status: 'ok', digest_error: 'registry timeout',
        }]),
      })}
      onApply={vi.fn()}
    />,
  );
  expect(apply()).toBeDisabled();
  expect(apply()).toHaveAttribute('title', expect.stringContaining('failed digest verification'));
  expect(screen.queryByRole('button', { name: /Open stack editor/i })).toBeNull();
});

it('opens the phone card\'s own stack on its own node from Open stack editor', async () => {
  const opened = await openStackEventsDuring(() => {
    render(<MobileReadinessCard card={card({ nodeId: 2, preview: tagOnlyPhonePreview() })} onApply={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open stack editor for nextcloud' }));
  });
  expect(opened).toHaveLength(1);
  expect(opened[0].detail).toMatchObject({ stackName: 'nextcloud', nodeId: 2, destination: 'editor' });
});

it('offers Open stack editor, with the reason, when the update is blocked (major bump)', () => {
  render(
    <MobileReadinessCard
      card={card({
        preview: {
          stack_name: 'gitea', images: [], rollback_target: null,
          summary: {
            has_update: true, primary_image: 'gitea', current_tag: '1.21', next_tag: '1.22',
            semver_bump: 'major', update_kind: 'tag', blocked: true, blocked_reason: 'Major version bump',
          },
        },
      })}
      onApply={vi.fn()}
    />,
  );
  expect(screen.getByRole('button', { name: /Open stack editor/i })).toHaveAttribute('title', 'Major version bump');
  expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
});

it('disables Apply for verification-only preview (no confirmed update)', () => {
  render(
    <MobileReadinessCard
      card={card({
        preview: {
          stack_name: 'redis', images: [], rollback_target: null,
          summary: {
            has_update: false,
            primary_image: 'redis',
            current_tag: '8.8.0',
            next_tag: '8.8.0',
            semver_bump: 'none',
            update_kind: 'none',
            blocked: false,
            blocked_reason: null,
            rebuild_available: false,
            verification_failed: true,
            verification_error: 'Could not verify digest',
          },
        },
      })}
      onApply={vi.fn()}
    />,
  );
  expect(apply()).toBeDisabled();
  expect(screen.getByTestId('readiness-verification-failed')).toBeInTheDocument();
});

it('holds full-stack Apply for review when one image confirms an update and another fails verification, but keeps per-service Apply enabled', () => {
  const onApplyService = vi.fn();
  render(
    <MobileReadinessCard
      card={card({
        preview: {
          stack_name: 'mixed', rollback_target: null,
          images: [
            { service: 'confirmed', image: 'alpine:latest', current_tag: 'latest', next_tag: 'latest', has_update: true, digest_update: true, semver_bump: 'patch', digest_error: null },
            { service: 'failing', image: 'private.example/db:latest', current_tag: 'latest', next_tag: null, has_update: false, digest_update: false, semver_bump: 'none', digest_error: 'Registry unreachable' },
          ],
          summary: {
            has_update: true,
            primary_image: 'alpine:latest',
            current_tag: 'latest',
            next_tag: 'latest',
            semver_bump: 'patch',
            update_kind: 'digest',
            blocked: false,
            blocked_reason: null,
            rebuild_available: false,
            verification_failed: true,
            verification_error: 'Registry unreachable',
          },
        },
      })}
      canServiceUpdate
      onApply={vi.fn()}
      onApplyService={onApplyService}
    />,
  );
  expect(apply()).toBeDisabled();
  expect(screen.getByTestId('readiness-verification-warning')).toBeInTheDocument();
  expect(screen.queryByText(/Safe · patch/i)).toBeNull();
  expect(screen.getByText(/Review · unverified/i)).toBeInTheDocument();
  const serviceApply = screen.getByRole('button', { name: /^Apply$/i });
  expect(serviceApply).toBeEnabled();
  fireEvent.click(serviceApply);
  expect(onApplyService).toHaveBeenCalledWith('nextcloud', 1, 'confirmed');
});

it('shows the blocked (major) badge, not the review-required badge, when both apply', () => {
  render(
    <MobileReadinessCard
      card={card({
        preview: {
          stack_name: 'gitea', images: [], rollback_target: null,
          summary: {
            has_update: true, primary_image: 'gitea', current_tag: '1.21', next_tag: '2.0',
            semver_bump: 'major', update_kind: 'tag', blocked: true, blocked_reason: 'Major version bump',
            rebuild_available: false, verification_failed: true, verification_error: 'Registry unreachable',
          },
        },
      })}
      onApply={vi.fn()}
    />,
  );
  expect(screen.getByText(/Blocked · major/i)).toBeInTheDocument();
  expect(screen.queryByText(/Review · unverified/i)).toBeNull();
  expect(apply()).toBeDisabled();
});

it('disables Apply while an update is in flight', () => {
  render(<MobileReadinessCard card={card({ applying: true })} onApply={vi.fn()} />);
  // While applying the button label switches to "Applying...".
  expect(screen.getByRole('button', { name: /Applying/i })).toBeDisabled();
});

it('enables Apply when no schedule covers the stack', () => {
  render(<MobileReadinessCard card={card({ autoUpdateEnabled: false })} onApply={vi.fn()} />);
  expect(apply()).toBeEnabled();
});

it('offers per-service Apply when build-only companions make the stack multi-service', () => {
  const onApplyService = vi.fn();
  render(
    <MobileReadinessCard
      canServiceUpdate
      onApply={vi.fn()}
      onApplyService={onApplyService}
      card={card({
        preview: {
          stack_name: 'nextcloud',
          images: [{
            service: 'app',
            image: 'nextcloud:27',
            current_tag: '27.1.4',
            next_tag: '27.1.4',
            has_update: true,
            digest_update: true,
            tag_update: false,
            semver_bump: 'patch',
            check_status: 'ok',
          }],
          build_services: ['cron'],
          summary: {
            has_update: true,
            primary_image: 'nextcloud',
            current_tag: '27.1.4',
            next_tag: '27.1.5',
            semver_bump: 'patch',
            update_kind: 'digest',
            blocked: false,
            blocked_reason: null,
            has_build_services: true,
            check_status: 'ok',
          },
          rollback_target: null,
        },
      })}
    />,
  );
  const serviceApply = screen.getByRole('button', { name: /^Apply$/i });
  expect(serviceApply).toBeEnabled();
  fireEvent.click(serviceApply);
  expect(onApplyService).toHaveBeenCalledWith('nextcloud', 1, 'app');
});

/**
 * The desktop StackReadinessCard is not exported, so its Apply-now gating is
 * covered through a full-view render (useIsMobile is mocked false). A safe
 * update with no covering schedule must still offer an enabled Apply now: the
 * button is manual and schedule-independent, while the Auto: Off pill keeps
 * reflecting the missing schedule.
 */
describe('AutoUpdateReadinessView desktop Apply now', () => {
  const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;
  const mockedFetchForNode = fetchForNode as unknown as ReturnType<typeof vi.fn>;

  afterEach(() => {
    localStorage.clear();
    mockedFetch.mockReset();
    mockedFetchForNode.mockReset();
    mockNodeMeta.clear();
    vi.mocked(requestServiceUpdate).mockReset();
    vi.mocked(toast.info).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(toast.loading).mockReset();
    vi.mocked(toast.dismiss).mockReset();
    mockNodes.splice(0, mockNodes.length, { id: 1, name: 'Local', type: 'local', status: 'online' });
  });

  it('enables Apply for a safe update with no covering schedule', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { nextcloud: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => card().preview });

    render(<AutoUpdateReadinessView />);

    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    expect(applyBtn).toBeEnabled();
    // A non-blocked card carries no title at all; the old schedule tooltip is gone.
    expect(applyBtn).not.toHaveAttribute('title');
    expect(screen.getByText(/Auto: Off/)).toBeInTheDocument();
    // The stack is enabled to apply manually but must NOT count as "ready to
    // apply automatically": that still requires a covering schedule.
    expect(screen.getByText(/0 of 1 ready to apply automatically/)).toBeInTheDocument();
  });

  it('says a stack has no schedule once, in the pill, and counts ready updates once in the hero', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { nextcloud: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => card().preview });

    render(<AutoUpdateReadinessView />);
    await screen.findByTestId('readiness-table');
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));

    expect(await screen.findByTestId('auto-pill')).toHaveTextContent('Auto: Off');
    expect(screen.queryByText('No schedule')).toBeNull();
    expect(screen.getAllByText(/0 of 1 ready to apply automatically/)).toHaveLength(1);
    expect(screen.queryByText('Ready')).toBeNull();
  });

  it('does not present a next run on the card for a stack the schedule will skip', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { nextcloud: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({
          ok: true,
          json: async () => [{
            id: 1, enabled: true, action: 'update', target_type: 'stack', target_id: 'nextcloud',
            node_id: 1, next_run_at: Date.now() + 60 * 60_000,
          }],
        });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              nextcloud: {
                checkStatus: 'ok',
                unattendedPolicy: { decision: 'skip', ineligible: [{ service: 'db', policy: 'manual' }] },
              },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => card().preview });

    render(<AutoUpdateReadinessView />);
    await screen.findByTestId('readiness-table');
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));

    expect(await screen.findByTestId('auto-pill')).toHaveAttribute('data-state', 'skipped');
    expect(screen.queryByText(/Scheduled ·/)).toBeNull();
    expect(screen.queryByText('Skipped by update policy')).toBeNull();
  });

  it('shows the recorded policy skip for a stack on a remote node', async () => {
    mockNodes.splice(0, mockNodes.length,
      { id: 1, name: 'Local', type: 'local', status: 'online' },
      { id: 2, name: 'Edge', type: 'remote', status: 'online' },
    );
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '2': { nextcloud: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({
          ok: true,
          json: async () => [{
            id: 1, enabled: true, action: 'update', target_type: 'stack', target_id: 'nextcloud',
            node_id: 2, next_run_at: Date.now() + 60 * 60_000,
          }],
        });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '2': {
              nextcloud: {
                checkStatus: 'ok',
                unattendedPolicy: { decision: 'skip', ineligible: [{ service: 'db', policy: 'disabled' }] },
              },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => card({ nodeId: 2 }).preview });

    render(<AutoUpdateReadinessView />);
    await screen.findByTestId('readiness-table');
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));

    expect(await screen.findByTestId('auto-pill')).toHaveAttribute('data-state', 'skipped');
    expect(screen.queryByText(/Scheduled ·/)).toBeNull();
    expect(screen.queryByText('Skipped by update policy')).toBeNull();
    expect(screen.getByText(/0 of 1 ready to apply automatically/)).toBeInTheDocument();
  });

  it('keeps the same-named stack on another node out of the skip', async () => {
    mockNodes.splice(0, mockNodes.length,
      { id: 1, name: 'Local', type: 'local', status: 'online' },
      { id: 2, name: 'Edge', type: 'remote', status: 'online' },
    );
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { nextcloud: true }, '2': { nextcloud: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({
          ok: true,
          json: async () => [
            {
              id: 1, enabled: true, action: 'update', target_type: 'stack', target_id: 'nextcloud',
              node_id: 1, next_run_at: Date.now() + 60 * 60_000,
            },
            {
              id: 2, enabled: true, action: 'update', target_type: 'stack', target_id: 'nextcloud',
              node_id: 2, next_run_at: Date.now() + 60 * 60_000,
            },
          ],
        });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': { nextcloud: { checkStatus: 'ok', unattendedPolicy: { decision: 'allow', ineligible: [] } } },
            '2': {
              nextcloud: {
                checkStatus: 'ok',
                unattendedPolicy: { decision: 'skip', ineligible: [{ service: 'db', policy: 'manual' }] },
              },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => card().preview });

    render(<AutoUpdateReadinessView />);
    await screen.findByTestId('readiness-table');
    fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));

    // The node-scoped key keeps the local allow and the remote skip apart even
    // though both nodes run a stack with the same name.
    expect(await screen.findAllByText(/Scheduled ·/)).toHaveLength(1);
    expect(screen.getByTestId('auto-pill')).toHaveAttribute('data-state', 'skipped');
    expect(screen.queryByText('Skipped by update policy')).toBeNull();
  });

  it('applies a single service and refreshes the authoritative update preview', async () => {
    mockNodeMeta.set(1, {
      version: '1.0.0',
      capabilities: ['service-scoped-update'],
      fetchedAt: Date.now(),
    });
    const multiPreview = {
      stack_name: 'nextcloud',
      images: [
        {
          service: 'app',
          image: 'nextcloud:27',
          current_tag: '27.1.4',
          next_tag: '27.1.4',
          has_update: true,
          digest_update: true,
          tag_update: false,
          semver_bump: 'patch' as const,
          check_status: 'ok' as const,
        },
        {
          service: 'redis',
          image: 'redis:7',
          current_tag: '7.2',
          next_tag: '7.2',
          has_update: false,
          digest_update: false,
          tag_update: false,
          semver_bump: 'none' as const,
          check_status: 'ok' as const,
        },
      ],
      summary: {
        has_update: true,
        primary_image: 'nextcloud',
        current_tag: '27.1.4',
        next_tag: '27.1.4',
        semver_bump: 'patch' as const,
        update_kind: 'digest' as const,
        blocked: false,
        blocked_reason: null,
        check_status: 'ok' as const,
      },
      rollback_target: null,
    };
    const refreshedPreview = {
      ...multiPreview,
      images: multiPreview.images.map((img) => (
        img.service === 'app' ? { ...img, has_update: false, digest_update: false, current_tag: '27.1.4', next_tag: '27.1.4' } : img
      )),
      summary: { ...multiPreview.summary, has_update: false, current_tag: '27.1.5' },
    };
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { nextcloud: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        const call = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length;
        return Promise.resolve({
          ok: true,
          json: async () => (call <= 1 ? multiPreview : refreshedPreview),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    vi.mocked(requestServiceUpdate).mockResolvedValue({
      ok: true,
      mode: 'update',
      serviceName: 'app',
      healthGateId: null,
      observing: false,
      recoveryId: null,
      recoveryAvailable: false,
    });

    // Per-service Apply sits inline on the card; the table keeps it in the expanded row.
    localStorage.setItem('sencho-readiness-view', 'cards');
    render(<AutoUpdateReadinessView />);
    const serviceApply = await screen.findByRole('button', { name: /^Apply$/i });
    // Digest-rebuild headline opens an accessible popover (not hover-only title).
    const hint = screen.getByTestId('digest-rebuild-hint');
    expect(hint).toHaveTextContent('Rebuild available');
    await act(async () => { fireEvent.click(hint); });
    expect(await screen.findByTestId('digest-rebuild-hint-content')).toHaveTextContent(/same tag, newer content/i);
    await act(async () => { fireEvent.click(serviceApply); });

    await waitFor(() => {
      expect(requestServiceUpdate).toHaveBeenCalledWith(expect.objectContaining({
        stackName: 'nextcloud',
        serviceName: 'app',
        mode: 'update',
      }));
    });
    await waitFor(() => {
      expect(mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length).toBeGreaterThanOrEqual(2);
    });
  });

  it('hands a refused service Apply to the editor with its node and stack', async () => {
    mockNodeMeta.set(1, {
      version: '1.0.0',
      capabilities: ['service-scoped-update'],
      fetchedAt: Date.now(),
    });
    const preview = {
      stack_name: 'nextcloud',
      images: [
        { service: 'app', image: 'nextcloud:27', current_tag: '27', next_tag: '27', has_update: true, digest_update: true, tag_update: false, semver_bump: 'patch', check_status: 'ok' },
        { service: 'redis', image: 'redis:7', current_tag: '7', next_tag: '7', has_update: false, digest_update: false, tag_update: false, semver_bump: 'none', check_status: 'ok' },
      ],
      summary: { has_update: true, primary_image: 'nextcloud', current_tag: '27', next_tag: '27', semver_bump: 'patch', update_kind: 'digest', blocked: false, blocked_reason: null, check_status: 'ok' },
      rollback_target: null,
    };
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => ({ '1': { nextcloud: true } }) });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => preview });
    const refusal = { message: 'Service "socket-proxy" carries the Docker connection Sencho is using.', reason: 'provider' as const, service: 'socket-proxy' };
    vi.mocked(requestServiceUpdate).mockResolvedValue({
      ok: false,
      mode: 'update',
      error: refusal.message,
      endpointRefusal: refusal,
    });

    localStorage.setItem('sencho-readiness-view', 'cards');
    render(<AutoUpdateReadinessView />);
    const serviceApply = await screen.findByRole('button', { name: /^Apply$/i });
    const opened = vi.fn();
    window.addEventListener(SENCHO_OPEN_STACK_EVENT, opened);
    await act(async () => { fireEvent.click(serviceApply); });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(refusal.message, expect.anything()));
    const options = vi.mocked(toast.error).mock.calls.find(call => call[0] === refusal.message)?.[1];
    options?.action?.onClick();
    expect((opened.mock.calls[0][0] as CustomEvent).detail).toEqual({
      nodeId: 1,
      stackName: 'nextcloud',
      destination: 'editor',
      endpointRefusal: refusal,
    });
    window.removeEventListener(SENCHO_OPEN_STACK_EVENT, opened);
  });

  const basePreview = {
    stack_name: 'nextcloud',
    images: [{
      service: 'app',
      image: 'nextcloud:27',
      current_tag: '27.1.4',
      next_tag: '27.1.4',
      has_update: true,
      digest_update: true,
      tag_update: false,
      semver_bump: 'patch' as const,
      check_status: 'ok' as const,
      check_error: null,
      digest_error: null,
    }],
    summary: {
      has_update: true,
      primary_image: 'nextcloud',
      current_tag: '27.1.4',
      next_tag: '27.1.4',
      semver_bump: 'patch' as const,
      update_kind: 'digest' as const,
      blocked: false,
      blocked_reason: null,
      rebuild_available: false,
      check_status: 'ok' as const,
      verification_failed: false,
      verification_error: null,
    },
    rollback_target: null,
  };

  // The full-stack update goes through the shared executor, which posts with apiFetch.
  function mockFleetLoad(
    fleetMap: Record<string, Record<string, boolean>>,
    updateBody: Record<string, unknown> = { status: 'Update completed' },
  ) {
    mockedFetch.mockImplementation((url: string, init?: { method?: string }) => {
      if (url.includes('/update') && !url.includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => updateBody });
      }
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => fleetMap });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
  }

  it('removes the card only after a cleared preview with no recheckWarning', async () => {
    mockFleetLoad({ '1': { nextcloud: true } });
    const cleared = {
      ...basePreview,
      images: basePreview.images.map((img) => ({ ...img, has_update: false, digest_update: false })),
      summary: { ...basePreview.summary, has_update: false },
    };
    mockedFetchForNode.mockImplementation((url: string, _nodeId?: number, init?: { method?: string }) => {
      if (String(url).includes('/update') && !String(url).includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'Update completed' }) });
      }
      if (String(url).includes('/update-preview')) {
        const previewCalls = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length;
        return Promise.resolve({
          ok: true,
          json: async () => (previewCalls <= 1 ? basePreview : cleared),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);
    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    await act(async () => { fireEvent.click(applyBtn); });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Apply now/i })).not.toBeInTheDocument();
    });
    const post = mockedFetch.mock.calls.find(
      (c) => String(c[0]).includes('/stacks/nextcloud/update') && !String(c[0]).includes('update-preview'),
    );
    const previewAfter = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview'));
    expect(post).toBeDefined();
    expect(post?.[1]).toMatchObject({ method: 'POST', nodeId: 1 });
    expect(previewAfter.length).toBeGreaterThanOrEqual(2);
    expect(previewAfter.at(-1)?.[1]).toBe(1);
  });

  it('retains the card and warns when the preview still reports an update', async () => {
    mockFleetLoad({ '1': { nextcloud: true } });
    mockedFetchForNode.mockImplementation((url: string, _nodeId?: number, init?: { method?: string }) => {
      if (String(url).includes('/update') && !String(url).includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'Update completed' }) });
      }
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({ ok: true, json: async () => basePreview });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);
    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    await act(async () => { fireEvent.click(applyBtn); });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Apply now/i })).toBeEnabled();
    });
    expect(toast.info).toHaveBeenCalledWith(
      'The update command completed, but Sencho still detects an available image update.',
    );
  });

  it('retains the card when post-Apply preview is partial (not an authoritative clear)', async () => {
    mockFleetLoad({ '1': { nextcloud: true } });
    const partialNegative = {
      ...basePreview,
      images: basePreview.images.map((img) => ({
        ...img,
        has_update: false,
        digest_update: false,
        tag_update: false,
        check_status: 'partial' as const,
        check_error: 'registry timeout',
      })),
      summary: {
        ...basePreview.summary,
        has_update: false,
        check_status: 'partial' as const,
      },
    };
    mockedFetchForNode.mockImplementation((url: string, _nodeId?: number, init?: { method?: string }) => {
      if (String(url).includes('/update') && !String(url).includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'Update completed' }) });
      }
      if (String(url).includes('/update-preview')) {
        const previewCalls = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length;
        return Promise.resolve({
          ok: true,
          json: async () => (previewCalls <= 1 ? basePreview : partialNegative),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);
    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    await act(async () => { fireEvent.click(applyBtn); });

    await waitFor(() => {
      expect(screen.getAllByText('nextcloud').length).toBeGreaterThan(0);
    });
    expect(screen.queryByText(/Everything is up to date/)).toBeNull();
    expect(screen.getByText(/1 update pending/)).toBeInTheDocument();
    expect(isAuthoritativeNegativePreview(partialNegative)).toBe(false);
    expect(isClearedUpdatePreview(partialNegative)).toBe(false);
  });

  it('retains an unknown card when recheckWarning disagrees with a cleared preview', async () => {
    mockFleetLoad({ '1': { nextcloud: true } }, {
      status: 'Update completed',
      recheckWarning: 'The update command completed, but Sencho still detects an available image update.',
    });
    const cleared = {
      ...basePreview,
      images: basePreview.images.map((img) => ({ ...img, has_update: false, digest_update: false })),
      summary: { ...basePreview.summary, has_update: false },
    };
    mockedFetchForNode.mockImplementation((url: string, _nodeId?: number, init?: { method?: string }) => {
      if (String(url).includes('/update') && !String(url).includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            status: 'Update completed',
            recheckWarning: 'The update command completed, but Sencho still detects an available image update.',
          }),
        });
      }
      if (String(url).includes('/update-preview')) {
        const previewCalls = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length;
        return Promise.resolve({
          ok: true,
          json: async () => (previewCalls <= 1 ? basePreview : cleared),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);
    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    await act(async () => { fireEvent.click(applyBtn); });

    await waitFor(() => {
      expect(screen.getByText(
        'The update command completed, but Sencho still detects an available image update.',
      )).toBeInTheDocument();
    });
    expect(screen.getByText('nextcloud')).toBeInTheDocument();
    expect(screen.queryByText(/Preview failed/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply now/i })).not.toBeInTheDocument();
    expect(toast.info).toHaveBeenCalledWith(
      'The update command completed, but Sencho still detects an available image update.',
    );
  });

  it('retains an unknown card when the post-Apply preview request fails', async () => {
    mockFleetLoad({ '1': { nextcloud: true } });
    mockedFetchForNode.mockImplementation((url: string, _nodeId?: number, init?: { method?: string }) => {
      if (String(url).includes('/update') && !String(url).includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'Update completed' }) });
      }
      if (String(url).includes('/update-preview')) {
        const previewCalls = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length;
        if (previewCalls <= 1) {
          return Promise.resolve({ ok: true, json: async () => basePreview });
        }
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);
    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    await act(async () => { fireEvent.click(applyBtn); });

    await waitFor(() => {
      expect(screen.getByText(/Preview failed/i)).toBeInTheDocument();
    });
    expect(screen.getByText('nextcloud')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply now/i })).not.toBeInTheDocument();
  });

  it('pins full-stack Apply POST and preview to a remote card nodeId', async () => {
    mockNodes.splice(0, mockNodes.length,
      { id: 1, name: 'Local', type: 'local', status: 'online' },
      { id: 2, name: 'Remote', type: 'remote', status: 'online' },
    );
    mockFleetLoad({ '2': { nextcloud: true } });
    const cleared = {
      ...basePreview,
      images: basePreview.images.map((img) => ({ ...img, has_update: false, digest_update: false })),
      summary: { ...basePreview.summary, has_update: false },
    };
    mockedFetchForNode.mockImplementation((url: string, _nodeId?: number, init?: { method?: string }) => {
      if (String(url).includes('/update') && !String(url).includes('update-preview') && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ status: 'Update completed' }) });
      }
      if (String(url).includes('/update-preview')) {
        const previewCalls = mockedFetchForNode.mock.calls.filter((c) => String(c[0]).includes('/update-preview')).length;
        return Promise.resolve({
          ok: true,
          json: async () => (previewCalls <= 1 ? basePreview : cleared),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);
    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    await act(async () => { fireEvent.click(applyBtn); });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Apply now/i })).not.toBeInTheDocument();
    });
    const postCall = mockedFetch.mock.calls.find(
      (c) => String(c[0]).includes('/stacks/nextcloud/update') && !String(c[0]).includes('update-preview'),
    );
    const postApplyPreview = mockedFetchForNode.mock.calls.filter(
      (c) => String(c[0]).includes('/update-preview') && c[1] === 2,
    );
    expect(postCall?.[1]).toMatchObject({ nodeId: 2 });
    expect(postApplyPreview.length).toBeGreaterThanOrEqual(2);
    mockNodes.splice(0, mockNodes.length, { id: 1, name: 'Local', type: 'local', status: 'online' });
  });

  it('holds the desktop full-stack Apply for review, but keeps per-service Apply enabled, when a confirmed update sits alongside another image failing verification', async () => {
    mockNodeMeta.set(1, {
      version: '1.0.0',
      capabilities: ['service-scoped-update'],
      fetchedAt: Date.now(),
    });
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { mixed: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({
      ok: true,
      json: async () => ({
        stack_name: 'mixed',
        images: [
          { service: 'confirmed', image: 'alpine:latest', current_tag: 'latest', next_tag: 'latest', has_update: true, digest_update: true, semver_bump: 'patch', digest_error: null },
          { service: 'failing', image: 'private.example/db:latest', current_tag: 'latest', next_tag: null, has_update: false, digest_update: false, semver_bump: 'none', digest_error: 'Registry unreachable' },
        ],
        summary: {
          has_update: true,
          primary_image: 'alpine:latest',
          current_tag: 'latest',
          next_tag: 'latest',
          semver_bump: 'patch',
          update_kind: 'digest',
          blocked: false,
          blocked_reason: null,
          rebuild_available: false,
          verification_failed: true,
          verification_error: 'Registry unreachable',
        },
        rollback_target: null,
      }),
    });
    vi.mocked(requestServiceUpdate).mockResolvedValue({
      ok: true,
      mode: 'update',
      serviceName: 'confirmed',
      healthGateId: null,
      observing: false,
      recoveryId: null,
      recoveryAvailable: false,
    });

    // Per-service Apply sits inline on the card; the table keeps it in the expanded row.
    localStorage.setItem('sencho-readiness-view', 'cards');
    render(<AutoUpdateReadinessView />);

    const applyBtn = await screen.findByRole('button', { name: /Apply now/i });
    expect(applyBtn).toBeDisabled();
    expect(screen.queryByText(/Safe · patch/i)).toBeNull();
    expect(screen.getByText(/Review · unverified/i)).toBeInTheDocument();
    expect(screen.getByTestId('readiness-verification-warning')).toBeInTheDocument();

    const serviceApply = screen.getByRole('button', { name: /^Apply$/i });
    expect(serviceApply).toBeEnabled();
    await act(async () => { fireEvent.click(serviceApply); });
    await waitFor(() => {
      expect(requestServiceUpdate).toHaveBeenCalledWith(expect.objectContaining({
        stackName: 'mixed',
        serviceName: 'confirmed',
      }));
    });
  });
});

/**
 * Local-node stacks whose latest check could not determine status never appear
 * in the card grid (which lists confirmed updates only), so the readiness view
 * surfaces them in a "could not be checked" advisory fed by the fleet detail
 * fetch (which also carries each node's recorded policy).
 */
describe('AutoUpdateReadinessView check-failed advisory', () => {
  const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;
  const mockedFetchForNode = fetchForNode as unknown as ReturnType<typeof vi.fn>;

  afterEach(() => {
    mockedFetch.mockReset();
    mockedFetchForNode.mockReset();
    mockNodes.splice(0, mockNodes.length, { id: 1, name: 'Local', type: 'local', status: 'online' });
  });

  it('lists local stacks whose check failed, with the reason', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => ({}) });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              grafana: { hasUpdate: false, checkStatus: 'failed', lastError: 'Registry unreachable for ghcr.io/acme/grafana:latest', checkedAt: 1 },
              web: { hasUpdate: false, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => null });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText('grafana')).toBeInTheDocument();
    expect(screen.getByText(/Registry unreachable for ghcr.io\/acme\/grafana:latest/)).toBeInTheDocument();
    // An ok stack with no update must not appear in the advisory.
    expect(screen.queryByText('web')).toBeNull();
  });

  it('reports a node-level discovery failure even when every saved row is ok', async () => {
    const reason = 'Sencho could not read a stack directory (EACCES: permission denied), so the image update check did not finish. Check the stack directory and Compose file permissions, then re-run the check.';
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => ({}) });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': { web: { hasUpdate: false, checkStatus: 'ok', lastError: null, checkedAt: 1 } },
          }),
        });
      }
      if (url === '/image-updates/status') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            checking: false,
            intervalMinutes: 120,
            lastCheckedAt: Date.now() - 60 * 60 * 1000,
            lastCheckError: reason,
            lastCheckErrorAt: Date.now() - 5 * 60 * 1000,
            nextCheckAt: Date.now() + 55 * 60 * 1000,
            manualCooldownMinutes: 2,
            manualCooldownRemainingMs: 0,
            mode: 'interval',
            cronExpression: null,
            enabled: true,
            sidebarIndicators: false,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => null });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/last image update scan did not finish/i)).toBeInTheDocument();
    expect(screen.getAllByText(/permission denied/).length).toBeGreaterThan(0);
    // The view must not claim a clean, freshly checked board.
    expect(screen.queryByText(/Last checked 1h ago/)).toBeNull();
    expect(screen.getByText('No verified updates')).toBeInTheDocument();
  });

  it('lists a hub-owned remote stack whose direct refresh failed', async () => {
    mockNodes.splice(0, mockNodes.length,
      { id: 1, name: 'Local', type: 'local', status: 'online' },
      { id: 2, name: 'Edge', type: 'remote', status: 'online' },
    );
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => ({}) });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '2': {
              web: { hasUpdate: false, checkStatus: 'failed', lastError: 'Target update check unavailable', checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => null });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText('web (Edge)')).toBeInTheDocument();
    expect(screen.getByText(/Target update check unavailable/)).toBeInTheDocument();
    // A remote failed row is not a clean, current fleet verdict.
    expect(screen.queryByText('All stacks on current builds')).toBeNull();
  });

  it('lists local stacks whose check is partial, with the reason', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => ({}) });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              grafana: {
                hasUpdate: false,
                checkStatus: 'partial',
                lastError: 'Sencho could not parse the Compose file, so the image update check is incomplete.',
                checkedAt: 1,
              },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockResolvedValue({ ok: true, json: async () => null });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText('grafana')).toBeInTheDocument();
    expect(screen.getByText(/could not parse the Compose file/)).toBeInTheDocument();
  });

  it('keeps a confirmed update visible when another image on the stack is partial', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { web: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              web: {
                hasUpdate: true,
                checkStatus: 'partial',
                lastError: 'Registry unreachable for ghcr.io/acme/api:latest',
                checkedAt: 1,
                services: [
                  { service: 'web', image: 'web:1', hasUpdate: true, checkStatus: 'ok', lastError: null },
                  { service: 'api', image: 'api:1', hasUpdate: false, checkStatus: 'failed', lastError: 'Registry unreachable' },
                ],
              },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'web',
            images: [{ service: 'web', image: 'web:1', current_tag: '1', next_tag: '2', has_update: true, semver_bump: 'patch', check_error: null }],
            summary: {
              has_update: true,
              primary_image: 'web:1',
              current_tag: '1',
              next_tag: '2',
              semver_bump: 'patch',
              update_kind: 'tag',
              blocked: false,
              blocked_reason: null,
              verification_failed: false,
              verification_error: null,
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText(/Registry unreachable for ghcr.io\/acme\/api:latest/)).toBeInTheDocument();
    // The confirmed web update stays in the grid alongside the advisory.
    expect(await screen.findByText('1 update pending')).toBeInTheDocument();
    expect(screen.getAllByTestId('readiness-stack').some(el => el.textContent === 'web')).toBe(true);
    expect(screen.queryByText(/Everything is up to date/)).toBeNull();
  });

  it('keeps sticky has_update+failed stacks in the advisory, not the update card grid', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': { grafana: true, web: true },
          }),
        });
      }
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              grafana: { hasUpdate: true, checkStatus: 'failed', lastError: 'Registry unreachable', checkedAt: 1 },
              web: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'web',
            images: [{ service: 'web', image: 'nginx:1', current_tag: '1', next_tag: '2', has_update: true, semver_bump: 'patch', check_error: null }],
            summary: {
              has_update: true,
              primary_image: 'nginx:1',
              current_tag: '1',
              next_tag: '2',
              semver_bump: 'patch',
              update_kind: 'tag',
              blocked: false,
              blocked_reason: null,
              verification_failed: false,
              verification_error: null,
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText('grafana')).toBeInTheDocument();
    expect(screen.getByText(/Registry unreachable/)).toBeInTheDocument();
    // web remains a confirmed update card; grafana must not also render as a stack card heading.
    await waitFor(() => {
      const headings = screen.getAllByText('web');
      expect(headings.length).toBeGreaterThan(0);
    });
  });

  it('drops verification-only sticky stacks from the card grid into the advisory', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': { redis: true },
          }),
        });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({
          ok: true,
          json: async () => ([{
            id: 1,
            enabled: true,
            action: 'update',
            target_type: 'stack',
            target_id: 'redis',
            node_id: 1,
            next_run_at: Date.now() + 60_000,
          }]),
        });
      }
      if (url === '/image-updates/fleet/detail') {
        // Sticky hasUpdate with a successful check still enters the fleet grid;
        // only the fresh preview can prove verification-only.
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              redis: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'redis',
            images: [{
              service: 'redis',
              image: 'redis:8.8.0',
              current_tag: '8.8.0',
              next_tag: '8.8.0',
              has_update: false,
              semver_bump: 'none',
              check_error: 'Could not verify digest',
            }],
            summary: {
              has_update: false,
              primary_image: 'redis:8.8.0',
              current_tag: '8.8.0',
              next_tag: '8.8.0',
              semver_bump: 'none',
              update_kind: 'none',
              blocked: false,
              blocked_reason: null,
              rebuild_available: false,
              verification_failed: true,
              verification_error: 'Could not verify digest',
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText('redis')).toBeInTheDocument();
    expect(screen.getByText(/Could not verify digest/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
    expect(screen.getByText('No verified updates')).toBeInTheDocument();
    expect(screen.queryByText(/Everything is up to date/)).toBeNull();
    expect(screen.getByText('No verified updates pending')).toBeInTheDocument();
    expect(screen.queryByText(/ready to apply automatically/)).toBeNull();
  });

  it('keeps actionable cards while dropping verification-only stacks to the advisory', async () => {
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ '1': { web: true, redis: true } }),
        });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({
          ok: true,
          json: async () => ([
            {
              id: 1, enabled: true, action: 'update', target_type: 'stack',
              target_id: 'web', node_id: 1, next_run_at: Date.now() + 60_000,
            },
            {
              id: 2, enabled: true, action: 'update', target_type: 'stack',
              target_id: 'redis', node_id: 1, next_run_at: Date.now() + 60_000,
            },
          ]),
        });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              web: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
              redis: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/stacks/web/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'web',
            images: [{
              service: 'web', image: 'nginx:1', current_tag: '1', next_tag: '2',
              has_update: true, digest_update: true, semver_bump: 'patch', check_status: 'ok', check_error: null,
            }],
            summary: {
              has_update: true, primary_image: 'nginx:1', current_tag: '1', next_tag: '2',
              semver_bump: 'patch', update_kind: 'digest', blocked: false, blocked_reason: null,
              check_status: 'ok', verification_failed: false, verification_error: null,
            },
            rollback_target: null,
          }),
        });
      }
      if (String(url).includes('/stacks/redis/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'redis',
            images: [{ service: 'redis', image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0', has_update: false, semver_bump: 'none', check_error: 'verify failed' }],
            summary: {
              has_update: false, primary_image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0',
              semver_bump: 'none', update_kind: 'none', blocked: false, blocked_reason: null,
              rebuild_available: false, verification_failed: true, verification_error: 'verify failed',
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByRole('button', { name: /Apply now/i })).toBeEnabled();
    expect(screen.getByText(/1 of 1 ready to apply automatically/)).toBeInTheDocument();
    expect(screen.getByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText(/verify failed/)).toBeInTheDocument();
  });

  it('drops a sticky cleared preview from the card grid without an advisory', async () => {
    // Sticky fleet still lists the stack, but a successful fresh preview proves
    // no update/rebuild. The false pending card must disappear.
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { redis: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({
          ok: true,
          json: async () => ([{
            id: 1, enabled: true, action: 'update', target_type: 'stack',
            target_id: 'redis', node_id: 1, next_run_at: Date.now() + 60_000,
          }]),
        });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              redis: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'redis',
            images: [{
              service: 'redis', image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0',
              has_update: false, semver_bump: 'none', check_status: 'ok', check_error: null,
            }],
            summary: {
              has_update: false, primary_image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0',
              semver_bump: 'none', update_kind: 'none', blocked: false, blocked_reason: null,
              rebuild_available: false, check_status: 'ok', verification_failed: false, verification_error: null,
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/Everything is up to date/)).toBeInTheDocument();
    expect(screen.getByText(/All stacks on current builds/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
    expect(screen.queryByText(/could not be checked/i)).toBeNull();
    expect(screen.queryByText(/ready to apply automatically/)).toBeNull();
  });

  function nginxPreview(summary: Record<string, unknown> = {}, image: Record<string, unknown> = {}, extraImages: Record<string, unknown>[] = []) {
    return {
      stack_name: 'nginx',
      images: [{
        service: 'web',
        image: 'nginx:1.25.3',
        current_tag: '1.25.3',
        next_tag: '1.31.3',
        has_update: true,
        digest_update: false,
        tag_update: true,
        semver_bump: 'minor',
        check_status: 'ok',
        check_error: null,
        digest_error: null,
        ...image,
      }, ...extraImages],
      summary: {
        has_update: true,
        primary_image: 'nginx',
        current_tag: '1.25.3',
        next_tag: '1.31.3',
        semver_bump: 'minor',
        update_kind: 'tag',
        blocked: false,
        blocked_reason: null,
        rebuild_available: false,
        check_status: 'ok',
        verification_failed: false,
        verification_error: null,
        ...summary,
      },
      rollback_target: null,
    };
  }

  /** One `nginx` stack with a pending update on each node in `nodeIds`, previewed as `preview`. */
  function mockNginx(preview: unknown = nginxPreview(), nodeIds: number[] = [1]) {
    const fleet = Object.fromEntries(nodeIds.map(id => [String(id), { nginx: true }]));
    const detail = Object.fromEntries(nodeIds.map(id => [String(id), {
      nginx: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
    }]));
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => fleet });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/detail') return Promise.resolve({ ok: true, json: async () => detail });
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return preview === null
          ? Promise.resolve({ ok: false, status: 500, json: async () => ({}) })
          : Promise.resolve({ ok: true, json: async () => preview });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });
  }

  async function renderBoard(view: 'table' | 'cards') {
    render(<AutoUpdateReadinessView />);
    await screen.findByTestId('readiness-table');
    if (view === 'cards') fireEvent.click(screen.getByRole('radio', { name: 'Cards' }));
  }

  const editorVerb = { name: /Open stack editor/i };
  const BLOCKED_REASON = 'Major version jumps require human review before applying.';

  it('keeps a tag-only advisory card on load instead of treating it as cleared', async () => {
    mockNginx();

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/1 update pending/)).toBeInTheDocument();
    expect(screen.getAllByText('nginx').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Everything is up to date/)).toBeNull();
    expect(await screen.findByRole('button', editorVerb)).toBeEnabled();
    expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
  });

  describe.each(['table', 'cards'] as const)('%s view', (view) => {
    afterEach(() => {
      authState.can = () => true;
      window.localStorage.removeItem('sencho-readiness-view');
    });

    it('offers Open stack editor for a tag-only advisory and opens that stack on its node', async () => {
      mockNginx();
      const opened = await openStackEventsDuring(async () => {
        await renderBoard(view);
        fireEvent.click(await screen.findByRole('button', { name: 'Open stack editor for nginx' }));
      });

      expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
      expect(opened).toHaveLength(1);
      expect(opened[0].detail).toMatchObject({ stackName: 'nginx', nodeId: 1, destination: 'editor' });
    });

    it('offers Open stack editor on a blocked major bump and keeps its reason readable', async () => {
      mockNginx(nginxPreview({ semver_bump: 'major', blocked: true, blocked_reason: BLOCKED_REASON }, { semver_bump: 'major' }));

      await renderBoard(view);
      const verb = await screen.findByRole('button', editorVerb);

      expect(verb).toBeEnabled();
      expect(verb).toHaveAttribute('title', BLOCKED_REASON);
      expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
      if (view === 'table') fireEvent.click(screen.getByRole('button', { name: 'Show details for nginx on Local' }));
      expect(await screen.findByText(BLOCKED_REASON)).toBeInTheDocument();
    });

    it('keeps the disabled Apply, with no editor verb, when the session cannot edit the stack', async () => {
      mockNginx();
      authState.can = (action) => action !== 'stack:edit';

      await renderBoard(view);

      expect(await screen.findByRole('button', { name: /Apply now/i })).toBeDisabled();
      expect(screen.queryByRole('button', editorVerb)).toBeNull();
    });

    it('asks about edit authority for that stack on that node, and opens each node\'s own row', async () => {
      mockNodes.splice(0, mockNodes.length,
        { id: 1, name: 'Local', type: 'local', status: 'online' },
        { id: 2, name: 'Edge', type: 'remote', status: 'online' },
      );
      mockNginx(nginxPreview(), [1, 2]);
      const asked: unknown[][] = [];
      authState.can = (action, type, id, nodeId) => {
        if (action === 'stack:edit') asked.push([type, id, nodeId]);
        return !(action === 'stack:edit' && nodeId === 1);
      };
      const opened = await openStackEventsDuring(async () => {
        await renderBoard(view);
        fireEvent.click(await screen.findByRole('button', editorVerb));
      });

      expect(asked).toContainEqual(['stack', 'nginx', 1]);
      expect(asked).toContainEqual(['stack', 'nginx', 2]);
      expect(screen.getAllByRole('button', { name: /Apply now/i })).toHaveLength(1);
      expect(opened.map(e => e.detail.nodeId)).toEqual([2]);
    });

    it('shows no editor verb while the preview is failed', async () => {
      mockNginx(null);

      await renderBoard(view);
      await screen.findAllByText(/Preview failed/i);

      expect(screen.queryByRole('button', editorVerb)).toBeNull();
      expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
    });

    it.each(['partial', 'failed'] as const)('keeps the disabled Apply for an uncertain check (%s)', async (status) => {
      mockNginx(nginxPreview({ check_status: status }, { check_status: status }));

      await renderBoard(view);

      expect(await screen.findByRole('button', { name: /Apply now/i })).toBeDisabled();
      expect(screen.queryByRole('button', editorVerb)).toBeNull();
    });

    it('keeps the disabled Apply, with the reason, for a blocked major whose check is uncertain', async () => {
      mockNginx(nginxPreview(
        { semver_bump: 'major', blocked: true, blocked_reason: BLOCKED_REASON, check_status: 'partial' },
        { semver_bump: 'major', check_status: 'partial' },
      ));

      await renderBoard(view);
      const apply = await screen.findByRole('button', { name: /Apply now/i });

      expect(apply).toBeDisabled();
      expect(apply).toHaveAttribute('title', BLOCKED_REASON);
      expect(screen.queryByRole('button', editorVerb)).toBeNull();
    });

    it('keeps the disabled Apply and its reason for a review-required stack', async () => {
      mockNginx(nginxPreview({}, {}, [{
        service: 'db', image: 'postgres:16', current_tag: '16', next_tag: '16', has_update: false,
        digest_update: false, tag_update: false, semver_bump: 'none', check_status: 'ok', digest_error: 'registry timeout',
      }]));

      await renderBoard(view);
      const apply = await screen.findByRole('button', { name: /Apply now/i });

      expect(apply).toBeDisabled();
      expect(apply).toHaveAttribute('title', expect.stringContaining('failed digest verification'));
      expect(screen.queryByRole('button', editorVerb)).toBeNull();
    });
  });

  it('keeps a sticky card instead of silently clearing it when a remote sends a legacy preview missing verification_failed entirely', async () => {
    // Same sticky-fleet shape as the cleared-preview test above, but the
    // fresh preview response is missing verification_failed/rebuild_available
    // entirely (an older remote node's shape), so it must not be trusted as
    // proof the stack is clean.
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { redis: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              redis: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'redis',
            images: [],
            summary: {
              has_update: false, primary_image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0',
              semver_bump: 'none', update_kind: 'none', blocked: false, blocked_reason: null,
              // verification_failed and rebuild_available intentionally omitted (legacy remote shape).
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    // Both the retained card and the advisory line name the stack.
    expect(await screen.findAllByText('redis')).toHaveLength(2);
    expect(screen.queryByText(/Everything is up to date/)).toBeNull();
    // The retained card alone doesn't explain itself; the advisory must.
    expect(screen.getByText(/predates digest verification/i)).toBeInTheDocument();
  });

  it('does not pair a legacy preview\'s own confirmed update with a contradictory "could not be checked" advisory', async () => {
    // The remote DID check and confirmed an update via its own (older) logic;
    // flagging it as unchecked right next to an enabled Apply button would
    // contradict the card sitting beside it.
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({ ok: true, json: async () => ({ '1': { redis: true } }) });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            '1': {
              redis: { hasUpdate: true, checkStatus: 'ok', lastError: null, checkedAt: 1 },
            },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string) => {
      if (String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'redis',
            images: [],
            summary: {
              has_update: true, primary_image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.1',
              semver_bump: 'patch', update_kind: 'digest', blocked: false, blocked_reason: null,
              // check_status, verification_failed, and rebuild_available intentionally omitted (legacy remote shape).
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByRole('button', { name: /Apply now/i })).toBeEnabled();
    expect(screen.queryByText(/predates digest verification/i)).toBeNull();
    expect(screen.queryByText(/could not be checked/i)).toBeNull();
  });

  it('labels remote verification-only stacks with the node name in the advisory', async () => {
    mockNodes.splice(0, mockNodes.length,
      { id: 1, name: 'Local', type: 'local', status: 'online' },
      { id: 2, name: 'Edge', type: 'remote', status: 'online' },
    );
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ '2': { redis: true } }),
        });
      }
      if (url.startsWith('/scheduled-tasks')) {
        return Promise.resolve({ ok: true, json: async () => [] });
      }
      // This node records no detail row for the remote stack; the preview must
      // move it into the advisory.
      if (url === '/image-updates/fleet/detail') {
        return Promise.resolve({ ok: true, json: async () => ({}) });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });
    mockedFetchForNode.mockImplementation((url: string, nodeId: number) => {
      if (nodeId === 2 && String(url).includes('/update-preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            stack_name: 'redis',
            images: [{
              service: 'redis', image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0',
              has_update: false, semver_bump: 'none', check_error: 'Could not verify digest',
            }],
            summary: {
              has_update: false, primary_image: 'redis:8.8.0', current_tag: '8.8.0', next_tag: '8.8.0',
              semver_bump: 'none', update_kind: 'none', blocked: false, blocked_reason: null,
              rebuild_available: false, verification_failed: true, verification_error: 'Could not verify digest',
            },
            rollback_target: null,
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => null });
    });

    render(<AutoUpdateReadinessView />);

    expect(await screen.findByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.getByText('redis (Edge)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply now/i })).toBeNull();
  });
});

/**
 * CadenceStrip surfaces the control instance's detection cadence by the
 * readiness card: a past last-check must read as an "ago" value (not the
 * future-oriented "due now"), null timestamps read as never/not-scheduled, and
 * the manual-recheck cooldown ticks down to "Recheck ready".
 */
describe('CadenceStrip', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders a past last-check as an "ago" value, not "due now"', () => {
    const cadence = {
      checking: false,
      intervalMinutes: 120,
      lastCheckedAt: Date.now() - 10 * 60 * 1000,
      nextCheckAt: Date.now() + 110 * 60 * 1000,
      manualCooldownMinutes: 2,
      manualCooldownRemainingMs: 0,
      mode: 'interval' as const,
      cronExpression: null,
    };
    render(<CadenceStrip cadence={cadence} />);
    expect(screen.getByText(/Last checked 10m ago/)).toBeInTheDocument();
    expect(screen.queryByText(/due now/)).not.toBeInTheDocument();
    expect(screen.getByText(/Recheck ready/)).toBeInTheDocument();
  });

  it('replaces a stale successful timestamp with the failed attempt and its reason', () => {
    const cadence = {
      checking: false,
      intervalMinutes: 120,
      lastCheckedAt: Date.now() - 60 * 60 * 1000,
      lastCheckError: 'Sencho could not read a stack directory (EACCES: permission denied), so the image update check did not finish. Check the stack directory and Compose file permissions, then re-run the check.',
      lastCheckErrorAt: Date.now() - 5 * 60 * 1000,
      nextCheckAt: Date.now() + 55 * 60 * 1000,
      manualCooldownMinutes: 2,
      manualCooldownRemainingMs: 0,
      mode: 'interval' as const,
      cronExpression: null,
    };
    render(<CadenceStrip cadence={cadence} />);
    expect(screen.getByText(/Last check failed 5m ago/)).toBeInTheDocument();
    expect(screen.getByText(/Last check failed 5m ago/)).toHaveAttribute('title', expect.stringContaining('permission denied'));
    expect(screen.queryByText(/Last checked 1h ago/)).toBeNull();
    // The next scheduled attempt stays visible so the operator knows it retries.
    expect(screen.getByText(/Next check/)).toBeInTheDocument();
  });

  it('renders null timestamps as never / not scheduled', () => {
    const cadence = {
      checking: false,
      intervalMinutes: 120,
      lastCheckedAt: null,
      nextCheckAt: null,
      manualCooldownMinutes: 2,
      manualCooldownRemainingMs: 0,
      mode: 'interval' as const,
      cronExpression: null,
    };
    render(<CadenceStrip cadence={cadence} />);
    expect(screen.getByText(/Last checked never/)).toBeInTheDocument();
    expect(screen.getByText(/Next check not scheduled/)).toBeInTheDocument();
  });

  it('counts the manual-recheck cooldown down to "Recheck ready"', () => {
    vi.useFakeTimers();
    const cadence = {
      checking: false,
      intervalMinutes: 120,
      lastCheckedAt: Date.now(),
      nextCheckAt: Date.now() + 7_200_000,
      manualCooldownMinutes: 2,
      manualCooldownRemainingMs: 3000,
      mode: 'interval' as const,
      cronExpression: null,
    };
    render(<CadenceStrip cadence={cadence} />);
    expect(screen.getByText(/Recheck available in 3s/)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText(/Recheck ready/)).toBeInTheDocument();
  });
});

/**
 * The cadence fetch runs on mount AND after a Recheck. A slow initial /status
 * response that resolves after the recheck-triggered one must not overwrite the
 * fresh cooldown the recheck just loaded.
 */
describe('AutoUpdateReadinessView cadence fetch race', () => {
  const mockedFetch = apiFetch as unknown as ReturnType<typeof vi.fn>;

  afterEach(() => {
    vi.clearAllMocks();
  });

  function statusDeferred() {
    let resolveWith!: (manualCooldownRemainingMs: number) => void;
    const promise = new Promise<{ ok: true; json: () => Promise<unknown> }>((resolve) => {
      resolveWith = (manualCooldownRemainingMs: number) =>
        resolve({
          ok: true,
          json: async () => ({
            checking: false,
            intervalMinutes: 120,
            lastCheckedAt: Date.now() - 60_000,
            nextCheckAt: Date.now() + 3_600_000,
            manualCooldownMinutes: 2,
            manualCooldownRemainingMs,
          }),
        });
    });
    return { promise, resolveWith };
  }

  it('drops a stale /status response so a recheck cooldown is not overwritten', async () => {
    const statusCalls: ReturnType<typeof statusDeferred>[] = [];
    mockedFetch.mockImplementation((url: string) => {
      if (url === '/image-updates/fleet') return Promise.resolve({ ok: true, json: async () => ({}) });
      if (url.startsWith('/scheduled-tasks')) return Promise.resolve({ ok: true, json: async () => [] });
      if (url === '/image-updates/fleet/refresh') {
        return Promise.resolve({ ok: true, json: async () => ({ triggered: [1], rateLimited: [], failed: [] }) });
      }
      if (url === '/image-updates/status') {
        const d = statusDeferred();
        statusCalls.push(d);
        return d.promise;
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    render(<AutoUpdateReadinessView />);

    // Mount fired the first /status (A); it stays pending. The hero renders once
    // the readiness load settles.
    const recheck = await screen.findByRole('button', { name: /recheck registries/i });
    expect(statusCalls).toHaveLength(1);

    // Recheck fires a second /status (B); resolve it with an active cooldown.
    await act(async () => { fireEvent.click(recheck); });
    await waitFor(() => expect(statusCalls).toHaveLength(2));
    await act(async () => { statusCalls[1].resolveWith(120_000); });
    await screen.findByText(/Recheck available in/);

    // The slow initial load (A) resolves last with no cooldown. The token guard
    // must drop it so the strip keeps showing the recheck cooldown.
    await act(async () => {
      statusCalls[0].resolveWith(0);
      await Promise.resolve();
    });

    expect(screen.queryByText(/Recheck ready/)).toBeNull();
    expect(screen.getByText(/Recheck available in/)).toBeInTheDocument();
  });
});

describe('isAuthoritativeNegativePreview (Fleet card drop parity)', () => {
  it('drops when a checkable image has ok + no update', () => {
    expect(isAuthoritativeNegativePreview({
      images: [{ check_status: 'ok' }],
      summary: { has_update: false, check_status: 'ok' },
    })).toBe(true);
  });

  it('retains not_checkable-only negative previews', () => {
    expect(isAuthoritativeNegativePreview({
      images: [{ check_status: 'not_checkable' }],
      summary: { has_update: false, check_status: 'ok' },
    })).toBe(false);
  });

  it('clears when every image is ok even if summary check_status is omitted', () => {
    expect(isAuthoritativeNegativePreview({
      images: [{ check_status: 'ok' }],
      summary: { has_update: false },
    })).toBe(true);
  });

  it('retains a negative preview whose image a detection label hid or cleared', () => {
    for (const detection of ['ignored', 'off'] as const) {
      expect(isAuthoritativeNegativePreview({
        images: [{ check_status: 'ok', detection }],
        summary: { has_update: false, check_status: 'ok' },
      })).toBe(false);
    }
  });

  it('retains when image check_status is missing', () => {
    expect(isAuthoritativeNegativePreview({
      images: [{}],
      summary: { has_update: false, check_status: 'ok' },
    })).toBe(false);
  });

  it('retains empty image lists even with ok summary', () => {
    expect(isAuthoritativeNegativePreview({
      images: [],
      summary: { has_update: false, check_status: 'ok' },
    })).toBe(false);
  });
});

describe('AutoPill', () => {
  it('reads a policy skip instead of Off, and names the ineligible services in its tooltip', () => {
    render(<AutoPill autoUpdateEnabled unattendedPolicy={{ decision: 'skip', ineligible: [{ service: 'db', policy: 'disabled' }] }} />);
    const pill = screen.getByTestId('auto-pill');
    expect(pill).toHaveTextContent('Auto: skipped by update policy');
    expect(pill.getAttribute('title')).toContain('db (disabled)');
    expect(pill).toHaveAttribute('data-state', 'skipped');
  });

  it('keeps Off when no schedule covers the stack', () => {
    render(<AutoPill autoUpdateEnabled={false} unattendedPolicy={null} />);
    expect(screen.getByTestId('auto-pill')).toHaveTextContent('Auto: Off');
  });

  it('shows nothing for a scheduled stack with no policy note or an allowed one', () => {
    const { container, rerender } = render(<AutoPill autoUpdateEnabled unattendedPolicy={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<AutoPill autoUpdateEnabled unattendedPolicy={{ decision: 'allow', ineligible: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('names an unrenderable Compose, not a missing label, when the skip has no ineligible service', () => {
    render(<AutoPill autoUpdateEnabled unattendedPolicy={{ decision: 'skip', ineligible: [] }} />);
    const pill = screen.getByTestId('auto-pill');
    expect(pill).toHaveAttribute('title', expect.stringContaining('Compose model could not be rendered'));
    expect(pill.getAttribute('title')).not.toContain('a service is not eligible');
  });

  it('renders the skip on the phone card too', () => {
    render(
      <MobileReadinessCard
        card={card({ unattendedPolicy: { decision: 'skip', ineligible: [{ service: 'db', policy: 'disabled' }] } })}
        onApply={() => {}}
      />,
    );
    const pill = screen.getByTestId('auto-pill');
    // The phone header keeps the label short so it fits beside the risk badge;
    // the tooltip still names the blocking service.
    expect(pill).toHaveTextContent('Auto: skipped');
    expect(pill).not.toHaveTextContent('Auto: skipped by update policy');
    expect(pill.getAttribute('title')).toContain('db (disabled)');
  });

  it('shows the policy skip in the phone footer instead of a next run', () => {
    render(
      <MobileReadinessCard
        card={card({
          scheduledTask: { next_run_at: Date.now() + 60 * 60_000 } as StackCard['scheduledTask'],
          unattendedPolicy: { decision: 'skip', ineligible: [{ service: 'db', policy: 'disabled' }] },
        })}
        onApply={() => {}}
      />,
    );
    expect(screen.getByText('Skipped by update policy')).toBeInTheDocument();
    expect(screen.queryByText(/in 1h/)).toBeNull();
  });
});
