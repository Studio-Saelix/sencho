/**
 * The deployment table is where a held repair becomes visible, so the held row
 * is rendered and asserted rather than only typechecked: a status that reaches
 * the table without a label renders as a blank chip, which no type would catch.
 */
import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BlueprintDeploymentTable, type NameConflictActions } from './BlueprintDeploymentTable';
import { DEPLOYMENT_STATUS_LABEL, type BlueprintDeployment, type BlueprintDeploymentStatus } from '@/lib/blueprintsApi';

vi.mock('@/context/NodeContext', () => ({
  useNodes: () => ({ nodes: [{ id: 1, name: 'edge-1', status: 'online' }] }),
}));

function deployment(overrides: Partial<BlueprintDeployment>): BlueprintDeployment {
  return {
    blueprint_id: 7,
    node_id: 1,
    status: 'repair_held',
    applied_revision: 3,
    last_deployed_at: 1,
    last_checked_at: 2,
    last_drift_at: 2,
    drift_summary: 'the rollout for this target was superseded, so the rollout replacing it owns it',
    last_error: null,
    ...overrides,
  } as BlueprintDeployment;
}

function renderTable(deployments: BlueprintDeployment[]) {
  return render(
    <BlueprintDeploymentTable
      deployments={deployments}
      classification="stateless"
      canDeploy={() => true}
      canWithdraw={() => true}
      canRetry
      busyNodeId={null}
      onWithdraw={() => {}}
      onAcceptStateReview={() => {}}
      onRetry={() => {}}
    />,
  );
}

describe('a held repair is visible in the deployment table', () => {
  it('labels the held row and carries the reason', () => {
    renderTable([deployment({})]);

    // The label is the whole point: a blank chip would hide a drift Sencho is
    // declining to fix, which is the exact failure the status exists to prevent.
    expect(screen.getByText('Repair held')).toBeDefined();
    expect(screen.getByText(/superseded/)).toBeDefined();
  });

  it('does not claim any check ran on an active row that waits for an Apply', () => {
    const { container } = renderTable([deployment({ status: 'active', drift_summary: null, awaitingApply: true })]);

    expect(screen.getByText('Not fully checked until this Blueprint is applied on this node. The preview names anything to fix first.')).toBeDefined();
    expect(container.querySelector('.bg-success')).toBeNull();
  });

  it('warns rather than reads as healthy, and does not offer a repair', () => {
    const { container } = renderTable([deployment({})]);

    // Same warning tone as drift, not the success tone an active row would use.
    expect(container.querySelector('.bg-warning')).not.toBeNull();
    expect(container.querySelector('.bg-success')).toBeNull();
    // A held row is not a corrective target, so no auto-fix action is offered.
    expect(screen.queryByRole('button', { name: /correct/i })).toBeNull();
  });

  it('still offers Withdraw, which is the documented way out of a hold', () => {
    renderTable([deployment({})]);

    // Without this the state the docs tell operators to resolve by withdrawing
    // had no control on the row that shows it.
    expect(screen.getByRole('button', { name: /withdraw/i })).toBeDefined();
  });
});

describe('a failed deploy is readable in the deployment table', () => {
  const log = 'Network a Creating\nContainer a-1 Starting\nError response from daemon: Bind for 0.0.0.0:8080 failed: port is already allocated';

  it('shows the cause on one line and keeps the full output behind a disclosure', () => {
    renderTable([deployment({ status: 'failed', drift_summary: null, last_error: log })]);
    expect(screen.getByText('Error response from daemon: Bind for 0.0.0.0:8080 failed: port is already allocated')).toBeInTheDocument();
    expect(screen.getByText('Full output')).toBeInTheDocument();
  });

  it('names the row action Re-apply, the same name the status verb uses', () => {
    renderTable([deployment({ status: 'failed', drift_summary: null, last_error: log })]);
    expect(screen.getByRole('button', { name: 'Re-apply' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows no disclosure for a one-line error', () => {
    renderTable([deployment({ status: 'failed', drift_summary: null, last_error: 'image pull denied' })]);
    expect(screen.getByText('image pull denied')).toBeInTheDocument();
    expect(screen.queryByText('Full output')).toBeNull();
  });

  it('says so when a failed row recorded no error output', () => {
    renderTable([deployment({ status: 'failed', drift_summary: null, last_error: '  ' })]);
    expect(screen.getByText('No error output recorded')).toBeInTheDocument();
  });

  it('falls back to the drift summary for a failed row with no usable error', () => {
    renderTable([deployment({ status: 'failed', drift_summary: 'image changed on the node', last_error: '' })]);
    expect(screen.getByText('image changed on the node')).toBeInTheDocument();
  });

  it('says nothing is deployed yet instead of asking for a node ID', () => {
    renderTable([]);
    expect(screen.getByText(/No deployments yet/)).toBeInTheDocument();
  });
});

describe('what an earlier failed rollback left on the row', () => {
  const NOTE = 'The automatic rollback failed: another operation was running on the stack. It did not restore the previous version.';
  const PORT = 'Error response from daemon: Bind for :::8080 failed: port is already allocated';
  const HOLD = 'a recovery or rollback owns this target, so an auto-fix would race it';
  const none = { drift_summary: null, last_error: null };
  const notesOf = () => screen.getAllByRole('cell')[3];

  // The exact text for the rows an operator meets most.
  const ROWS: Array<[string, Partial<BlueprintDeployment>, string]> = [
    ['a failed deploy', { status: 'failed', drift_summary: null, last_error: PORT }, PORT],
    ['a failed deploy without an error', { ...none, status: 'failed' }, 'No error output recorded'],
    ['drift', { status: 'drifted', drift_summary: 'container "/web" is restarting', last_error: null }, 'container "/web" is restarting'],
    ['a failed repair', { status: 'drifted', drift_summary: 'container "/web" is restarting', last_error: 'the node is busy' }, 'the node is busy'],
    ['a held repair', { status: 'repair_held', drift_summary: HOLD, last_error: null }, HOLD],
    ['a repair held after one that failed', { status: 'repair_held', drift_summary: HOLD, last_error: PORT }, `${HOLD}Last error: ${PORT}`],
    ['a blocked eviction after a failed deploy', { status: 'evict_blocked', drift_summary: 'eviction requires confirmation', last_error: PORT }, `eviction requires confirmationLast error: ${PORT}`],
    ['a state review after a failed deploy', { status: 'pending_state_review', drift_summary: 'awaits confirmation', last_error: PORT }, `awaits confirmationLast error: ${PORT}`],
    ['a name conflict', { ...none, status: 'name_conflict' }, 'Rename or remove the existing stack.'],
    ['a row that waits for an Apply', { ...none, status: 'active', awaitingApply: true }, 'Not fully checked until this Blueprint is applied on this node. The preview names anything to fix first.'],
    ['an active row', { ...none, status: 'active' }, ''],
    ['a pending row', { ...none, status: 'pending' }, ''],
    ['a deploying row', { ...none, status: 'deploying' }, ''],
    ['a correcting row', { ...none, status: 'correcting' }, ''],
    ['a withdrawing row', { ...none, status: 'withdrawing' }, ''],
    ['a withdrawn row', { ...none, status: 'withdrawn' }, ''],
  ];

  it.each(ROWS)('comes second to the reason of %s', (_name, row, reason) => {
    renderTable([deployment({ ...row, rollbackNote: `Earlier: ${NOTE}` })]);
    expect(notesOf().textContent).toBe(`${reason}Earlier: ${NOTE}`);
    // Only one of the two reads as the failure to act on.
    expect(screen.getByText(`Earlier: ${NOTE}`).classList.contains('text-destructive')).toBe(reason === '');
  });

  it.each(ROWS)('leaves the reason of %s alone when there is none', (_name, row, reason) => {
    renderTable([deployment({ ...row, rollbackNote: null })]);
    expect(notesOf().textContent).toBe(reason || '-');
  });

  it('starts a long one at its beginning and keeps all of it one click away', () => {
    const long = NOTE.replace('another operation was running on the stack', `Policy "p" blocked rollback images=[${'web@sha256:abc, '.repeat(20)}web:1]`);
    renderTable([deployment({ rollbackNote: long })]);
    expect(screen.getByText(/^The automatic rollback failed: Policy "p" blocked rollback.*\u2026$/)).toBeInTheDocument();
    expect(screen.getByText('Full message')).toBeInTheDocument();
    expect(screen.getByText(long)).toBeInTheDocument();
  });
});

describe('a row never hides a text it has to show', () => {
  const LOG = 'Container a-1 Starting\nError response from daemon: port is already allocated';
  const WAIT = 'why Sencho waits, or what drifted';
  const NOTE = 'Earlier: The automatic rollback failed. It did not restore the previous version.';
  const STATUSES = Object.keys(DEPLOYMENT_STATUS_LABEL) as BlueprintDeploymentStatus[];

  const errorTexts = (error: string | null) => {
    if (!error?.trim()) return [];
    return error === LOG ? ['Error response from daemon: port is already allocated', 'Full output', LOG] : [error];
  };

  /**
   * What the row has to say whatever else is on it: the error first, then the
   * summary, then the hint. The rollback text only ever adds to this.
   */
  function leastShown(dep: BlueprintDeployment): string[] {
    if (dep.status === 'name_conflict') return ['Rename or remove the existing stack.'];
    if (dep.last_error?.trim()) return errorTexts(dep.last_error);
    if (dep.drift_summary) return [dep.drift_summary];
    if (dep.status === 'active' && dep.awaitingApply) return ['Not fully checked until this Blueprint is applied on this node.'];
    return dep.status === 'failed' ? ['No error output recorded'] : [];
  }

  it.each(STATUSES)('%s, with every mix of error, summary, rollback text and Apply hint', (status) => {
    const waits = ['repair_held', 'evict_blocked', 'pending_state_review'].includes(status);
    for (const last_error of [null, '  ', 'image pull denied', LOG]) {
      for (const drift_summary of [null, WAIT]) {
        for (const rollbackNote of [null, NOTE]) {
          for (const awaitingApply of [false, true]) {
            const dep = deployment({ status, last_error, drift_summary, rollbackNote, awaitingApply });
            renderTable([dep]);
            const shown = screen.getAllByRole('cell')[3].textContent ?? '';
            const row = JSON.stringify({ last_error, drift_summary, rollbackNote, awaitingApply });

            const wanted = [...(waits && drift_summary ? [drift_summary] : []), ...leastShown(dep), ...(rollbackNote ? [rollbackNote] : [])];
            for (const text of wanted) expect(shown, row).toContain(text);
            if (wanted.length === 0) expect(shown, row).toBe('-');
            if (waits && drift_summary) expect(shown.startsWith(drift_summary), row).toBe(true);
            if (rollbackNote) expect(shown.endsWith(rollbackNote), row).toBe(true);
            cleanup();
          }
        }
      }
    }
  });
});

describe('a name conflict names its way out', () => {
  function renderConflict(overrides: Partial<NameConflictActions> = {}) {
    const actions: NameConflictActions = {
      canRecheck: () => true,
      canOpenStack: () => true,
      onRecheck: vi.fn(),
      onOpenStack: vi.fn(),
      ...overrides,
    };
    render(
      <BlueprintDeploymentTable
        deployments={[deployment({ status: 'name_conflict', drift_summary: null })]}
        classification="stateless"
        canDeploy={() => true}
        canWithdraw={() => true}
        canRetry
        busyNodeId={null}
        onWithdraw={() => {}}
        onAcceptStateReview={() => {}}
        onRetry={() => {}}
        nameConflict={actions}
      />,
    );
    return actions;
  }

  it('says what to do and offers both verbs, each for the right node', () => {
    const actions = renderConflict();

    expect(screen.getByText('Rename or remove the existing stack, then check again.')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open conflicting stack' }));
    expect(actions.onRecheck).toHaveBeenCalledWith(1);
    expect(actions.onOpenStack).toHaveBeenCalledWith(1);
  });

  it('hides Check again when the account cannot deploy there, keeping the stack link', () => {
    renderConflict({ canRecheck: () => false });

    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Open conflicting stack' })).toBeDefined();
  });

  it('does not point at Check again when the account cannot use it', () => {
    renderConflict({ canRecheck: () => false });

    expect(screen.getByText('Rename or remove the existing stack.')).toBeDefined();
  });

  it('locks Check again while the node is busy', () => {
    renderConflict();
    cleanup();
    render(
      <BlueprintDeploymentTable
        deployments={[deployment({ status: 'name_conflict', drift_summary: null })]}
        classification="stateless"
        canDeploy={() => true}
        canWithdraw={() => true}
        canRetry
        busyNodeId={1}
        onWithdraw={() => {}}
        onAcceptStateReview={() => {}}
        onRetry={() => {}}
        nameConflict={{ canRecheck: () => true, canOpenStack: () => true, onRecheck: vi.fn(), onOpenStack: vi.fn() }}
      />,
    );
    expect((screen.getByRole('button', { name: 'Check again' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides the stack link when the account cannot read that stack', () => {
    renderConflict({ canOpenStack: () => false });

    expect(screen.queryByRole('button', { name: 'Open conflicting stack' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeDefined();
  });
});
