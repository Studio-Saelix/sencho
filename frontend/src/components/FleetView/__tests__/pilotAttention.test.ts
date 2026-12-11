import { describe, expect, it } from 'vitest';
import {
    nodesNeedingPilotAction,
    pilotNeedsAction,
    type PilotAttentionRow,
    type PilotCredentialState,
    type PilotPinState,
} from '../pilotAttention';

function row(overrides: {
    nodeId?: number;
    type?: 'local' | 'remote';
    mode?: string;
    eligible?: boolean;
    credential?: PilotCredentialState;
    pin?: PilotPinState | null;
} = {}): PilotAttentionRow {
    const eligible = overrides.eligible ?? true;
    return {
        nodeId: overrides.nodeId ?? 1,
        name: `node-${overrides.nodeId ?? 1}`,
        type: overrides.type ?? 'remote',
        mode: overrides.mode ?? 'pilot_agent',
        status: 'online',
        credential: { eligible, state: overrides.credential ?? (eligible ? 'verified' : 'not_applicable') },
        operatorPin: overrides.pin === null
            ? null
            : { state: overrides.pin ?? 'pinned', reportedAt: 1 },
    };
}

describe('Pilot attention count', () => {
    it('counts a verified, pinned Pilot as needing nothing', () => {
        expect(pilotNeedsAction(row())).toBe(false);
    });

    it('counts a credential that needs re-enrolment or an unfinished reconnect', () => {
        for (const credential of ['legacy', 'pending', 'failed'] as const) {
            expect(pilotNeedsAction(row({ credential }))).toBe(true);
        }
        expect(pilotNeedsAction(row({ credential: 'offline' }))).toBe(false);
    });

    it('counts an eligible Pilot whose key is unpinned, retired or foreign', () => {
        for (const pin of ['unpinned', 'retired', 'foreign'] as const) {
            expect(pilotNeedsAction(row({ pin }))).toBe(true);
        }
        // The pin exists; the installation identity is what is missing.
        expect(pilotNeedsAction(row({ pin: 'identity_unbound' }))).toBe(false);
    });

    it('counts a node in both conditions once', () => {
        const rows = [
            row({ nodeId: 1, credential: 'failed', pin: 'unpinned' }),
            row({ nodeId: 2, credential: 'pending', pin: 'pinned' }),
            row({ nodeId: 3, credential: 'verified', pin: 'unpinned' }),
            row({ nodeId: 4 }),
        ];
        expect(nodesNeedingPilotAction(rows).map((entry) => entry.nodeId)).toEqual([1, 2, 3]);
    });

    it('treats an older payload without pin state as no pin fact', () => {
        const credentialIssue = row({ credential: 'legacy' });
        delete credentialIssue.operatorPin;
        expect(pilotNeedsAction(credentialIssue)).toBe(true);

        const current = row();
        delete current.operatorPin;
        expect(pilotNeedsAction(current)).toBe(false);
    });

    it('never counts a Local node or an API proxy', () => {
        const rows = [
            row({ nodeId: 1, type: 'local', mode: 'proxy', eligible: false }),
            row({ nodeId: 2, type: 'remote', mode: 'proxy', eligible: false }),
        ];
        expect(rows.filter(pilotNeedsAction)).toEqual([]);
    });
});
