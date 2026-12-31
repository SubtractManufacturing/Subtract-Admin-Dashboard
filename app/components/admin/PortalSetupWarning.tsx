/** Shown before anyone is invited to a portal they could not sign in to. */
export default function PortalSetupWarning({ problem }: { problem: string | null }) {
  if (!problem) return null;
  return (
    <div
      role="note"
      aria-label="Portal setup"
      className="my-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200"
    >
      <p className="font-medium">Portal invitations are unavailable</p>
      <p className="mt-1">Contact the person who manages Subtract for your team.</p>
      <details className="mt-2">
        <summary className="cursor-pointer">Technical details</summary>
        <p className="mt-1 break-words">
          {problem} Then restart the app. Setup steps are in docs/portal-auth.md.
        </p>
      </details>
    </div>
  );
}
