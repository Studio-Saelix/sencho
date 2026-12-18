/** One-line note under a cron field when the schedule checker chunk could not load. */
export function CronCheckerNotice() {
  return (
    <p className="text-xs text-muted-foreground">
      Could not load the schedule checker. The server still checks the expression when you save. No preview is shown.
    </p>
  );
}
