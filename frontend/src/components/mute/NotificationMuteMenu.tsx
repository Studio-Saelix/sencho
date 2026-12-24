import { MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useNodes } from '@/context/NodeContext';
import { createMuteFromNotification, type BellMuteMode } from '@/lib/muteRules';
import { namedOwnNodeId } from '@/lib/ownNode';
import type { NotificationItem } from '@/components/dashboard/types';
import { cardActionLabel } from '@/lib/a11yLabels';

/**
 * Mute shortcuts for one notification row. Shared by the bell and Home's
 * Recent alerts so both create the same rules through one handler. Creating a
 * rule is an admin action, so callers render this only for an admin.
 *
 * Clicks are stopped at the trigger and the menu: the menu content is portaled
 * but React still bubbles its events to the row, and Home's Recent alerts rows navigate on click.
 */
export function NotificationMuteMenu({ notif, name }: {
    notif: NotificationItem;
    /** The row's name, which keeps one row's menu apart from the next. */
    name: string;
}) {
    const { nodes } = useNodes();
    const mute = (mode: BellMuteMode) => void createMuteFromNotification(notif, mode, namedOwnNodeId(nodes));
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon"
                    className="h-6 w-6"
                    title="Mute options"
                    aria-label={cardActionLabel('Mute options', name)}
                    onClick={(e) => e.stopPropagation()}
                >
                    <MoreHorizontal className="h-3 w-3" strokeWidth={1.5} />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52" onClick={(e) => e.stopPropagation()}>
                {notif.category ? (
                    <DropdownMenuItem onClick={() => mute('category')}>
                        Mute this category
                    </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onClick={() => mute('similar')}>
                    Mute notifications like this
                </DropdownMenuItem>
                {notif.stack_name ? (
                    <DropdownMenuItem onClick={() => mute('stack')}>
                        Mute this stack
                    </DropdownMenuItem>
                ) : null}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
