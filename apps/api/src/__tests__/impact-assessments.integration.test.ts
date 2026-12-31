import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { loadEnv } from '@patchwork/config';
import { createDbClient, schema, type DbClient } from '@patchwork/db';
import { buildApp } from '../app.js';
import { createSession } from '../auth/sessions.js';
import { findOrCreateUserByGitHubProfile } from '../auth/users.js';
import type { GitHubInstallationInfo, GitHubRepository } from '@patchwork/github';
import { upsertInstallationAndRepositories } from '../github/persistence.js';
import { upsertProviderChangeAndRuleVersion } from '../analysis/impact-persistence.js';
import { STRIPE_BASIL_RETRIEVE_UPCOMING_RULE } from '../analysis/impact/rules/stripe-basil-retrieve-upcoming.js';
import { STRIPE_CLOVER_SCHEDULE_ITERATIONS_RULE } from '../analysis/impact/rules/stripe-clover-schedule-iterations.js';
import {
  captureErrorLogs,
  everyoneCanWrite,
  fakeGitHubAppAuth,
  fakeGitHubClientWithArchive,
  testAppDeps,
  uniqueGithubId,
} from './fixtures.js';

const STRIPE_IMPORT = "import Stripe from 'stripe';";

function affectedFixtureFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ dependencies: { stripe: '^18.0.0' } }),
    'package-lock.json': JSON.stringify({
      packages: { '': {}, 'node_modules/stripe': { version: '18.2.0' } },
    }),
    'src/billing.ts': [
      STRIPE_IMPORT,
      "const stripe = new Stripe('sk_test');",
      'stripe.invoices.retrieveUpcoming({ customer: "cus_1" });',
    ].join('\n'),
  };
}

function notAffectedFixtureFiles(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ dependencies: { stripe: '^18.0.0' } }),
    'package-lock.json': JSON.stringify({
      packages: { '': {}, 'node_modules/stripe': { version: '18.2.0' } },
    }),
    'src/billing.ts': [
      STRIPE_IMPORT,
      "const stripe = new Stripe('sk_test');",
      'stripe.invoices.createPreview({});',
    ].join('\n'),
  };
}

// Requires a reachable, migrated PostgreSQL instance (see docs/testing.md).
// Each test uses unique GitHub ids and cleans up exactly the rows it created.
describe('impact assessments (real database)', () => {
  const env = loadEnv();
  const db: DbClient = createDbClient(env.DATABASE_URL);

  afterAll(async () => {
    await db.close();
  });

  async function createAuthenticatedUser(): Promise<{ cookie: string; userId: string }> {
    const githubUserId = uniqueGithubId();
    const user = await findOrCreateUserByGitHubProfile(db.db, {
      id: githubUserId,
      login: `test-user-${githubUserId}`,
      avatarUrl: null,
    });
    const { token } = await createSession(db.db, user.id);
    return { cookie: `patchwork_session=${token}`, userId: user.id };
  }

  async function cleanupUser(userId: string): Promise<void> {
    const installations = await db.db
      .select({ id: schema.githubInstallations.id })
      .from(schema.githubInstallations)
      .where(eq(schema.githubInstallations.connectedByUserId, userId));

    for (const installation of installations) {
      const repos = await db.db
        .select({ id: schema.repositories.id })
        .from(schema.repositories)
        .where(eq(schema.repositories.installationId, installation.id));
      for (const repo of repos) {
        const snapshots = await db.db
          .select({ id: schema.repositorySnapshots.id })
          .from(schema.repositorySnapshots)
          .where(eq(schema.repositorySnapshots.repositoryId, repo.id));
        for (const snapshot of snapshots) {
          const runs = await db.db
            .select({ id: schema.analysisRuns.id })
            .from(schema.analysisRuns)
            .where(eq(schema.analysisRuns.repositorySnapshotId, snapshot.id));
          for (const run of runs) {
            await db.db
              .delete(schema.impactAssessments)
              .where(eq(schema.impactAssessments.analysisRunId, run.id));
          }
          await db.db
            .delete(schema.analysisRuns)
            .where(eq(schema.analysisRuns.repositorySnapshotId, snapshot.id));
        }
      }
    }

    await db.db
      .delete(schema.githubInstallations)
      .where(eq(schema.githubInstallations.connectedByUserId, userId));
    await db.db.delete(schema.users).where(eq(schema.users.id, userId));
  }

  async function connectRepository(userId: string): Promise<{ repositoryId: string }> {
    const installationId = uniqueGithubId();
    const installation: GitHubInstallationInfo = {
      id: installationId,
      accountType: 'User',
      accountId: uniqueGithubId(),
      accountLogin: 'octocat',
    };
    const repository: GitHubRepository = {
      id: uniqueGithubId(),
      owner: 'octocat',
      name: 'hello-world',
      fullName: 'octocat/hello-world',
      isPrivate: false,
      defaultBranch: 'main',
      userCanWrite: true,
    };

    await upsertInstallationAndRepositories(db.db, {
      installation,
      repositories: [repository],
      connectedByUserId: userId,
    });

    const [row] = await db.db
      .select({ id: schema.repositories.id })
      .from(schema.repositories)
      .where(eq(schema.repositories.githubRepositoryId, repository.id));
    if (!row) throw new Error('failed to set up test repository');
    return { repositoryId: row.id };
  }

  async function triggerAnalysis(
    cookie: string,
    repositoryId: string,
    files: Record<string, string>,
  ): Promise<{ app: ReturnType<typeof buildApp>; analysisRunId: string }> {
    const githubClient = fakeGitHubClientWithArchive(files, {
      getBranchCommitSha: async () => 'a'.repeat(40),
    });
    const app = buildApp(testAppDeps({ db, githubClient, githubAppAuth: fakeGitHubAppAuth() }));
    const response = await app.inject({
      method: 'POST',
      url: `/repositories/${repositoryId}/analyses`,
      headers: { cookie },
    });
    const body = response.json() as { analysisRun: { id: string } };
    return { app, analysisRunId: body.analysisRun.id };
  }

  it('returns 401 without a session', async () => {
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({
      method: 'POST',
      url: `/analysis-runs/${crypto.randomUUID()}/impact-assessments`,
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns 404 for an analysis run connected by a different user, without leaking its existence', async () => {
    const { cookie: ownerCookie, userId: ownerId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(ownerId);
    const { analysisRunId } = await triggerAnalysis(
      ownerCookie,
      repositoryId,
      affectedFixtureFiles(),
    );

    const { cookie: otherCookie, userId: otherUserId } = await createAuthenticatedUser();
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({
      method: 'POST',
      url: `/analysis-runs/${analysisRunId}/impact-assessments`,
      headers: { cookie: otherCookie },
    });

    expect(response.statusCode).toBe(404);
    await cleanupUser(otherUserId);
    await cleanupUser(ownerId);
  });

  it('returns 409 when the analysis run has no evidence (archive acquisition failed)', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);

    const githubClient = fakeGitHubClientWithArchive(affectedFixtureFiles(), {
      getBranchCommitSha: async () => 'a'.repeat(40),
      downloadRepositoryArchive: async () => {
        throw new Error('archive download failed');
      },
    });
    const app = buildApp(testAppDeps({ db, githubClient, githubAppAuth: fakeGitHubAppAuth() }));
    const trigger = await app.inject({
      method: 'POST',
      url: `/repositories/${repositoryId}/analyses`,
      headers: { cookie },
    });
    const { analysisRun } = trigger.json() as { analysisRun: { id: string; status: string } };
    expect(analysisRun.status).toBe('failed');

    const response = await app.inject({
      method: 'POST',
      url: `/analysis-runs/${analysisRun.id}/impact-assessments`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(409);

    await cleanupUser(userId);
  });

  it('persists an AFFECTED assessment with a Finding for a real matching fixture', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysis(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );

    const response = await app.inject({
      method: 'POST',
      url: `/analysis-runs/${analysisRunId}/impact-assessments`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      impactAssessments: {
        status: string;
        providerChange: { title: string; sourceUrl: string };
        findings: { sourceFile: string; matchedSymbol: string }[];
      }[];
    };
    // Every registered rule is evaluated -- only the retrieveUpcoming rule
    // should come back AFFECTED for this fixture, the rest NOT_AFFECTED.
    expect(body.impactAssessments).toHaveLength(4);
    const retrieveUpcomingAssessment = body.impactAssessments.find(
      (a) => a.providerChange.title === STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.title,
    );
    expect(retrieveUpcomingAssessment?.status).toBe('AFFECTED');
    expect(retrieveUpcomingAssessment?.findings).toEqual([
      expect.objectContaining({
        sourceFile: 'src/billing.ts',
        matchedSymbol: 'stripe.invoices.retrieveUpcoming',
      }),
    ]);
    // The schedule-iterations rule's boundary (SDK v19 / 2025-09-30) can't
    // be resolved from this fixture's evidence (SDK 18.2.0, no explicit
    // apiVersion) -- applicability is genuinely UNKNOWN, which correctly
    // caps the result at UNCERTAIN rather than guessing NOT_AFFECTED.
    const scheduleIterationsAssessment = body.impactAssessments.find(
      (a) => a.providerChange.title === STRIPE_CLOVER_SCHEDULE_ITERATIONS_RULE.providerChange.title,
    );
    expect(scheduleIterationsAssessment?.status).toBe('UNCERTAIN');
    expect(
      body.impactAssessments
        .filter((a) => a !== retrieveUpcomingAssessment && a !== scheduleIterationsAssessment)
        .every((a) => a.status === 'NOT_AFFECTED'),
    ).toBe(true);

    const assessments = await db.db
      .select()
      .from(schema.impactAssessments)
      .where(eq(schema.impactAssessments.analysisRunId, analysisRunId));
    expect(assessments).toHaveLength(4);
    const affected = assessments.filter((a) => a.status === 'AFFECTED');
    expect(affected).toHaveLength(1);

    const findings = await db.db
      .select()
      .from(schema.impactFindings)
      .where(eq(schema.impactFindings.impactAssessmentId, affected[0]!.id));
    expect(findings).toHaveLength(1);

    await cleanupUser(userId);
  });

  it('persists a NOT_AFFECTED assessment for a fixture that never calls retrieveUpcoming', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysis(
      cookie,
      repositoryId,
      notAffectedFixtureFiles(),
    );

    const response = await app.inject({
      method: 'POST',
      url: `/analysis-runs/${analysisRunId}/impact-assessments`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      impactAssessments: {
        status: string;
        providerChange: { title: string };
        findings: unknown[];
      }[];
    };
    expect(body.impactAssessments).toHaveLength(4);
    expect(body.impactAssessments.every((a) => a.findings.length === 0)).toBe(true);
    // Same applicability gap as above: the schedule-iterations rule's
    // boundary can't be resolved from this fixture's evidence, so it
    // correctly abstains as UNCERTAIN rather than claiming NOT_AFFECTED.
    const scheduleIterationsAssessment = body.impactAssessments.find(
      (a) => a.providerChange.title === STRIPE_CLOVER_SCHEDULE_ITERATIONS_RULE.providerChange.title,
    );
    expect(scheduleIterationsAssessment?.status).toBe('UNCERTAIN');
    expect(
      body.impactAssessments
        .filter((a) => a !== scheduleIterationsAssessment)
        .every((a) => a.status === 'NOT_AFFECTED'),
    ).toBe(true);

    await cleanupUser(userId);
  });

  it('re-triggering the same analysis run converges to one assessment row (upsert, findings replaced)', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysis(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.inject({
        method: 'POST',
        url: `/analysis-runs/${analysisRunId}/impact-assessments`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(201);
    }

    const assessments = await db.db
      .select()
      .from(schema.impactAssessments)
      .where(eq(schema.impactAssessments.analysisRunId, analysisRunId));
    expect(assessments).toHaveLength(4); // one row per rule, upserted not duplicated

    const affected = assessments.find((a) => a.status === 'AFFECTED');
    expect(affected).toBeDefined();

    const findings = await db.db
      .select()
      .from(schema.impactFindings)
      .where(eq(schema.impactFindings.impactAssessmentId, affected!.id));
    expect(findings).toHaveLength(1); // not duplicated across the two triggers

    await cleanupUser(userId);
  });

  describe('when the saved evidence cannot be read', () => {
    const cutOff = { schemaVersion: 1, installedSdks: [], clientVersions: [] };

    async function savedVerdicts(analysisRunId: string) {
      return db.db
        .select({
          id: schema.impactAssessments.id,
          status: schema.impactAssessments.status,
          reason: schema.impactAssessments.reason,
        })
        .from(schema.impactAssessments)
        .where(eq(schema.impactAssessments.analysisRunId, analysisRunId))
        .orderBy(schema.impactAssessments.id);
    }

    it('cut-off evidence never turns an affected repository into "Not affected"', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { app, analysisRunId } = await triggerAnalysis(
        cookie,
        repositoryId,
        affectedFixtureFiles(),
      );
      const assess = () =>
        app.inject({
          method: 'POST',
          url: `/analysis-runs/${analysisRunId}/impact-assessments`,
          headers: { cookie },
        });
      await assess();
      const before = await savedVerdicts(analysisRunId);
      expect(before.map((verdict) => verdict.status)).toContain('AFFECTED');

      await db.db
        .update(schema.analysisEvidence)
        .set({ evidence: cutOff })
        .where(eq(schema.analysisEvidence.analysisRunId, analysisRunId));
      const response = await assess();

      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        message: 'The saved analysis cannot be read. Analyse the repository again.',
      });
      expect(await savedVerdicts(analysisRunId)).toEqual(before);

      await cleanupUser(userId);
    });

    it.each([
      ['cut off', cutOff],
      ['a newer version', { ...cutOff, schemaVersion: 2 }],
      ['not an object', 'customer-secret'],
      [
        'a wrong field',
        { ...cutOff, installedSdks: [{ packageName: 'customer-secret', resolvedVersion: 18 }] },
      ],
    ])('saves no verdict and logs the fields, not the contents: %s', async (_name, evidence) => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { analysisRunId } = await triggerAnalysis(cookie, repositoryId, affectedFixtureFiles());
      await db.db
        .update(schema.analysisEvidence)
        .set({ evidence })
        .where(eq(schema.analysisEvidence.analysisRunId, analysisRunId));
      const readingApp = buildApp(
        testAppDeps({
          db,
          githubClient: fakeGitHubClientWithArchive(affectedFixtureFiles()),
          githubAppAuth: fakeGitHubAppAuth(),
        }),
      );
      const logged = captureErrorLogs(readingApp);

      const response = await readingApp.inject({
        method: 'POST',
        url: `/analysis-runs/${analysisRunId}/impact-assessments`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(409);
      expect(await savedVerdicts(analysisRunId)).toEqual([]);
      expect(logged).toEqual([expect.stringContaining(analysisRunId)]);
      expect(logged[0]).toContain('unreadableFields');
      expect(logged[0]).not.toContain('customer-secret');

      await cleanupUser(userId);
    });

    /** An assessed repository whose saved evidence is then broken, and an app
     * to read it with. */
    async function assessedThenBroken(evidence: unknown) {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { app, analysisRunId } = await triggerAnalysis(
        cookie,
        repositoryId,
        affectedFixtureFiles(),
      );
      await app.inject({
        method: 'POST',
        url: `/analysis-runs/${analysisRunId}/impact-assessments`,
        headers: { cookie },
      });
      await db.db
        .update(schema.analysisEvidence)
        .set({ evidence })
        .where(eq(schema.analysisEvidence.analysisRunId, analysisRunId));
      const readingApp = buildApp(
        testAppDeps({
          db,
          githubClient: fakeGitHubClientWithArchive({}, everyoneCanWrite),
          githubAppAuth: fakeGitHubAppAuth(),
        }),
      );
      const logged = captureErrorLogs(readingApp);
      return { cookie, userId, repositoryId, analysisRunId, app: readingApp, logged };
    }

    const broken: [string, unknown][] = [
      ['cut off', cutOff],
      ['a newer version', { ...cutOff, schemaVersion: 2 }],
      ['not an object', 'customer-secret'],
      ['an empty object', { note: 'customer-secret' }],
    ];

    it.each(broken)('the report loads and says so: %s', async (_name, evidence) => {
      const { cookie, userId, analysisRunId, app, logged } = await assessedThenBroken(evidence);
      const saved = await savedVerdicts(analysisRunId);

      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${analysisRunId}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const { analysisRun } = response.json() as {
        analysisRun: {
          evidence: unknown;
          evidenceUnreadable: boolean;
          assessments: { status: string; reason: string; coverage: unknown }[];
        };
      };
      expect(analysisRun).toMatchObject({ evidence: null, evidenceUnreadable: true });
      // A proven AFFECTED stays; "Not affected" can no longer be vouched for.
      const statuses = analysisRun.assessments.map((assessment) => assessment.status);
      expect(statuses).toContain('AFFECTED');
      expect(statuses).toContain('UNCERTAIN');
      expect(statuses).not.toContain('NOT_AFFECTED');
      expect(analysisRun.assessments).toContainEqual(
        expect.objectContaining({
          status: 'UNCERTAIN',
          coverage: null,
          reason: expect.stringContaining('cannot be read'),
        }),
      );
      expect(await savedVerdicts(analysisRunId)).toEqual(saved);
      expect(logged).toEqual([expect.stringContaining(analysisRunId)]);
      expect(logged[0]).not.toContain('customer-secret');

      await cleanupUser(userId);
    });

    it.each(broken)('the repository list loads and says so: %s', async (_name, evidence) => {
      const { cookie, userId, repositoryId, analysisRunId, app, logged } =
        await assessedThenBroken(evidence);
      const { repositoryId: neverAnalysed } = await connectRepository(userId);

      const response = await app.inject({
        method: 'GET',
        url: '/repositories',
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const { repositories } = response.json() as {
        repositories: {
          id: string;
          latestAnalysis: {
            stripe: unknown;
            evidenceUnreadable: boolean;
            latestImpactAssessments: { status: string }[];
          } | null;
        }[];
      };
      expect(repositories.map((repo) => repo.id).sort()).toEqual(
        [repositoryId, neverAnalysed].sort(),
      );
      const latest = repositories.find((repo) => repo.id === repositoryId)?.latestAnalysis;
      expect(latest).toMatchObject({ stripe: null, evidenceUnreadable: true });
      const statuses = latest?.latestImpactAssessments.map((assessment) => assessment.status);
      expect(statuses).toContain('AFFECTED');
      expect(statuses).not.toContain('NOT_AFFECTED');
      expect(logged).toEqual([expect.stringContaining(analysisRunId)]);
      expect(logged[0]).not.toContain('customer-secret');

      await cleanupUser(userId);
    });
  });

  it('upserting the ProviderChange/RuleVersion definition twice converges to one row each', async () => {
    const first = await upsertProviderChangeAndRuleVersion(
      db.db,
      STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange,
    );
    const second = await upsertProviderChangeAndRuleVersion(
      db.db,
      STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange,
    );
    expect(first.ruleVersionId).toBe(second.ruleVersionId);

    const providerChanges = await db.db
      .select()
      .from(schema.providerChanges)
      .where(
        eq(
          schema.providerChanges.externalId,
          STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.externalId,
        ),
      );
    expect(providerChanges).toHaveLength(1);
  });

  it('cascades: deleting an ImpactAssessment removes its Findings', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysis(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );

    await app.inject({
      method: 'POST',
      url: `/analysis-runs/${analysisRunId}/impact-assessments`,
      headers: { cookie },
    });

    const assessments = await db.db
      .select()
      .from(schema.impactAssessments)
      .where(eq(schema.impactAssessments.analysisRunId, analysisRunId));
    const assessment = assessments.find((a) => a.status === 'AFFECTED');
    expect(assessment).toBeDefined();

    await db.db
      .delete(schema.impactAssessments)
      .where(eq(schema.impactAssessments.id, assessment!.id));

    const remainingFindings = await db.db
      .select()
      .from(schema.impactFindings)
      .where(eq(schema.impactFindings.impactAssessmentId, assessment!.id));
    expect(remainingFindings).toHaveLength(0);

    await cleanupUser(userId);
  });

  describe('GET /analysis-runs/:id (read-only detail)', () => {
    it('returns 401 without a session', async () => {
      const app = buildApp(testAppDeps({ db }));
      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${crypto.randomUUID()}`,
      });
      expect(response.statusCode).toBe(401);
    });

    it('returns 404 for an analysis run connected by a different user, without leaking its existence', async () => {
      const { cookie: ownerCookie, userId: ownerId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(ownerId);
      const { analysisRunId } = await triggerAnalysis(
        ownerCookie,
        repositoryId,
        affectedFixtureFiles(),
      );

      const { cookie: otherCookie, userId: otherUserId } = await createAuthenticatedUser();
      const app = buildApp(testAppDeps({ db }));
      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${analysisRunId}`,
        headers: { cookie: otherCookie },
      });

      expect(response.statusCode).toBe(404);
      await cleanupUser(otherUserId);
      await cleanupUser(ownerId);
    });

    it('returns full assessment detail, including the per-workspace coverage breakdown and migration requirement', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { app, analysisRunId } = await triggerAnalysis(
        cookie,
        repositoryId,
        affectedFixtureFiles(),
      );

      await app.inject({
        method: 'POST',
        url: `/analysis-runs/${analysisRunId}/impact-assessments`,
        headers: { cookie },
      });

      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${analysisRunId}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        analysisRun: {
          id: string;
          status: string;
          repositoryFullName: string;
          commitSha: string;
          assessments: {
            status: string;
            reason: string;
            providerChangeTitle: string;
            providerChangeSourceUrl: string;
            migrationRequirement: string;
            findings: { sourceFile: string; matchedSymbol: string }[];
            coverage: {
              schemaVersion: number;
              workspaces: { workspacePath: string; applicability: string }[];
            };
          }[];
        };
      };

      expect(body.analysisRun.id).toBe(analysisRunId);
      expect(body.analysisRun.repositoryFullName).toBe('octocat/hello-world');
      expect(body.analysisRun.assessments.length).toBeGreaterThanOrEqual(1);

      const retrieveUpcoming = body.analysisRun.assessments.find(
        (a) => a.providerChangeTitle === STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.title,
      );
      expect(retrieveUpcoming?.status).toBe('AFFECTED');
      expect(retrieveUpcoming?.providerChangeSourceUrl).toBe(
        STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.sourceUrl,
      );
      expect(retrieveUpcoming?.migrationRequirement).toBe(
        STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.migrationRequirement,
      );
      expect(retrieveUpcoming?.findings).toEqual([
        expect.objectContaining({
          sourceFile: 'src/billing.ts',
          matchedSymbol: 'stripe.invoices.retrieveUpcoming',
        }),
      ]);
      // coverage is the per-workspace applicability breakdown persisted
      // in the DB but never returned by any other route.
      expect(retrieveUpcoming?.coverage.schemaVersion).toBe(1);
      expect(retrieveUpcoming?.coverage.workspaces[0]?.applicability).toBe('APPLICABLE');

      await cleanupUser(userId);
    });

    it('records which version of each rule produced the assessment', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { app, analysisRunId } = await triggerAnalysis(
        cookie,
        repositoryId,
        affectedFixtureFiles(),
      );
      await app.inject({
        method: 'POST',
        url: `/analysis-runs/${analysisRunId}/impact-assessments`,
        headers: { cookie },
      });

      const versions = await db.db
        .select({
          rule: schema.ruleVersions.predicateKind,
          version: schema.ruleVersions.version,
        })
        .from(schema.impactAssessments)
        .innerJoin(
          schema.ruleVersions,
          eq(schema.impactAssessments.ruleVersionId, schema.ruleVersions.id),
        )
        .where(eq(schema.impactAssessments.analysisRunId, analysisRunId));
      expect(Object.fromEntries(versions.map(({ rule, version }) => [rule, version]))).toEqual({
        stripe_invoices_retrieve_upcoming: 'v1',
        stripe_invoice_subscription_property: 'v2',
        stripe_subscription_schedule_iterations_param: 'v1',
        stripe_issuing_authorization_status_reversed: 'v1',
      });

      await cleanupUser(userId);
    });

    it('reports coverage: null (never an empty-but-valid workspace list) for a legacy row whose persisted coverage predates the current shape, without disturbing its status/reason/findings', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { app, analysisRunId } = await triggerAnalysis(
        cookie,
        repositoryId,
        affectedFixtureFiles(),
      );

      await app.inject({
        method: 'POST',
        url: `/analysis-runs/${analysisRunId}/impact-assessments`,
        headers: { cookie },
      });

      const [assessmentRow] = await db.db
        .select({ id: schema.impactAssessments.id })
        .from(schema.impactAssessments)
        .innerJoin(
          schema.ruleVersions,
          eq(schema.impactAssessments.ruleVersionId, schema.ruleVersions.id),
        )
        .innerJoin(
          schema.providerChanges,
          eq(schema.ruleVersions.providerChangeId, schema.providerChanges.id),
        )
        .where(
          and(
            eq(schema.impactAssessments.analysisRunId, analysisRunId),
            eq(
              schema.providerChanges.externalId,
              STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.externalId,
            ),
          ),
        );
      if (!assessmentRow) throw new Error('assessment not found');

      // Simulates a real row written by an older analyzer version, before
      // the `workspaces` field existed on the persisted coverage shape --
      // exactly the `{}` found live in a pre-existing dev-database row.
      // Bypasses upsertImpactAssessment (which can only ever construct a
      // fully-shaped ImpactCoverage) to reach the read boundary directly.
      await db.db
        .update(schema.impactAssessments)
        .set({ coverage: {} })
        .where(eq(schema.impactAssessments.id, assessmentRow.id));

      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${analysisRunId}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        analysisRun: {
          assessments: {
            id: string;
            status: string;
            reason: string;
            findings: unknown[];
            coverage: unknown;
          }[];
        };
      };
      const corrupted = body.analysisRun.assessments.find((a) => a.id === assessmentRow.id);
      if (!corrupted) throw new Error('assessment not found in response');

      // The malformed evidence detail is surfaced as an explicit null --
      // never silently coerced to `{ workspaces: [] }`, which would read
      // as "fully scanned, nothing found" and misrepresent genuinely
      // unavailable evidence as a confirmed negative.
      expect(corrupted.coverage).toBeNull();
      // status/reason/findings are stored independently of the coverage
      // blob (separate column/table) and must stay exactly as persisted --
      // a malformed coverage breakdown must never flip a proven AFFECTED
      // verdict, or drop its findings.
      expect(corrupted.status).toBe('AFFECTED');
      expect(corrupted.findings).toEqual([
        expect.objectContaining({ matchedSymbol: 'stripe.invoices.retrieveUpcoming' }),
      ]);

      await cleanupUser(userId);
    });

    it('returns 404 for a nonexistent analysis run', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const app = buildApp(testAppDeps({ db }));
      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${crypto.randomUUID()}`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(404);
      await cleanupUser(userId);
    });
  });
});
