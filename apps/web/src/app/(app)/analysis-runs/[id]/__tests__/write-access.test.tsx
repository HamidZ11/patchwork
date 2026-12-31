import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { redirect } from 'next/navigation';
import { apiFetch } from '@/lib/api';
import AnalysisRunPage from '../page';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: vi.fn() }));

afterEach(cleanup);

const verificationRun = {
  id: 'verification-1',
  status: 'PASSED',
  failureCategory: null,
  failureReason: null,
  steps: [],
  createdAt: '2026-01-01T00:00:00.000Z',
};
const patchAttempt = {
  id: 'patch-1',
  status: 'GENERATED',
  refusalReason: null,
  failureReason: null,
  changedFiles: [],
  diff: '',
  postconditionResult: [{ name: 'source parses', passed: true, detail: 'src/billing.ts' }],
  createdAt: '2026-01-01T00:00:00.000Z',
  verificationRuns: [] as object[],
  pullRequestAttempts: [] as object[],
};

/** The real page, rendered from one API answer. */
async function renderReport(options: {
  viewerCanWrite: boolean;
  patchAttempts: object[];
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
    viewerCanWrite: options.viewerCanWrite,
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
        patchAttempts: options.patchAttempts,
      },
    ],
  };
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    Response.json(path === '/repositories' ? { repositories: [] } : { analysisRun }),
  );
  render(
    await AnalysisRunPage({
      params: Promise.resolve({ id: 'run-1' }),
      searchParams: Promise.resolve(options.error ? { error: options.error } : {}),
    }),
  );
}

const ACTIONS =
  /^(prepare fix|prepare fix again|verify in sandbox|verify again|create pull request)$/i;
const actionButtons = () =>
  screen.queryAllByRole('button', { name: ACTIONS }).map((button) => button.textContent);

const STAGES = [
  { stage: 'nothing prepared yet', patchAttempts: [], offered: ['Prepare fix'] },
  {
    stage: 'a prepared fix',
    patchAttempts: [patchAttempt],
    offered: ['Prepare fix again', 'Verify in sandbox'],
  },
  {
    stage: 'a verified fix',
    patchAttempts: [{ ...patchAttempt, verificationRuns: [verificationRun] }],
    offered: ['Prepare fix again', 'Verify again', 'Create pull request'],
  },
  {
    stage: 'a failed publish',
    patchAttempts: [
      {
        ...patchAttempt,
        verificationRuns: [verificationRun],
        pullRequestAttempts: [
          {
            id: 'pr-1',
            status: 'REFUSED',
            failureCategory: 'REQUESTER_NOT_PERMITTED',
            failureReason: 'GitHub says @octo does not have write access.',
            branchName: null,
            commitSha: null,
            githubPrNumber: null,
            githubPrUrl: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            completedAt: null,
          },
        ],
      },
    ],
    offered: ['Prepare fix again', 'Verify again', 'Create pull request'],
  },
];

describe('report actions follow write access', () => {
  it.each(STAGES)('offers the actions to a writer with $stage', async (stage) => {
    await renderReport({ viewerCanWrite: true, patchAttempts: stage.patchAttempts });
    expect(actionButtons()).toEqual(stage.offered);
    expect(screen.queryByText(/you have read access/i)).toBeNull();
  });

  it.each(STAGES)('tells a read-only viewer why, with no button, with $stage', async (stage) => {
    await renderReport({ viewerCanWrite: false, patchAttempts: stage.patchAttempts });
    expect(actionButtons()).toEqual([]);
    expect(screen.getAllByText(/needs? write access/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/you have read access/i).length).toBeGreaterThan(0);
  });

  it('names the reason when the worker refused because of the requester’s access', async () => {
    await renderReport({ viewerCanWrite: true, patchAttempts: STAGES[3]!.patchAttempts });
    expect(screen.getByText('The person who asked does not have write access')).toBeTruthy();
    expect(screen.getByText('GitHub says @octo does not have write access.')).toBeTruthy();
  });

  it('says so when an action was refused after the page was loaded', async () => {
    await renderReport({
      viewerCanWrite: false,
      patchAttempts: [],
      error: 'write_access_required',
    });
    expect(screen.getByText(/nothing was started/i).textContent).toMatch(/write access/i);
  });

  it.each([
    [403, '/analysis-runs/run-1?error=write_access_required'],
    [503, '/analysis-runs/run-1?error=access_unconfirmed'],
    [201, '/analysis-runs/run-1'],
  ])('returns to the report after an action answered with %s', async (status, destination) => {
    const user = userEvent.setup();
    for (const [name, patchAttempts] of [
      ['Prepare fix', []],
      ['Verify in sandbox', [patchAttempt]],
      ['Create pull request', [{ ...patchAttempt, verificationRuns: [verificationRun] }]],
    ] as const) {
      vi.mocked(redirect).mockClear();
      await renderReport({ viewerCanWrite: true, patchAttempts: [...patchAttempts] });
      vi.mocked(apiFetch).mockResolvedValue(Response.json({}, { status }));
      await user.click(screen.getByRole('button', { name }));
      // A refused publish also goes back to the change it is about.
      const change =
        name === 'Create pull request' && destination.includes('?') ? '&change=assessment-1' : '';
      await waitFor(() => expect(redirect).toHaveBeenCalledWith(destination + change));
      cleanup();
    }
  });
});
