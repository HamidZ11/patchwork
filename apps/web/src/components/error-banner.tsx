const ERROR_MESSAGES: Record<string, string> = {
  oauth_denied: 'GitHub sign-in was cancelled.',
  oauth_failed: 'Something went wrong signing in with GitHub. Please try again.',
  install_failed: 'Something went wrong connecting your GitHub account. Please try again.',
  install_state_invalid: 'That connection link expired or was already used. Please try again.',
  install_not_permitted:
    'GitHub did not confirm that your account can access that installation, so it was not connected.',
  install_pending_approval:
    'Your GitHub organization requires admin approval before Patchwork can access repositories. Ask an admin to approve the request.',
  access_unconfirmed:
    'GitHub could not confirm your access to that repository just now, so nothing was started. Try again shortly.',
  write_access_required:
    'That needs write access to the repository on GitHub, which your account does not have right now, so nothing was started.',
  verification_unreadable:
    'The saved verification record cannot be read, so nothing was published. Use “Verify again” to replace it.',
  fix_checks_unreadable:
    'The saved check results for this fix cannot be read, so nothing was published. Use “Prepare fix again”, then verify it.',
  fix_not_prepared:
    'This fix was not prepared successfully, so nothing was published. Use “Prepare fix again”, then verify it.',
  verification_not_passed:
    'This fix has not passed its sandbox verification, so nothing was published. Check what failed under Verification, then use “Verify again”.',
  fix_has_no_changes:
    'This fix changes nothing, so nothing was published. Use “Prepare fix again”, then verify it.',
  fix_changed_since_verified:
    'This fix is not the one that was verified, so nothing was published. Use “Verify again”.',
  forbidden_file:
    'This fix changes a package or workflow file, which Patchwork never publishes automatically, so nothing was published. Make the change by hand, using the diff in the candidate patch.',
  pull_request_closed:
    'The pull request for this fix was closed without being merged, and Patchwork cannot open it a second time, so nothing new was published. Reopen it on GitHub if you still want it.',
  pull_request_merged:
    'The pull request for this fix was already merged, so nothing new was published. Open the repository and use “Re-analyse” to check the merged code.',
  already_published:
    'Patchwork already opened a pull request for this change from an earlier fix, so nothing new was published. Review that one on GitHub.',
  pull_request_unconfirmed:
    'GitHub could not confirm whether the earlier pull request is still open, so nothing new was published. Try again shortly.',
  publish_refused:
    'Publishing could not be started, so nothing was published. Reload the report and try again.',
  analysis_failed: 'Something went wrong analysing that repository. Please try again.',
  impact_assessment_failed:
    'The repository was analysed, but checking Stripe impact failed. Try analysing again.',
};

const DEFAULT_MESSAGE = 'Something went wrong. Please try again.';

/** Whether a code from the API is one the reader can be given a reason for. */
export function hasErrorMessage(code: unknown): code is string {
  return typeof code === 'string' && Object.hasOwn(ERROR_MESSAGES, code);
}

export function WarningNotice({ children }: { children: React.ReactNode }) {
  return (
    <div className="border-warning-rule bg-warning-surface text-warning-fg w-full max-w-md rounded-md border px-4 py-3 text-sm">
      {children}
    </div>
  );
}

export function ErrorBanner({ code }: { code?: string }) {
  if (!code) return null;
  return <WarningNotice>{ERROR_MESSAGES[code] ?? DEFAULT_MESSAGE}</WarningNotice>;
}
