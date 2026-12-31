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
  analysis_failed: 'Something went wrong analysing that repository. Please try again.',
  impact_assessment_failed:
    'The repository was analysed, but checking Stripe impact failed. Try analysing again.',
};

const DEFAULT_MESSAGE = 'Something went wrong. Please try again.';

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
