import { cn } from "@/lib/utils";

export const ICON_OPEN = "thread-review-open";
export const ICON_STALE = "thread-review-stale";
export const ICON_DONE = "thread-review-done";

export function ThreadReviewOpenIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", className)}
      style={{ color: "var(--warning, #e3a024)" }}
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="8" cy="8" r="2.2" fill="currentColor" />
    </svg>
  );
}

export function ThreadReviewStaleIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", className)}
      style={{ color: "var(--destructive, #f85149)" }}
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="8" cy="8" r="2.2" fill="currentColor" />
    </svg>
  );
}

export function ThreadReviewDoneIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", className)}
      style={{ color: "var(--success, #3fb950)" }}
    >
      <path
        d="M3.2 8.4L6.4 11.6L12.8 4.4"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
