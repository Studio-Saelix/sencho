import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import type { MeshNodeStatus } from '@/types/mesh';

// React Flow 13 reads a numeric fitView padding as pixels and floors it, so a
// number that was a viewport fraction on React Flow 12 collapses to a flush
// edge. Capture the prop the canvas is given so a numeric regression fails.
const captured = vi.hoisted(() => ({
    fitViewOptions: undefined as { padding?: unknown; minZoom?: unknown } | undefined,
}));

vi.mock('@xyflow/react', () => ({
    ReactFlow: (props: { fitViewOptions?: { padding?: unknown; minZoom?: unknown } }) => {
        captured.fitViewOptions = props.fitViewOptions;
        return <div data-testid="reactflow" />;
    },
    Background: () => null,
    Controls: () => null,
    MiniMap: () => null,
    Handle: () => null,
    Position: { Left: 'left', Right: 'right' },
    useNodesState: <T,>() => [[] as T[], () => {}, () => {}],
    useEdgesState: <T,>() => [[] as T[], () => {}, () => {}],
}));

import { MeshTopologyGraph } from '../MeshTopologyGraph';

function makeNode(over: Partial<MeshNodeStatus> & Pick<MeshNodeStatus, 'nodeId' | 'nodeName'>): MeshNodeStatus {
    return {
        nodeId: over.nodeId,
        nodeName: over.nodeName,
        enabled: over.enabled ?? false,
        localForwarderListening: over.localForwarderListening ?? null,
        pilotConnected: over.pilotConnected ?? false,
        reachableMode: over.reachableMode ?? 'unreachable',
        reachableReason: over.reachableReason ?? null,
        reverseCallbackStatus: over.reverseCallbackStatus ?? 'not_applicable',
        optedInStacks: over.optedInStacks ?? [],
        activeStreamCount: over.activeStreamCount ?? 0,
    };
}

const status: MeshNodeStatus[] = [
    makeNode({ nodeId: 1, nodeName: 'local', reachableMode: 'local', enabled: true }),
    makeNode({ nodeId: 2, nodeName: 'peer-a', reachableMode: 'proxy', enabled: true }),
];

describe('MeshTopologyGraph fit padding', () => {
    it('uses the percentage padding React Flow 13 expects', () => {
        render(<MeshTopologyGraph status={status} aliases={[]} edgeMode="tunnels" />);

        expect(captured.fitViewOptions?.padding).toBe('8.3%');
        expect(typeof captured.fitViewOptions?.padding).not.toBe('number');
        expect(captured.fitViewOptions?.minZoom).toBe(0.4);
    });

    it('keeps roughly a 100px margin on a 1200px canvas', () => {
        render(<MeshTopologyGraph status={status} aliases={[]} edgeMode="tunnels" />);

        const padding = captured.fitViewOptions?.padding;
        expect(typeof padding).toBe('string');
        const fraction = Number.parseFloat(String(padding)) / 100;
        expect(fraction * 1200).toBeGreaterThan(95);
        expect(fraction * 1200).toBeLessThan(105);
    });
});
