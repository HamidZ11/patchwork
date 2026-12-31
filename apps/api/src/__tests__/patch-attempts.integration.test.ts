import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { loadEnv } from '@patchwork/config';
import { createDbClient, schema, type DbClient } from '@patchwork/db';
import { buildApp } from '../app.js';
import { createSession } from '../auth/sessions.js';
import { findOrCreateUserByGitHubProfile } from '../auth/users.js';
import type { GitHubInstallationInfo, GitHubRepository } from '@patchwork/github';
import { upsertInstallationAndRepositories } from '../github/persistence.js';
import { STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE } from '../analysis/impact/rules/stripe-basil-invoice-subscription.js';
import { STRIPE_BASIL_RETRIEVE_UPCOMING_RULE } from '../analysis/impact/rules/stripe-basil-retrieve-upcoming.js';
import {
  captureErrorLogs,
  everyoneCanWrite,
  fakeGitHubAppAuth,
  fakeGitHubClient,
  fakeGitHubClientWithArchive,
  testAppDeps,
  uniqueGithubId,
} from './fixtures.js';

const STRIPE_IMPORT = "import Stripe from 'stripe';";

function affectedFixtureFiles(bodyLine = 'return invoice.subscription;'): Record<string, string> {
  return {
    'package.json': JSON.stringify({ dependencies: { stripe: '^18.0.0' } }),
    'package-lock.json': JSON.stringify({
      packages: { '': {}, 'node_modules/stripe': { version: '18.2.0' } },
    }),
    'src/billing.ts': [
      STRIPE_IMPORT,
      "const stripe = new Stripe('sk_test');",
      'async function run(id: string) {',
      '  const invoice = await stripe.invoices.retrieve(id);',
      `  ${bodyLine}`,
      '}',
    ].join('\n'),
  };
}

function uncertainFixtureFiles(): Record<string, string> {
  // No lockfile at all -> applicability UNKNOWN -> UNCERTAIN, matching the
  // existing benchmark case's own "unknown-version" fixture shape.
  return {
    'package.json': JSON.stringify({ dependencies: { stripe: '^18.0.0' } }),
    'src/billing.ts': [
      STRIPE_IMPORT,
      "const stripe = new Stripe('sk_test');",
      'async function run(id: string) {',
      '  const invoice = await stripe.invoices.retrieve(id);',
      '  return invoice.subscription;',
      '}',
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
      "const legacyRecord = { subscription: 'sub_123' };",
      'const value = legacyRecord.subscription;',
    ].join('\n'),
  };
}

// Requires a reachable, migrated PostgreSQL instance (see docs/testing.md).
describe('patch attempts (real database)', () => {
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

  async function triggerAnalysisAndAssess(
    cookie: string,
    repositoryId: string,
    files: Record<string, string>,
  ): Promise<{ app: ReturnType<typeof buildApp>; analysisRunId: string }> {
    const githubClient = fakeGitHubClientWithArchive(files, {
      ...everyoneCanWrite,
      getBranchCommitSha: async () => 'a'.repeat(40),
    });
    const app = buildApp(testAppDeps({ db, githubClient, githubAppAuth: fakeGitHubAppAuth() }));
    const response = await app.inject({
      method: 'POST',
      url: `/repositories/${repositoryId}/analyses`,
      headers: { cookie },
    });
    const body = response.json() as { analysisRun: { id: string } };
    await app.inject({
      method: 'POST',
      url: `/analysis-runs/${body.analysisRun.id}/impact-assessments`,
      headers: { cookie },
    });
    return { app, analysisRunId: body.analysisRun.id };
  }

  async function getAssessmentId(analysisRunId: string, ruleExternalId: string): Promise<string> {
    const [row] = await db.db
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
          eq(schema.providerChanges.externalId, ruleExternalId),
        ),
      );
    if (!row) throw new Error(`no assessment found for rule ${ruleExternalId}`);
    return row.id;
  }

  it('returns 401 without a session', async () => {
    const app = buildApp(testAppDeps({ db, githubClient: fakeGitHubClient(everyoneCanWrite) }));
    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${crypto.randomUUID()}/patch-attempts`,
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns 404 for an assessment connected by a different user, without leaking its existence', async () => {
    const { cookie: ownerCookie, userId: ownerId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(ownerId);
    const { analysisRunId } = await triggerAnalysisAndAssess(
      ownerCookie,
      repositoryId,
      affectedFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    const { cookie: otherCookie, userId: otherUserId } = await createAuthenticatedUser();
    const app = buildApp(testAppDeps({ db, githubClient: fakeGitHubClient(everyoneCanWrite) }));
    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie: otherCookie },
    });

    expect(response.statusCode).toBe(404);
    await cleanupUser(otherUserId);
    await cleanupUser(ownerId);
  });

  it('returns 404 for a nonexistent assessment', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const app = buildApp(testAppDeps({ db, githubClient: fakeGitHubClient(everyoneCanWrite) }));
    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${crypto.randomUUID()}/patch-attempts`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(404);
    await cleanupUser(userId);
  });

  it('generates and persists a verified candidate patch for a supported AFFECTED assessment', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      patchAttempt: {
        id: string;
        status: string;
        transformationKind: string;
        changedFiles: string[];
        diff: string;
        postconditionResult: { name: string; passed: boolean }[];
      };
    };
    expect(body.patchAttempt.status).toBe('GENERATED');
    expect(body.patchAttempt.transformationKind).toBe('stripe_invoice_subscription_to_parent');
    expect(body.patchAttempt.changedFiles).toEqual(['src/billing.ts']);
    expect(body.patchAttempt.diff).toContain('-  return invoice.subscription;');
    expect(body.patchAttempt.diff).toContain(
      '+  return (invoice.parent?.subscription_details?.subscription ?? null);',
    );
    expect(body.patchAttempt.postconditionResult.every((c) => c.passed)).toBe(true);

    const [persisted] = await db.db
      .select()
      .from(schema.patchAttempts)
      .where(eq(schema.patchAttempts.id, body.patchAttempt.id));
    expect(persisted).toBeDefined();
    expect(persisted?.status).toBe('GENERATED');

    await cleanupUser(userId);
  });

  it('refuses (does not patch) an UNCERTAIN assessment', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(
      cookie,
      repositoryId,
      uncertainFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { patchAttempt: { status: string; refusalReason: string } };
    expect(body.patchAttempt.status).toBe('REFUSED');
    expect(body.patchAttempt.refusalReason).toMatch(/not AFFECTED/i);

    await cleanupUser(userId);
  });

  it('refuses (does not patch) a NOT_AFFECTED assessment', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(
      cookie,
      repositoryId,
      notAffectedFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { patchAttempt: { status: string; refusalReason: string } };
    expect(body.patchAttempt.status).toBe('REFUSED');
    expect(body.patchAttempt.refusalReason).toMatch(/not AFFECTED/i);

    await cleanupUser(userId);
  });

  it('refuses (does not patch) an assessment for an unsupported rule', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(cookie, repositoryId, {
      'package.json': JSON.stringify({ dependencies: { stripe: '^18.0.0' } }),
      'package-lock.json': JSON.stringify({
        packages: { '': {}, 'node_modules/stripe': { version: '18.2.0' } },
      }),
      'src/billing.ts': [
        STRIPE_IMPORT,
        "const stripe = new Stripe('sk_test');",
        'stripe.invoices.retrieveUpcoming({ customer: "cus_1" });',
      ].join('\n'),
    });
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_RETRIEVE_UPCOMING_RULE.providerChange.externalId,
    );

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as { patchAttempt: { status: string; refusalReason: string } };
    expect(body.patchAttempt.status).toBe('REFUSED');
    expect(body.patchAttempt.refusalReason).toMatch(/no supported deterministic remediation/i);

    await cleanupUser(userId);
  });

  it('re-triggering the same assessment creates a separate audit-log attempt row, not an upsert', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });
    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });

    const rows = await db.db
      .select()
      .from(schema.patchAttempts)
      .where(eq(schema.patchAttempts.impactAssessmentId, assessmentId));
    expect(rows).toHaveLength(2);

    await cleanupUser(userId);
  });

  it('GET /analysis-runs/:id returns patch attempts newest-first, with downstream state scoped to its own attempt', async () => {
    // Regression guard for the contract the Analysis Detail page depends on when
    // it reads `assessment.patchAttempts[0]` as the current attempt. Two things
    // must hold, and neither was covered before:
    //
    //   1. attempts come back ordered by createdAt DESC, so index 0 is the
    //      newest attempt rather than an arbitrary insertion order, and
    //   2. each attempt carries only its own verification/PR rows, so a
    //      superseded attempt's PASSED verification or OPENED pull request can
    //      never be projected onto a newer patch.
    //
    // Modelled on a real record where an older attempt owned an OPENED PR while
    // a newer attempt had been prepared afterwards.
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });
    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
      headers: { cookie },
    });

    const attempts = await db.db
      .select()
      .from(schema.patchAttempts)
      .where(eq(schema.patchAttempts.impactAssessmentId, assessmentId));
    expect(attempts).toHaveLength(2);

    const oldest = [...attempts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]!;

    // Give the OLDER attempt the full downstream lineage a superseded attempt
    // would carry in production: a passed verification and an opened PR.
    const [verificationRun] = await db.db
      .insert(schema.verificationRuns)
      .values({ patchAttemptId: oldest.id, status: 'PASSED' })
      .returning();
    await db.db.insert(schema.pullRequestAttempts).values({
      patchAttemptId: oldest.id,
      verificationRunId: verificationRun!.id,
      status: 'OPENED',
    });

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
          patchAttempts: {
            id: string;
            createdAt: string;
            verificationRuns: { id: string; status: string }[];
            pullRequestAttempts: { status: string }[];
          }[];
        }[];
      };
    };

    const projected = body.analysisRun.assessments.find((a) => a.id === assessmentId);
    expect(projected?.patchAttempts).toHaveLength(2);

    // 1. newest-first ordering
    const [current, superseded] = projected!.patchAttempts;
    expect(new Date(current!.createdAt).getTime()).toBeGreaterThanOrEqual(
      new Date(superseded!.createdAt).getTime(),
    );
    expect(superseded!.id).toBe(oldest.id);

    // 2. lineage stays inside its own attempt -- the older attempt's PASSED
    //    verification and OPENED PR must not appear on the current attempt.
    expect(current!.verificationRuns).toHaveLength(0);
    expect(current!.pullRequestAttempts).toHaveLength(0);
    expect(superseded!.verificationRuns.map((r) => r.status)).toEqual(['PASSED']);
    expect(superseded!.pullRequestAttempts.map((r) => r.status)).toEqual(['OPENED']);

    // Remove the rows this test inserted directly before the shared cleanup.
    // `pull_request_attempts.verification_run_id` is ON DELETE RESTRICT, so a
    // PR attempt left in place blocks the cascade that cleanupUser relies on
    // and would leak this test's whole lineage into the database.
    await db.db
      .delete(schema.pullRequestAttempts)
      .where(eq(schema.pullRequestAttempts.patchAttemptId, oldest.id));
    await db.db
      .delete(schema.verificationRuns)
      .where(eq(schema.verificationRuns.patchAttemptId, oldest.id));

    await cleanupUser(userId);
  });

  it('GET /analysis-runs/:id includes patch attempts and remediation support alongside each assessment', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { app, analysisRunId } = await triggerAnalysisAndAssess(
      cookie,
      repositoryId,
      affectedFixtureFiles(),
    );
    const assessmentId = await getAssessmentId(
      analysisRunId,
      STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
    );

    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessmentId}/patch-attempts`,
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
        assessments: {
          id: string;
          predicateKind: string;
          remediationSupported: boolean;
          patchAttempts: { status: string }[];
        }[];
      };
    };

    const assessment = body.analysisRun.assessments.find((a) => a.id === assessmentId);
    expect(assessment?.predicateKind).toBe('stripe_invoice_subscription_property');
    expect(assessment?.remediationSupported).toBe(true);
    expect(assessment?.patchAttempts).toHaveLength(1);
    expect(assessment?.patchAttempts[0]?.status).toBe('GENERATED');

    const unsupported = body.analysisRun.assessments.find(
      (a) => a.predicateKind !== 'stripe_invoice_subscription_property',
    );
    expect(unsupported?.remediationSupported).toBe(false);

    await cleanupUser(userId);
  });

  describe('when the saved check results cannot be read', () => {
    it.each<[string, unknown]>([
      ['a check that is null', [null]],
      ['a check with no detail', [{ name: 'customer-secret', passed: true }]],
      ['text', 'customer-secret'],
      ['an empty list', []],
      ['none saved', null],
    ])('the report gets no results and it is logged: %s', async (_name, postconditionResult) => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { analysisRunId } = await triggerAnalysisAndAssess(
        cookie,
        repositoryId,
        affectedFixtureFiles(),
      );
      const assessmentId = await getAssessmentId(
        analysisRunId,
        STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId,
      );
      const seed = async (values: { status: string; postconditionResult: unknown }) => {
        const [row] = await db.db
          .insert(schema.patchAttempts)
          .values({
            impactAssessmentId: assessmentId,
            transformationKind: 'test',
            transformationVersion: 'v1',
            ...values,
          })
          .returning({ id: schema.patchAttempts.id });
        return row!.id;
      };
      const checks = [{ name: 'source parses', passed: true, detail: 'src/billing.ts' }];
      const readableId = await seed({ status: 'GENERATED', postconditionResult: checks });
      // Never reached the checks, so there is nothing missing.
      const refusedId = await seed({ status: 'REFUSED', postconditionResult: null });
      const brokenId = await seed({ status: 'GENERATED', postconditionResult });
      const app = buildApp(testAppDeps({ db, githubClient: fakeGitHubClient(everyoneCanWrite) }));
      const logged = captureErrorLogs(app);

      const response = await app.inject({
        method: 'GET',
        url: `/analysis-runs/${analysisRunId}`,
        headers: { cookie },
      });

      expect(response.statusCode).toBe(200);
      const { analysisRun } = response.json() as {
        analysisRun: {
          assessments: { patchAttempts: { id: string; postconditionResult: unknown }[] }[];
        };
      };
      const attempts = analysisRun.assessments.flatMap((assessment) => assessment.patchAttempts);
      expect(
        Object.fromEntries(attempts.map((attempt) => [attempt.id, attempt.postconditionResult])),
      ).toEqual({ [readableId]: checks, [refusedId]: null, [brokenId]: null });
      expect(logged).toEqual([expect.stringContaining(brokenId)]);
      expect(logged[0]).not.toContain('customer-secret');

      await cleanupUser(userId);
    });
  });
});
