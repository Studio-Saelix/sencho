import { useCallback, useEffect, useState } from 'react';
import { CONTAINER_LOOKUP_MS } from '@/lib/logStream';

export interface LogStreamInput {
    stackName: string;
    /** Changes each time the user reloads the stack that is already open. */
    reloadKey: number;
    /** Containers the stack has, or null while the list is loading or failed. */
    containerCount: number | null;
    /** True while a listed container has been created but not started yet. */
    containersStarting: boolean;
}

interface LogStreamState extends LogStreamInput {
    key: number;
    /** A reopen is due, and waits until the node has found the containers. */
    reopen: boolean;
    node: 'new' | 'looking' | 'found';
    /** The longest wait has passed, so the reopen no longer waits for a container to start. */
    waited: boolean;
}

type LogStreamEvent =
    | { type: 'input'; input: LogStreamInput }
    | { type: 'found'; stackName: string; key: number }
    | { type: 'waited' }
    | { type: 'reopen' };

function newLogStream(input: LogStreamInput, key = 0): LogStreamState {
    return { ...input, key, reopen: false, node: input.containerCount === 0 ? 'looking' : 'new', waited: false };
}

function canReopen(state: LogStreamState): boolean {
    return state.reopen && state.node === 'found' && (!state.containersStarting || state.waited);
}

function logStreamReducer(state: LogStreamState, event: LogStreamEvent): LogStreamState {
    switch (event.type) {
        case 'input': {
            const { input } = event;
            if (input.stackName !== state.stackName) return newLogStream(input, state.key);
            const reloaded = input.reloadKey !== state.reloadKey;
            const before = reloaded ? null : state.containerCount;
            const containerCount = input.containerCount ?? before;
            const grew = before !== null && before <= 1 && (containerCount ?? 0) > 1;
            return {
                ...state,
                ...input,
                containerCount,
                reopen: state.reopen || reloaded || grew,
                node: containerCount === 0 ? 'looking' : state.node,
                waited: state.waited && !grew && containerCount !== 0,
            };
        }
        case 'found':
            // A late line from a stream that was replaced says nothing about the new one.
            if (event.stackName !== state.stackName || event.key !== state.key || state.node === 'found') return state;
            return { ...state, node: 'found' };
        case 'waited':
            return { ...state, node: 'found', waited: true };
        case 'reopen':
            if (!canReopen(state)) return state;
            return { ...state, key: state.key + 1, reopen: false, node: 'looking', waited: false };
    }
}

/**
 * A key that changes when the stream of the open stack has to reopen. The node
 * lists the containers once and does not look again while one of them logs, so
 * containers it missed appear only on a new stream. That is needed when the
 * stack grows to several containers from one or none, and when the user reloads
 * the open stack. The first list of a visit, or of a reload, changes nothing.
 *
 * The key changes only after the node has found the containers, which a line from
 * one of them proves, and after every listed container has started, because the
 * node does not follow one that has not. Both waits end CONTAINER_LOOKUP_MS after
 * the last change in the number of listed containers. A reload of a stack that has
 * logged reopens at once, before its new list is known.
 *
 * Closing a stream while the node looks leaves log followers behind on a 0.99.0
 * node, so nodeLooking tells the viewers to hold that close. It is true for a
 * stream that was reopened or whose stack has no containers, not for one a visit
 * has just opened on a stack that has some.
 *
 * Every change is an event for one reducer: log lines and container lists arrive
 * at different priorities, and React can drop state set during a render between them.
 */
export function useLogStreamKey({ stackName, reloadKey, containerCount, containersStarting }: LogStreamInput) {
    const [state, setState] = useState(() => newLogStream({ stackName, reloadKey, containerCount, containersStarting }));
    // Not useReducer, which renders again for each log line even when nothing changes.
    const dispatch = useCallback((event: LogStreamEvent) => setState(prev => logStreamReducer(prev, event)), []);
    const { key } = state;
    useEffect(() => {
        dispatch({ type: 'input', input: { stackName, reloadKey, containerCount, containersStarting } });
    }, [dispatch, stackName, reloadKey, containerCount, containersStarting]);

    // A separate step from 'found': the viewers first learn that the node has
    // found the containers, so they close the old stream without a hold.
    const due = canReopen(state);
    useEffect(() => {
        if (due) dispatch({ type: 'reopen' });
    }, [dispatch, due]);

    const waiting = (state.containerCount ?? 0) > 0 && (state.node !== 'found' || (state.reopen && state.containersStarting));
    useEffect(() => {
        if (!waiting) return;
        const timer = setTimeout(() => dispatch({ type: 'waited' }), CONTAINER_LOOKUP_MS);
        return () => clearTimeout(timer);
    }, [dispatch, waiting, stackName, key, state.containerCount]);

    const markFound = useCallback(() => dispatch({ type: 'found', stackName, key }), [dispatch, stackName, key]);
    return { streamKey: key, nodeLooking: state.node === 'looking', markFound };
}
