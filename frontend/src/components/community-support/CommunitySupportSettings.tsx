import { ExternalLink } from 'lucide-react';
import { useCommunitySupport } from '@/context/CommunitySupportContext';
import {
  COMMUNITY_SUPPORT_REPOSITORY_URL,
  isCommunitySupportReminderPhaseFinished,
  type CommunitySupportState,
} from '@/lib/communitySupport';
import { SettingsSection } from '@/components/settings/SettingsSection';
import { SettingsField } from '@/components/settings/SettingsField';
import { SettingsSecondaryButton } from '@/components/settings/SettingsActions';
import { hitTarget } from '@/lib/hit-target';

function statusCopy(
  state: CommunitySupportState | null,
  loading: boolean,
): string {
  if (!state && loading) return 'Loading campaign status.';
  if (!state) {
    return 'Campaign status is unavailable. You can still open the repository on GitHub.';
  }
  if (state.enabled === false) {
    return 'Reminders are turned off on this instance. You can still open the repository on GitHub.';
  }
  if (state.status === 'opted_out' || state.optedOutAt !== null) {
    return 'Reminders are off. You can still open the repository on GitHub.';
  }
  if (state.selfReportedAt !== null) {
    return 'You told us you starred Sencho. That is your note, not a verified star.';
  }
  if (isCommunitySupportReminderPhaseFinished(state)) {
    return 'Reminders are finished. You can still open the repository on GitHub.';
  }
  if (state.suppressionUntil !== null && state.suppressionUntil > Date.now()) {
    return 'Reminders are paused for now. You can still open the repository on GitHub.';
  }
  if (state.eligible) {
    return 'Reminders are on after meaningful actions. You can open the repository at any time.';
  }
  return 'Reminders start after a few meaningful actions. You can open the repository at any time.';
}

/**
 * Permanent Settings entry. It is always rendered, including after completion,
 * opt-out and every error state, and it only reads campaign state: opening it
 * never advances a prompt count, suppression, opt-out or completion.
 */
export function CommunitySupportSettings() {
  const { state, loading, selfReport, recordOpen } = useCommunitySupport();

  const repositoryUrl = state?.repositoryUrl ?? COMMUNITY_SUPPORT_REPOSITORY_URL;
  const canSelfReport = state?.eligible === true
    && state.status !== 'opted_out'
    && state.optedOutAt === null
    && state.selfReportedAt === null;

  return (
    <SettingsSection title="Community Support">
      <SettingsField
        label="Reminders"
        helper="A quiet, dismissible card can appear after a meaningful deploy, update, or recovery. It never blocks work and never stars anything for you."
      >
        <p role="status" aria-live="polite" className="text-sm leading-relaxed text-stat-subtitle">
          {statusCopy(state, loading)}
        </p>
      </SettingsField>

      <SettingsField
        label="Repository"
        helper="Opens GitHub in a new tab. Sencho cannot verify a star from the browser, so opening the page is never treated as proof."
      >
        <a
          href={repositoryUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => void recordOpen()}
          className={hitTarget('grow', 'inline-flex items-center gap-1.5 text-sm text-brand hover:underline')}
        >
          Open Sencho on GitHub
          <ExternalLink className="h-3.5 w-3.5" aria-hidden />
        </a>
      </SettingsField>

      {canSelfReport ? (
        <SettingsField
          label="Already starred it?"
          helper="Record your own note. It stays unverified and is never reported as a confirmed star."
        >
          <SettingsSecondaryButton type="button" onClick={() => void selfReport()}>
            I&apos;ve starred Sencho
          </SettingsSecondaryButton>
        </SettingsField>
      ) : null}
    </SettingsSection>
  );
}
