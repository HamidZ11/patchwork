import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { apiFetch } from '@/lib/api';
import RepositoryPage from '../page';

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: vi.fn() }));

afterEach(cleanup);

async function renderRepository(verdicts: string[], evidenceUnreadable: boolean) {
  const repository = {
    id: 'repo-1',
    owner: 'acme',
    name: 'widgets',
    fullName: 'acme/widgets',
    isPrivate: false,
    defaultBranch: 'main',
    latestAnalysis: {
      analysisRunId: 'run-1',
      commitSha: 'a'.repeat(40),
      status: 'completed',
      startedAt: '2026-01-01T00:00:00.000Z',
      completedAt: '2026-01-01T00:00:00.000Z',
      stripe: null,
      evidenceUnreadable,
      latestImpactAssessments: verdicts.map((status, index) => ({
        providerChangeTitle: `Change ${index}`,
        status,
        reason: 'reason',
        findings: [],
      })),
    },
  };
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ repositories: [repository] }));
  render(
    await RepositoryPage({
      params: Promise.resolve({ id: 'repo-1' }),
      searchParams: Promise.resolve({}),
    }),
  );
}

describe('a repository whose saved analysis cannot be read', () => {
  it.each([
    ['with verdicts', ['AFFECTED', 'UNCERTAIN'], 'Re-analyse'],
    ['with no verdicts', [], 'Retry analysis'],
  ])('says so and offers a button that exists, %s', async (_name, verdicts, button) => {
    await renderRepository(verdicts, true);
    expect(screen.getByText('Could not be read')).toBeTruthy();
    expect(screen.queryByText('Not detected')).toBeNull();
    expect(screen.getByText(/saved analysis cannot be read/i).textContent).toContain(button);
    expect(screen.getByRole('button', { name: button })).toBeTruthy();
  });

  it('still says "Not detected" when the analysis was read and found no Stripe', async () => {
    await renderRepository(['NOT_AFFECTED'], false);
    expect(screen.getByText('Not detected')).toBeTruthy();
    expect(screen.queryByText(/cannot be read/i)).toBeNull();
  });
});
