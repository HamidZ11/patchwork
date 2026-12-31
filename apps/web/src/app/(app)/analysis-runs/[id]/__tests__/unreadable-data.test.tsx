import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { redirect } from 'next/navigation';
import { apiFetch } from '@/lib/api';
import AnalysisRunPage from '../page';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: vi.fn() }));

afterEach(cleanup);

/** The real page, rendered from the answers the API gives for a run. */
async function renderReport(options: {
  run?: object;
  assessment?: object;
  repositoryListed?: boolean;
  error?: string;
}) {
  const analysisRun = {
    id: 'run-1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
    repositoryFullName: 'acme/widgets',
    commitSha: 'a'.repeat(40),
    evidence: null,
    evidenceUnreadable: false,
    viewerCanWrite: true,
    assessments: [
      {
        id: 'assessment-1',
        status: 'AFFECTED',
        reason: 'affected',
        coverage: { workspaces: [] },
        findings: [],
        providerChangeTitle: 'Removes Invoice.subscription',
        providerChangeSourceUrl: 'https://example.com',
        migrationRequirement: 'Use parent.',
        predicateKind: 'test',
        remediationSupported: true,
        patchAttempts: [],
        ...options.assessment,
      },
    ],
    ...options.run,
  };
  const repositories = options.repositoryListed
    ? [{ id: 'repo-1', name: 'widgets', fullName: 'acme/widgets', latestAnalysis: null }]
    : [];
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    Response.json(path === '/repositories' ? { repositories } : { analysisRun }),
  );
  render(
    await AnalysisRunPage({
      params: Promise.resolve({ id: 'run-1' }),
      searchParams: Promise.resolve(options.error ? { error: options.error } : {}),
    }),
  );
}

describe('a report whose saved Stripe details cannot be read', () => {
  it.each([
    [true, 'Open the repository', '/repositories/repo-1'],
    [false, 'Open your repositories', '/repositories'],
  ])('says so and links to where it can be analysed again', async (listed, name, href) => {
    await renderReport({ run: { evidenceUnreadable: true }, repositoryListed: listed });
    expect(screen.getByText(/saved Stripe details .*cannot be read/i)).toBeTruthy();
    expect(screen.getByRole('link', { name }).getAttribute('href')).toBe(href);
  });

  // The API already shows a "Not affected" result as UNCERTAIN here, and keeps
  // an AFFECTED one. The notice may only describe results that are on screen.
  it.each([
    ['AFFECTED', false, true],
    ['UNCERTAIN', true, false],
  ])('describes only the results on screen: %s', async (status, uncertain, affected) => {
    await renderReport({ run: { evidenceUnreadable: true }, assessment: { status } });
    const notice = screen.getByText(/saved Stripe details .*cannot be read/i).textContent;
    expect(/“Not affected” results now show as Uncertain/.test(notice!)).toBe(uncertain);
    expect(/“Affected” results were saved earlier and cannot be rechecked/.test(notice!)).toBe(
      affected,
    );
    expect(notice).not.toMatch(/relied on them/);
  });

  it('does not offer an AI explanation of evidence that cannot be read', async () => {
    await renderReport({ run: { evidenceUnreadable: true } });
    expect(screen.queryByRole('button', { name: /explain/i })).toBeNull();
  });

  it('says nothing when they can be read', async () => {
    await renderReport({});
    expect(screen.queryByText(/cannot be read/i)).toBeNull();
    expect(screen.getByRole('button', { name: /explain/i })).toBeTruthy();
  });
});

const verificationRun = {
  id: 'verification-1',
  status: 'PASSED',
  recordUnreadable: false,
  failureCategory: null,
  failureReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  steps: [
    {
      sequence: 1,
      kind: 'test',
      command: 'npm run test',
      status: 'PASSED',
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      stdoutExcerpt: null,
      stderrExcerpt: null,
      truncated: false,
    },
  ],
};
const patchAttempt = {
  id: 'patch-1',
  status: 'GENERATED',
  refusalReason: null,
  failureReason: null,
  changedFiles: ['src/billing.ts'],
  diff: '',
  postconditionResult: [{ name: 'source parses', passed: true, detail: 'src/billing.ts' }] as
    object[] | null,
  createdAt: '2026-01-01T00:00:00.000Z',
  verificationRuns: [verificationRun] as object[],
  pullRequestAttempts: [] as object[],
};
const withRun = (run: object) => ({
  assessment: {
    patchAttempts: [{ ...patchAttempt, verificationRuns: [{ ...verificationRun, ...run }] }],
  },
});

describe('a passed verification whose saved record cannot be read', () => {
  it('is not shown as passed, cannot be published, and offers "Verify again"', async () => {
    await renderReport(withRun({ recordUnreadable: true }));
    expect(screen.getAllByText(/verification record cannot be read/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/verification passed|passed runtime verification and/i)).toBeNull();
    expect(screen.queryByText('npm run test')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create pull request' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Verify again' })).toBeTruthy();
  });

  it('is told apart from one that can be read', async () => {
    await renderReport(withRun({}));
    expect(screen.queryByText(/cannot be read/i)).toBeNull();
    expect(screen.getByText('Runtime verification passed')).toBeTruthy();
    expect(screen.getByText('npm run test')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create pull request' })).toBeTruthy();
  });

  it('tells a read-only viewer who can verify it again', async () => {
    await renderReport({ run: { viewerCanWrite: false }, ...withRun({ recordUnreadable: true }) });
    expect(screen.queryByRole('button', { name: 'Verify again' })).toBeNull();
    expect(screen.getByText(/verification record cannot be read.*write access/i)).toBeTruthy();
  });
});

describe('publishing refused after the page was loaded', () => {
  it.each([
    ['verification_unreadable', /nothing was published.*verify again/i],
    ['fix_checks_unreadable', /nothing was published.*prepare fix again/i],
  ])('says why and what to press: %s', async (code, message) => {
    await renderReport(withRun({}));
    vi.mocked(redirect).mockClear();
    vi.mocked(apiFetch).mockResolvedValue(Response.json({ code }, { status: 409 }));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Create pull request' }));
    await waitFor(() =>
      expect(redirect).toHaveBeenCalledWith(
        `/analysis-runs/run-1?error=${code}&change=assessment-1`,
      ),
    );
    cleanup();

    await renderReport({ error: code });
    expect(screen.getByText(message)).toBeTruthy();
  });
});

describe('a prepared fix whose saved check results cannot be read', () => {
  const unreadable = {
    assessment: { patchAttempts: [{ ...patchAttempt, postconditionResult: null }] },
  };

  it('is not shown as validated or ready, and offers "Prepare fix again"', async () => {
    await renderReport(unreadable);
    expect(screen.getAllByText(/check results .*cannot be read/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/static validation passed|ready to publish/i)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create pull request' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Prepare fix again' })).toBeTruthy();
  });

  it('is told apart from one that can be read', async () => {
    await renderReport(withRun({}));
    expect(screen.getByText('Static validation passed')).toBeTruthy();
    expect(screen.getByText(/ready to publish/i)).toBeTruthy();
    expect(screen.queryByText(/cannot be read/i)).toBeNull();
  });

  it('tells a read-only viewer who can prepare it again', async () => {
    await renderReport({ run: { viewerCanWrite: false }, ...unreadable });
    expect(screen.queryByRole('button', { name: 'Prepare fix again' })).toBeNull();
    expect(screen.getByText(/check results .*cannot be read.*write access/i)).toBeTruthy();
  });
});
