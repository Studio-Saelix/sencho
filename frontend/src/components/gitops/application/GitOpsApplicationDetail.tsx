import type { ReactNode } from 'react';
import { CircleSlash } from 'lucide-react';

import GitOpsDriftRow from '@/components/gitops/GitOpsDriftRow';
import { IdentityRow } from '@/components/gitops/GitOpsIdentityRow';
import GitOpsStateCard from '@/components/gitops/GitOpsStateCard';
import { GitOpsStatus } from '@/components/gitops/GitOpsStatus';
import { ShortId } from '@/components/gitops/GitOpsShortId';
import { GitOpsTargetCard } from '@/components/gitops/GitOpsTargetCard';
import { absentFault } from '@/lib/gitopsState';
import { INLINE_BLUEPRINT_OMIT } from '@/lib/gitopsStatus';
import { cn } from '@/lib/utils';
import type { GitOpsPortfolioDetailResponse, GitOpsPortfolioRow } from '@/types/gitopsPortfolio';

const SECTION_LABEL = 'font-mono text-[10px] uppercase tracking-[0.18em] text-stat-subtitle';
const CARD_SHELL = 'rounded-lg border border-card-border border-t-card-border-top bg-card shadow-card-bevel';

const TARGET_MODE_LABEL: Partial<Record<string, string>> & Record<GitOpsPortfolioRow['targetMode'], string> = {
  direct: 'Direct node',
  blueprint: 'Blueprint',
  inline_blueprint: 'Inline Blueprint',
};

function Section({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className={SECTION_LABEL}>{label}</h2>
      {children}
    </section>
  );
}

function evidenceLine(evidence: GitOpsPortfolioRow['evidence'], nodeName: (id: number) => string): string {
  if (!evidence.partial) return 'The evidence behind this application\'s state could not be established.';
  const who = evidence.unreachableNodes.length > 0
    ? `${evidence.unreachableNodes.map(nodeName).join(', ')} could not be reached`
    : 'not every target could report';
  return `Evidence is partial: ${who}, so their target state may not be current.`;
}

/**
 * One GitOps application, in full: identity, attention, decomposed authority,
 * the four application facets, every target, classified drift, and caveats.
 *
 * Presentation only: every status comes from the projection the endpoint
 * returned, and facet and runtime statuses read through the same lookups and
 * cards the Git source panel, Drift tab and Blueprint sheet use. No status is
 * inferred here; one this build does not recognize is labelled unrecognized
 * rather than guessed. Health, connectivity and last known good are shown as
 * their raw status words.
 * Application-level facts precede per-node facts, and caveats come last.
 */
export default function GitOpsApplicationDetail({ detail, actions }: {
  detail: GitOpsPortfolioDetailResponse;
  /** The decomposed authority actions for this application, when it has any. */
  actions?: ReactNode;
}) {
  const { application: row, projection } = detail;
  const live = projection.targetMode === 'not_applicable' ? null : projection;
  const faults = absentFault(projection);
  const inline = row.targetMode === 'inline_blueprint';
  const shows = (value: string | null) => !inline || value !== null;
  const nodeNames = new Map(row.targets.map(t => [t.nodeId, t.nodeName]));
  const nodeName = (id: number) => nodeNames.get(id) ?? (row.nodeId === id ? row.nodeName : null) ?? `node ${id}`;

  return (
    <div data-testid="gitops-application-detail" className="flex flex-col gap-6">
      <div className="flex min-w-0 flex-col gap-6">
        <Section label="Identity">
          <dl className={cn(CARD_SHELL, 'grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 px-3 py-2.5')}>
            <IdentityRow term="Target">{TARGET_MODE_LABEL[row.targetMode] ?? `unrecognized (${row.targetMode})`}</IdentityRow>
            {row.targetMode === 'direct'
              ? <IdentityRow term="Node">{row.nodeId === null ? 'none' : nodeName(row.nodeId)}</IdentityRow>
              : <IdentityRow term="Blueprint">{row.blueprintId === null ? 'none' : `#${row.blueprintId}`}</IdentityRow>}
            {row.repository && (
              <>
                <IdentityRow term="Repository">
                  <span title={row.repository.configuredRepoUrl}>{row.repository.host}{row.repository.pathname}</span>
                </IdentityRow>
                <IdentityRow term="Ref">{row.repository.configuredRef}</IdentityRow>
              </>
            )}
            {/* An Inline Blueprint has no Git source, so a field that is empty
                for it does not apply and is left out rather than read as none. */}
            {!row.repository && !inline && <IdentityRow term="Repository">none</IdentityRow>}
            {shows(row.desiredCommitSha) && <IdentityRow term="Desired commit"><ShortId value={row.desiredCommitSha} length={7} /></IdentityRow>}
            {shows(row.fetchedCommitSha) && <IdentityRow term="Fetched commit"><ShortId value={row.fetchedCommitSha} length={7} /></IdentityRow>}
            {shows(row.candidateGenerationId) && <IdentityRow term="Candidate generation"><ShortId value={row.candidateGenerationId} /></IdentityRow>}
            {shows(row.acceptedGenerationId) && <IdentityRow term="Accepted generation"><ShortId value={row.acceptedGenerationId} /></IdentityRow>}
            {live && live.targetMode !== 'direct' && shows(live.rolloutGenerationId) && (
              <IdentityRow term="Rollout generation"><ShortId value={live.rolloutGenerationId} /></IdentityRow>
            )}
          </dl>
        </Section>

        <Section label="Application state">
          <div className="flex flex-col gap-2">
            {!live && faults.length === 0 && (
              <GitOpsStateCard
                data-testid="gitops-no-revision"
                stateKey="not_applicable"
                state={{
                  label: 'no revision state',
                  tone: 'neutral',
                  line: 'Sencho has no revision state recorded for this source, so no facet is reported.',
                  icon: CircleSlash,
                }}
              />
            )}
            <GitOpsStatus
              revision={projection}
              row={row}
              omit={row.targetMode === 'inline_blueprint' ? INLINE_BLUEPRINT_OMIT : undefined}
              nodeName={nodeName}
              includeTargets={false}
              proofExtra={(row.evidence.partial || row.evidence.unknown) ? (
                <p data-testid="gitops-application-evidence" className="font-mono text-[11px] text-warning">
                  {evidenceLine(row.evidence, nodeName)}
                </p>
              ) : undefined}
            />
            {actions}
          </div>
        </Section>
      </div>

      <div className="flex min-w-0 flex-col gap-6">
        {live && live.targets.length > 0 && (
          <Section label={`Targets · ${live.targets.length}`}>
            <div className="flex flex-col gap-2">
              {live.targets.map(t => <GitOpsTargetCard key={t.nodeId} target={t} nodeName={nodeName(t.nodeId)} />)}
            </div>
          </Section>
        )}

        {live && live.drift.length > 0 && (
          <Section label="Drift">
            <div className={cn(CARD_SHELL, 'px-3 py-1')}>
              {live.drift.map((d, i) => <GitOpsDriftRow key={`${d.class}-${d.owner}-${i}`} item={d} />)}
            </div>
          </Section>
        )}
      </div>
    </div>
  );
}
