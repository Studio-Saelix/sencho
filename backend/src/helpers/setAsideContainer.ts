/**
 * The containers a rollback stopped to replace them. Their name is the only
 * thing on a container that can be changed later, so it is what marks them.
 */

/** The name of a container that a rollback stopped to replace it. Part of its id keeps two of them apart. */
export const setAsideName = (name: string, containerId: string): string => `${name}-replaced-${containerId.slice(0, 12)}`;

/**
 * Whether a rollback stopped this container and then kept it. It is a spare
 * copy: a capture does not count it, and a deploy of its project removes it.
 * One that somebody started again is a container like any other.
 */
export const isSetAside = ({ name, live }: { name: string; live: boolean }): boolean =>
  !live && /-replaced-[0-9a-f]{12}$/.test(name);
