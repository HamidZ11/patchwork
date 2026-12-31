import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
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
  recordUnreadable: false,
  publishRefusal: null,
  failureCategory: null,
  failureReason: null,
  steps: [],
  createdAt: '2026-01-01T00:00:00.000Z',
};
const refusedPublish = {
  id: 'pr-1',
  status: 'REFUSED',
  failureCategory: 'STALE_BASE',
  failureReason: 'The reason it stopped.',
  branchName: null,
  commitSha: null,
  githubPrNumber: null,
  githubPrUrl: null,
  createdAt: '2026-01-02T00:00:00.000Z',
  completedAt: null,
};

/** The real page for a verified fix, rendered from the API's answers. */
async function renderReport(
  options: {
    publish?: object;
    verification?: object;
    viewerCanWrite?: boolean;
    repositoryListed?: boolean;
    error?: string;
    change?: string;
  } = {},
) {
  const analysisRun = {
    id: 'run-1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:00.000Z',
    repositoryFullName: 'acme/widgets',
    commitSha: 'a'.repeat(40),
    evidence: null,
    evidenceUnreadable: false,
    viewerCanWrite: options.viewerCanWrite ?? true,
    assessments: [
      {
        id: 'assessment-0',
        status: 'AFFECTED',
        reason: 'affected',
        coverage: { workspaces: [] },
        findings: [],
        providerChangeTitle: 'A change listed first',
        providerChangeSourceUrl: 'https://example.com',
        migrationRequirement: 'Change it.',
        predicateKind: 'other',
        remediationSupported: false,
        patchAttempts: [],
      },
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
        patchAttempts: [
          {
            id: 'patch-1',
            status: 'GENERATED',
            refusalReason: null,
            failureReason: null,
            changedFiles: ['src/billing.ts'],
            diff: '',
            postconditionResult: [{ name: 'source parses', passed: true, detail: '' }],
            createdAt: '2026-01-01T00:00:00.000Z',
            verificationRuns: [{ ...verificationRun, ...options.verification }],
            pullRequestAttempts: options.publish ? [{ ...refusedPublish, ...options.publish }] : [],
          },
        ],
      },
    ],
  };
  const repositories =
    options.repositoryListed === false
      ? []
      : [{ id: 'repo-1', name: 'widgets', fullName: 'acme/widgets', latestAnalysis: null }];
  vi.mocked(apiFetch).mockImplementation(async (path) =>
    Response.json(path === '/repositories' ? { repositories } : { analysisRun }),
  );
  render(
    await AnalysisRunPage({
      params: Promise.resolve({ id: 'run-1' }),
      searchParams: Promise.resolve({
        change: options.change ?? 'assessment-1',
        ...(options.error && { error: options.error }),
      }),
    }),
  );
}

const publishStage = () => within(screen.getByRole('region', { name: 'Pull request' }));

describe('publishing refused straight away', () => {
  async function destinationAfter(answer: Response) {
    await renderReport();
    vi.mocked(redirect).mockClear();
    vi.mocked(apiFetch).mockResolvedValue(answer);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Create pull request' }));
    await waitFor(() => expect(redirect).toHaveBeenCalled());
    cleanup();
    return vi.mocked(redirect).mock.calls[0]![0];
  }

  it.each([
    [409, 'fix_not_prepared', /not prepared.*“Prepare fix again”/],
    [409, 'verification_not_passed', /has not passed.*“Verify again”/],
    [409, 'fix_has_no_changes', /changes nothing.*“Prepare fix again”/],
    [409, 'fix_changed_since_verified', /not the one that was verified.*“Verify again”/],
    [409, 'forbidden_file', /package or workflow file.*by hand/],
    [409, 'pull_request_closed', /closed without being merged.*Reopen it on GitHub/],
    [409, 'pull_request_merged', /already merged.*“Re-analyse”/],
    [409, 'already_published', /already opened a pull request.*Review that one/],
    [502, 'pull_request_unconfirmed', /could not confirm.*Try again/],
  ])('%s %s: gives the reason and a next step', async (status, code, message) => {
    expect(await destinationAfter(Response.json({ code }, { status }))).toBe(
      `/analysis-runs/run-1?error=${code}&change=assessment-1`,
    );
    await renderReport({ error: code });
    expect(screen.getByText(message).textContent).toMatch(/nothing (new )?was published/i);
  });

  it.each([
    [
      'a refusal with no code',
      () => Response.json({ message: 'customer-secret' }, { status: 409 }),
    ],
    ['a code it does not know', () => Response.json({ code: 'brand_new' }, { status: 409 })],
    ['a run that is gone', () => Response.json({}, { status: 404 })],
    ['a server error that is not JSON', () => new Response('oops', { status: 500 })],
  ])('never returns silently: %s', async (_name, answer) => {
    expect(await destinationAfter(answer())).toBe(
      '/analysis-runs/run-1?error=publish_refused&change=assessment-1',
    );
    await renderReport({ error: 'publish_refused' });
    expect(screen.getByText(/could not be started.*nothing was published.*again/i)).toBeTruthy();
  });

  it('goes back to the change it is about, or the usual one if that is gone', async () => {
    await renderReport({ error: 'publish_refused', change: 'assessment-1' });
    expect(screen.getByRole('tab', { selected: true }).textContent).toMatch(/Invoice.subscription/);
    cleanup();
    await renderReport({ error: 'publish_refused', change: 'not-in-this-report' });
    expect(screen.getByRole('tab', { selected: true }).textContent).toMatch(/listed first/);
  });

  it('shows no error when publishing was queued', async () => {
    expect(await destinationAfter(Response.json({}, { status: 201 }))).toBe('/analysis-runs/run-1');
  });
});

describe('what to do next after publishing is refused', () => {
  const nextAction = () => within(screen.getByRole('region', { name: 'What to do next' }));
  const callsItReady = /ready to publish|can publish it/i;

  it.each([true, false])('is never "ready to publish" (can write: %s)', async (viewerCanWrite) => {
    for (const error of ['publish_refused', 'write_access_required', 'access_unconfirmed']) {
      await renderReport({ error, viewerCanWrite });
      expect(nextAction().queryByText(callsItReady)).toBeNull();
      expect(nextAction().getByText(/did not go through.*top of this report/i)).toBeTruthy();
      cleanup();
    }
  });

  // These refusals come from the saved fix itself, so they still stand when
  // the reader leaves the report and comes back without the error in the URL.
  it.each([
    ['fix_changed_since_verified', true, /not the one that was verified.*Verify it again/i, '06'],
    ['fix_changed_since_verified', false, /not the one that was verified.*Someone with/i, '06'],
    ['forbidden_file', true, /package or workflow file.*by hand/i, '05'],
    ['fix_has_no_changes', true, /cannot publish this fix.*Prepare it again/i, '05'],
    ['brand_new', false, /cannot publish this fix.*Someone with/i, '05'],
  ])('still says why on a later visit: %s, %s', async (code, viewerCanWrite, text, stage) => {
    for (const error of [undefined, code]) {
      await renderReport({ verification: { publishRefusal: code }, viewerCanWrite, error });
      expect(nextAction().queryByText(callsItReady)).toBeNull();
      expect(nextAction().getByText(text)).toBeTruthy();
      expect(nextAction().getByRole('link').getAttribute('href')).toBe(`#stage-${stage}`);
      cleanup();
    }
  });

  it.each(['pull_request_closed', 'pull_request_merged', 'pull_request_unconfirmed'])(
    'does not call the earlier pull request open: %s',
    async (error) => {
      const opened = { status: 'OPENED', failureCategory: null, githubPrNumber: 9 };
      await renderReport({ publish: opened, error });
      expect(nextAction().queryByText(/is open for review/i)).toBeNull();
      expect(nextAction().getByText(/did not go through.*top of this report/i)).toBeTruthy();
    },
  );

  it('leaves the other changes in the report alone', async () => {
    await renderReport({ error: 'publish_refused', change: 'assessment-0' });
    expect(screen.queryByText(/did not go through/i)).toBeNull();
  });
});

describe('publishing refused by the worker', () => {
  it.each([
    ['REFUSED', 'REQUESTER_NOT_PERMITTED', /someone with write access/i],
    ['FAILED', 'GITHUB_PERMISSION_FAILURE', /GitHub App.*settings.*create the pull request again/i],
    ['FAILED', 'GITHUB_RULESET_FAILURE', /rules.*patchwork\/.*create the pull request again/i],
    ['FAILED', 'BRANCH_COLLISION', /prepare the fix again.*new branch/i],
    ['FAILED', 'PATCH_APPLICATION_FAILURE', /prepare the fix again/i],
    ['FAILED', 'GITHUB_API_FAILURE', /create the pull request again.*by hand/i],
    ['FAILED', 'RATE_LIMITED', /wait.*create the pull request again/i],
  ])('%s %s: shows the reason and a next step', async (status, failureCategory, nextStep) => {
    await renderReport({ publish: { status, failureCategory } });
    expect(publishStage().getByText('The reason it stopped.')).toBeTruthy();
    expect(publishStage().getByText(nextStep)).toBeTruthy();
    // What the steps tell the reader to use is really on the page.
    expect(screen.getByRole('button', { name: 'Create pull request' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Prepare fix again' })).toBeTruthy();
  });

  it.each([
    [true, 'Open the repository', '/repositories/repo-1'],
    [false, 'Open your repositories', '/repositories'],
  ])('STALE_BASE: links to where it can be analysed again', async (listed, name, href) => {
    await renderReport({ publish: {}, repositoryListed: listed });
    expect(publishStage().getByText(/analyse it again/i)).toBeTruthy();
    expect(publishStage().getByRole('link', { name }).getAttribute('href')).toBe(href);
  });

  it('sends the reader to the reason instead of calling the fix ready to publish', async () => {
    await renderReport({ publish: {} });
    expect(screen.queryByText(/ready to publish/i)).toBeNull();
    expect(screen.getByText(/last attempt to publish .* did not go through/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See why' }).getAttribute('href')).toBe('#stage-07');
  });

  it('calls it ready again once it was verified after the refusal', async () => {
    await renderReport({
      publish: { failureCategory: 'POLICY_REFUSAL' },
      verification: { createdAt: '2026-01-03T00:00:00.000Z' },
    });
    expect(screen.getByText(/ready to publish/i)).toBeTruthy();
  });

  it('adds no next step while publishing is still under way', async () => {
    await renderReport({ publish: { status: 'RUNNING', failureCategory: null } });
    expect(publishStage().queryByText(/again/i)).toBeNull();
    expect(screen.queryByText(/did not go through/i)).toBeNull();
  });
});
