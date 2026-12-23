/**
 * Up to two names, then a count. In its own file so that the rollout preview,
 * which loads with the app, does not pull the lazily loaded status module in.
 */
export function nameList(names: string[]): string {
    if (names.length <= 2) return names.join(' and ');
    return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
}
