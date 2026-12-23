import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Node } from '@/context/NodeContext';
import type { NotificationItem } from '@/components/dashboard/types';

const mockApiFetch = vi.fn();
vi.mock('@/lib/api', () => ({ apiFetch: (...args: unknown[]) => mockApiFetch(...args) }));
vi.mock('@/components/ui/toast-store', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ isAdmin: true }) }));

const nodeState: { nodes: Node[]; activeNode: Node | null } = { nodes: [], activeNode: null };
vi.mock('@/context/NodeContext', () => ({
    useNodes: () => ({ ...nodeState, hasCapability: () => true }),
}));

import { useLabelMuteActions, useNodeMuteActions, useStackMuteActions } from './useMuteRuleActions';
import { useSidebarContextMenu } from '@/components/EditorLayout/hooks/useSidebarContextMenu';
import { NotificationMuteMenu } from '@/components/mute/NotificationMuteMenu';

function makeNode(id: number, type: Node['type'], is_default: boolean): Node {
    return { id, name: `node-${id}`, type, is_default, compose_dir: '', status: 'online', created_at: 0 };
}

const manage = vi.fn();

function sidebarMenu() {
    const options = {
        stackListState: {
            stackStatuses: { 'web.yml': 'running' }, stackPorts: {}, stackSelfFlags: {}, labels: [], stackLabelMap: {},
            isStackBusy: () => false, isPinned: () => false, pin: vi.fn(), unpin: vi.fn(), refreshLabels: vi.fn(),
            hydrationReady: () => true,
        },
        navState: { openMuteRulesWithPrefill: manage },
        overlayState: {},
        stackActions: { getStackMenuVisibility: () => ({}) },
        activeNode: nodeState.activeNode,
        isAdmin: true,
        can: () => true,
    } as unknown as Parameters<typeof useSidebarContextMenu>[0];
    return renderHook(() => useSidebarContextMenu(options)).result.current('web.yml');
}

async function clickBellPreset() {
    const row: NotificationItem = { id: 1, nodeId: 1, level: 'error', message: 'web crashed', timestamp: 1, is_read: 0 };
    render(<NotificationMuteMenu name="row" notif={row} />);
    await userEvent.click(screen.getByRole('button', { name: 'Mute options: row' }));
    await userEvent.click(screen.getByRole('menuitem'));
}

const surfaces: [string, () => void | Promise<void>][] = [
    ['stack menu', () => renderHook(() => useStackMuteActions('web', manage)).result.current.muteAll()],
    ['label group', () => renderHook(() => useLabelMuteActions(4, 'prod', manage)).result.current.muteAll()],
    ['fleet node card', () => renderHook(() => useNodeMuteActions(2, 'node-2', manage)).result.current.muteAll()],
    ['sidebar stack menu', () => sidebarMenu().muteStackAll()],
    ['sidebar label menu', () => sidebarMenu().muteLabelAll(4, 'prod')],
    ['alert row menu', clickBellPreset],
];

describe('quick mute requests', () => {
    beforeEach(() => {
        mockApiFetch.mockReset();
        mockApiFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    });

    it.each(surfaces)('%s names this instance when a remote node is the default', async (_name, mute) => {
        nodeState.nodes = [makeNode(2, 'remote', true), makeNode(1, 'local', false)];
        nodeState.activeNode = nodeState.nodes[0];
        await mute();
        expect(mockApiFetch.mock.calls).toEqual([
            ['/notification-suppression-rules', { method: 'POST', nodeId: 1, body: expect.any(String) }],
        ]);
    });

    it.each(surfaces)('%s names no node when the local node is the default', async (_name, mute) => {
        nodeState.nodes = [makeNode(1, 'local', true), makeNode(2, 'remote', false)];
        nodeState.activeNode = nodeState.nodes[1];
        await mute();
        expect(mockApiFetch.mock.calls).toEqual([
            ['/notification-suppression-rules', { method: 'POST', localOnly: true, body: expect.any(String) }],
        ]);
    });
});
