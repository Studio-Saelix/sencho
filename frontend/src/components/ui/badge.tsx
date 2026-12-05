import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"

const badgeVariants = cva(
  "inline-flex items-center rounded-md border font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2",
  {
    variants: {
      variant: {
        default:
          "border-transparent bg-primary text-primary-foreground shadow hover:bg-primary/80",
        secondary:
          "border-transparent bg-secondary text-secondary-foreground hover:bg-secondary/80",
        destructive:
          "border-transparent bg-destructive text-destructive-foreground shadow hover:bg-destructive/80",
        outline: "text-foreground",
        muted:
          "border-card-border/40 bg-muted text-muted-foreground hover:bg-muted",
        // Tinted status tones own their hover as well as their resting
        // background, so a pointer over them keeps the tone instead of
        // falling back to the default variant's primary hover. They also
        // carry the default variant's shadow, since callers migrated from it
        // and should keep their resting lift. A caller that never had the
        // shadow opts out with `shadow-none`.
        success:
          "border-success/30 bg-success-muted text-success shadow hover:bg-success-muted",
        warning:
          "border-warning/30 bg-warning/15 text-warning shadow hover:bg-warning/15",
        brand:
          "border-brand/30 bg-brand/15 text-brand shadow hover:bg-brand/15",
      },
      size: {
        default: "px-2.5 py-0.5 text-xs",
        compact: "h-4 px-1.5 py-0 text-[10px] shrink-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface BadgeProps
  extends React.HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, size, ...props }: BadgeProps) {
  return (
    <div className={cn(badgeVariants({ variant, size }), className)} {...props} />
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export { Badge, badgeVariants }
