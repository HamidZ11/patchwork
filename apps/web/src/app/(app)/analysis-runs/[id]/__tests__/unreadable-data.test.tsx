import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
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
      searchParams: Promise.resolve({}),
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
