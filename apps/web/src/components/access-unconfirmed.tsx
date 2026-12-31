import Link from 'next/link';
import { buttonVariantClassName } from '@/components/button-styles';

/**
 * Shown when the API refuses a page with 503: it re-checks repository access
 * with GitHub before serving one, and GitHub gave no usable answer. Not a
 * 404 -- the reader may well have access -- so it says what happened and
 * that waiting is the fix.
 */
export function AccessUnconfirmed() {
  return (
    <main className="flex flex-1 items-center justify-center px-5 py-24">
      <div className="flex max-w-md flex-col items-start">
        <h1 className="text-title font-semibold tracking-[-0.02em] text-fg">
          Access could not be confirmed
        </h1>
        <p className="mt-3 text-body text-fg-secondary">
          Patchwork checks with GitHub that you can still access a repository before showing it, and
          GitHub did not answer. Reload in a moment to try again.
        </p>
        <Link href="/repositories" className={`mt-8 ${buttonVariantClassName.secondary}`}>
          Back to repositories
        </Link>
      </div>
    </main>
  );
}
