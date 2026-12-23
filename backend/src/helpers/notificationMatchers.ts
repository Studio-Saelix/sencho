import type { NotificationCategory } from '../services/NotificationService';
import { stackPatternMatches } from './stackPattern';

export type NotificationLevel = 'info' | 'warning' | 'error';
export type NotificationAppliesTo = 'bell' | 'external' | 'both';

export interface NotificationFilterRule {
    node_id: number | null;
    stack_patterns: string[];
    label_ids: number[] | null;
    categories: string[] | null;
    levels?: NotificationLevel[] | null;
    /** Routing keys from `io.sencho.notify.route`; a populated filter must intersect the alert's keys. */
    route_keys?: string[] | null;
}

export interface NotificationMatchContext {
    /** The ids a rule can name to mean the instance raising the alert. */
    ownNodeIds: readonly number[];
    stackName?: string;
    category: NotificationCategory;
    level: NotificationLevel;
    stackLabelIds: number[];
    /** The keys the alert was raised with; empty for a host alert or an unknown service. */
    routeKeys?: string[];
}

/** True when all non-empty matchers on the rule match the alert context (AND). */
export function matchesNotificationFilters(
    ctx: NotificationMatchContext,
    rule: NotificationFilterRule,
): boolean {
    if (rule.node_id != null && !ctx.ownNodeIds.includes(rule.node_id)) return false;
    if (
        rule.stack_patterns.length > 0
        && (ctx.stackName === undefined
            || !rule.stack_patterns.some((pattern) => stackPatternMatches(ctx.stackName!, pattern)))
    ) {
        return false;
    }
    if (
        rule.label_ids != null
        && rule.label_ids.length > 0
        && !rule.label_ids.some((id) => ctx.stackLabelIds.includes(id))
    ) {
        return false;
    }
    if (
        rule.route_keys != null
        && rule.route_keys.length > 0
        && !rule.route_keys.some((key) => (ctx.routeKeys ?? []).includes(key))
    ) {
        // An alert with no keys fails a populated key filter: a container the
        // stack's model does not know must not reach every team's route.
        return false;
    }
    if (
        rule.categories != null
        && rule.categories.length > 0
        && !rule.categories.includes(ctx.category)
    ) {
        return false;
    }
    if (
        rule.levels != null
        && rule.levels.length > 0
        && !rule.levels.includes(ctx.level)
    ) {
        return false;
    }
    return true;
}

export function ruleNeedsStackLabels(rules: NotificationFilterRule[]): boolean {
    return rules.some((r) => r.label_ids != null && r.label_ids.length > 0);
}

export function appliesToBell(appliesTo: NotificationAppliesTo): boolean {
    return appliesTo === 'bell' || appliesTo === 'both';
}

export function appliesToExternal(appliesTo: NotificationAppliesTo): boolean {
    return appliesTo === 'external' || appliesTo === 'both';
}
