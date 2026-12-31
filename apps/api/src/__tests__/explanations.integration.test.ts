import { afterAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { loadEnv } from '@patchwork/config';
import { createDbClient, schema, type DbClient } from '@patchwork/db';
import type { VerificationManifest } from '@patchwork/db/stored-json';
import { buildApp } from '../app.js';
import { createSession } from '../auth/sessions.js';
import { findOrCreateUserByGitHubProfile } from '../auth/users.js';
import type { GitHubInstallationInfo, GitHubRepository } from '@patchwork/github';
import { upsertInstallationAndRepositories } from '../github/persistence.js';
import { STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE } from '../analysis/impact/rules/stripe-basil-invoice-subscription.js';
import { STRIPE_BASIL_ISSUING_AUTHORIZATION_STATUS_RULE } from '../analysis/impact/rules/stripe-basil-issuing-authorization-status.js';
import {
  EXPLANATION_PROMPT_VERSION,
  type ExplanationContext,
  type FollowUpInput,
} from '../explanations/types.js';
import {
  captureErrorLogs,
  fakeExplanationModel,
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
      'async function run(id: string) {',
      '  const invoice = await stripe.invoices.retrieve(id);',
      '  return invoice.subscription;',
      '}',
    ].join('\n'),
  };
}

/** No lockfile -> the SDK version cannot be resolved -> applicability UNKNOWN
 * -> UNCERTAIN. The same shape the benchmark's own unknown-version case uses. */
function uncertainFixtureFiles(): Record<string, string> {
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

// Requires a reachable, migrated PostgreSQL instance (see docs/testing.md).
describe('impact explanations (real database)', () => {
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
    const installation: GitHubInstallationInfo = {
      id: uniqueGithubId(),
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

  async function analyse(
    cookie: string,
    repositoryId: string,
    files: Record<string, string>,
    deps: Parameters<typeof testAppDeps>[0] = {},
  ): Promise<{ app: ReturnType<typeof buildApp>; analysisRunId: string }> {
    const githubClient = fakeGitHubClientWithArchive(files, {
      getBranchCommitSha: async () => 'a'.repeat(40),
    });
    const app = buildApp(
      testAppDeps({ db, githubClient, githubAppAuth: fakeGitHubAppAuth(), ...deps }),
    );
    const response = await app.inject({
      method: 'POST',
      url: `/repositories/${repositoryId}/analyses`,
      headers: { cookie },
    });
    const { analysisRun } = response.json() as { analysisRun: { id: string } };
    await app.inject({
      method: 'POST',
      url: `/analysis-runs/${analysisRun.id}/impact-assessments`,
      headers: { cookie },
    });
    return { app, analysisRunId: analysisRun.id };
  }

  async function getAssessment(
    analysisRunId: string,
    ruleExternalId: string,
  ): Promise<{ id: string; status: string }> {
    const [row] = await db.db
      .select({ id: schema.impactAssessments.id, status: schema.impactAssessments.status })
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
    if (!row) throw new Error(`no assessment for rule ${ruleExternalId}`);
    return row;
  }

  const INVOICE_RULE = STRIPE_BASIL_INVOICE_SUBSCRIPTION_RULE.providerChange.externalId;
  const ISSUING_RULE = STRIPE_BASIL_ISSUING_AUTHORIZATION_STATUS_RULE.providerChange.externalId;

  it('returns 401 without a session', async () => {
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${crypto.randomUUID()}/explanation`,
    });
    expect(response.statusCode).toBe(401);
  });

  it('generates and persists an explanation for an authorized AFFECTED assessment', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const model = fakeExplanationModel();
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: model,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);
    expect(assessment.status).toBe('AFFECTED');

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      explanation: { summary: string; whyItMatters: string; nextStep: string };
      cached: boolean;
    };
    expect(body.cached).toBe(false);
    expect(body.explanation.summary).toContain('AFFECTED');
    expect(model.calls.count).toBe(1);

    const rows = await db.db
      .select()
      .from(schema.impactExplanations)
      .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.promptVersion).toBe(EXPLANATION_PROMPT_VERSION);
    expect(rows[0]?.model).toBe('test-explanation-model');

    await cleanupUser(userId);
  });

  it('reuses the cached explanation without calling the model again', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const model = fakeExplanationModel();
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: model,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

    const first = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });
    const second = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect((second.json() as { cached: boolean }).cached).toBe(true);
    expect(model.calls.count).toBe(1); // the paid call happened exactly once

    const rows = await db.db
      .select()
      .from(schema.impactExplanations)
      .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));
    expect(rows).toHaveLength(1);

    await cleanupUser(userId);
  });

  it('treats the model as part of the cache identity, so a different model regenerates', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const modelA = fakeExplanationModel({ model: 'model-a' });
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: modelA,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);
    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    const modelB = fakeExplanationModel({ model: 'model-b' });
    const appB = buildApp(testAppDeps({ db, explanationModel: modelB }));
    const response = await appB.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201); // a miss, not a stale hit
    expect(modelB.calls.count).toBe(1);

    // Both generations are kept -- regeneration is append-only, not overwrite.
    const rows = await db.db
      .select()
      .from(schema.impactExplanations)
      .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));
    expect(rows.map((row) => row.model).sort()).toEqual(['model-a', 'model-b']);

    await cleanupUser(userId);
  });

  it('returns 404 for an assessment connected by a different user, without leaking its existence', async () => {
    const { cookie: ownerCookie, userId: ownerId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(ownerId);
    const { analysisRunId } = await analyse(ownerCookie, repositoryId, affectedFixtureFiles());
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

    const { cookie: otherCookie, userId: otherId } = await createAuthenticatedUser();
    const app = buildApp(testAppDeps({ db }));
    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie: otherCookie },
    });

    expect(response.statusCode).toBe(404);
    expect((response.json() as { message: string }).message).toBe('Impact assessment not found.');

    // Nothing was generated or persisted for the non-owner's request.
    const rows = await db.db
      .select()
      .from(schema.impactExplanations)
      .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));
    expect(rows).toHaveLength(0);

    await cleanupUser(otherId);
    await cleanupUser(ownerId);
  });

  it('explains an UNCERTAIN assessment with the verdict preserved as UNCERTAIN', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    let seen: ExplanationContext | undefined;
    const model = fakeExplanationModel({
      generate: async (context) => {
        seen = context;
        return {
          explanation: {
            summary: 'Patchwork could not determine whether this change applies.',
            whyItMatters: 'The installed Stripe version could not be resolved.',
            nextStep: 'Resolve the version to let Patchwork conclude.',
          },
          usage: null,
        };
      },
    });
    const { app, analysisRunId } = await analyse(cookie, repositoryId, uncertainFixtureFiles(), {
      explanationModel: model,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);
    expect(assessment.status).toBe('UNCERTAIN');

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(201);
    // The context hands the model the calibrated verdict itself, never a
    // softened one -- there is no path by which "UNCERTAIN" reaches the model
    // as "probably unaffected".
    expect(seen?.verdict).toBe('UNCERTAIN');
    expect(seen?.applicability).toContainEqual(
      expect.objectContaining({ applicability: 'UNKNOWN' }),
    );

    await cleanupUser(userId);
  });

  it('refuses to explain a NOT_AFFECTED assessment, even when asked directly', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const model = fakeExplanationModel();
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: model,
    });
    // The Issuing rule is NOT_AFFECTED against this fixture.
    const assessment = await getAssessment(analysisRunId, ISSUING_RULE);
    expect(assessment.status).toBe('NOT_AFFECTED');

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(409);
    expect((response.json() as { message: string }).message).toContain('NOT_AFFECTED');
    expect(model.calls.count).toBe(0); // no spend on a proven negative

    await cleanupUser(userId);
  });

  it('does not persist invalid model output, and does not serve it later as a cache hit', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const badModel = fakeExplanationModel({
      generate: async () => {
        throw new (await import('../explanations/openai.js')).ExplanationModelError(
          'bad shape',
          'invalid_output',
        );
      },
    });
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: badModel,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(502);
    const rows = await db.db
      .select()
      .from(schema.impactExplanations)
      .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));
    expect(rows).toHaveLength(0);

    await cleanupUser(userId);
  });

  it('reports an unconfigured provider distinguishably, without a retry invitation', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const { createUnconfiguredExplanationModel } = await import('../explanations/openai.js');
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: createUnconfiguredExplanationModel(),
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    // 503, not 502: a deployment without a provider is not a transient fault.
    expect(response.statusCode).toBe(503);
    expect((response.json() as { message: string }).message).toContain('not enabled');

    // The assessment is still fully readable; only this one block is degraded.
    const [row] = await db.db
      .select()
      .from(schema.impactAssessments)
      .where(eq(schema.impactAssessments.id, assessment.id));
    expect(row?.status).toBe('AFFECTED');

    await cleanupUser(userId);
  });

  it('leaves the assessment itself untouched when the model fails', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    const failing = fakeExplanationModel({
      generate: async () => {
        throw new Error('upstream timeout');
      },
    });
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: failing,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

    const [before] = await db.db
      .select()
      .from(schema.impactAssessments)
      .where(eq(schema.impactAssessments.id, assessment.id));
    const findingsBefore = await db.db
      .select()
      .from(schema.impactFindings)
      .where(eq(schema.impactFindings.impactAssessmentId, assessment.id));

    const response = await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(502);

    const [after] = await db.db
      .select()
      .from(schema.impactAssessments)
      .where(eq(schema.impactAssessments.id, assessment.id));
    const findingsAfter = await db.db
      .select()
      .from(schema.impactFindings)
      .where(eq(schema.impactFindings.impactAssessmentId, assessment.id));

    expect(after).toEqual(before);
    expect(findingsAfter).toEqual(findingsBefore);
    // The deterministic verdict is still exactly what the analyzer decided.
    expect(after?.status).toBe('AFFECTED');

    await cleanupUser(userId);
  });

  it('sends only assessment-scoped facts, never repository source or credentials', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    let seen: ExplanationContext | undefined;
    const model = fakeExplanationModel({
      generate: async (context) => {
        seen = context;
        return {
          explanation: { summary: 's', whyItMatters: 'w', nextStep: 'n' },
          usage: null,
        };
      },
    });
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: model,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);
    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    if (!seen) throw new Error('model was not called');
    expect(Object.keys(seen).sort()).toEqual([
      'applicability',
      'findings',
      'findingsCount',
      'installedStripeSdk',
      'migrationRequirement',
      'providerChange',
      'pullRequest',
      'remediation',
      'verdict',
      'verification',
    ]);

    // Findings carry a location, never the line of code at it.
    for (const finding of seen.findings) {
      expect(Object.keys(finding).sort()).toEqual(['line', 'matchedSymbol', 'sourceFile']);
    }

    // Nothing that could carry a secret or repository contents is present
    // anywhere in the serialized payload.
    const serialized = JSON.stringify(seen);
    for (const forbidden of [
      STRIPE_IMPORT,
      'sk_test',
      'package-lock.json',
      'installationId',
      'token',
      'apiKey',
      'private',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }

    await cleanupUser(userId);
  });

  it('reports remediation and verification state to the model exactly as persisted', async () => {
    const { cookie, userId } = await createAuthenticatedUser();
    const { repositoryId } = await connectRepository(userId);
    let seen: ExplanationContext | undefined;
    const model = fakeExplanationModel({
      generate: async (context) => {
        seen = context;
        return {
          explanation: { summary: 's', whyItMatters: 'w', nextStep: 'n' },
          usage: null,
        };
      },
    });
    const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
      explanationModel: model,
    });
    const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

    await app.inject({
      method: 'POST',
      url: `/impact-assessments/${assessment.id}/explanation`,
      headers: { cookie },
    });

    // No patch attempt, no verification run and no pull request exist yet, and
    // the context says exactly that -- these are the fields the prompt forbids
    // the model from claiming anything beyond.
    expect(seen?.remediation.latestAttemptStatus).toBeNull();
    expect(seen?.verification.status).toBeNull();
    expect(seen?.verification.steps).toEqual([]);
    expect(seen?.pullRequest).toEqual({ exists: false, status: null });
    // This rule does have a registered deterministic recipe.
    expect(seen?.remediation.supported).toBe(true);

    await cleanupUser(userId);
  });

  describe('when a saved record cannot be read', () => {
    const checks = [{ name: 'source parses', passed: true, detail: 'src/billing.ts' }];
    const manifest = {
      version: 1,
      workingDirectory: '.',
      runtime: {
        node: { version: '20', source: 'patchwork_default' },
        packageManager: { name: 'npm', version: null },
      },
      patch: { patchAttemptId: 'patch', diffSha256: 'hash' },
      installCommand: { executable: 'npm', args: ['ci'] },
      commands: [],
      timeoutPolicy: { perCommandMs: 1, totalMs: 1 },
      networkPolicy: {
        install: { mode: 'allowlist', allowedHosts: [] },
        verify: { mode: 'deny-all' },
      },
    } satisfies VerificationManifest;

    /**
     * What both endpoints tell the model about an affected change with a
     * prepared fix and a passed verification, after one record is broken.
     */
    async function toldAfterBreaking(broken: {
      evidence?: unknown;
      coverage?: unknown;
      checks?: unknown;
      manifest?: unknown;
    }) {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles());
      const assessment = await getAssessment(analysisRunId, INVOICE_RULE);
      const [patch] = await db.db
        .insert(schema.patchAttempts)
        .values({
          impactAssessmentId: assessment.id,
          transformationKind: 'test',
          transformationVersion: 'v1',
          status: 'GENERATED',
          postconditionResult: 'checks' in broken ? broken.checks : checks,
        })
        .returning({ id: schema.patchAttempts.id });
      const [verification] = await db.db
        .insert(schema.verificationRuns)
        .values({
          patchAttemptId: patch!.id,
          status: 'PASSED',
          manifest: 'manifest' in broken ? broken.manifest : manifest,
        })
        .returning({ id: schema.verificationRuns.id });
      await db.db.insert(schema.verificationSteps).values({
        verificationRunId: verification!.id,
        sequence: 1,
        kind: 'test',
        command: 'npm run test',
        status: 'PASSED',
      });
      if ('evidence' in broken) {
        await db.db
          .update(schema.analysisEvidence)
          .set({ evidence: broken.evidence })
          .where(eq(schema.analysisEvidence.analysisRunId, analysisRunId));
      }
      if ('coverage' in broken) {
        await db.db
          .update(schema.impactAssessments)
          .set({ coverage: broken.coverage })
          .where(eq(schema.impactAssessments.id, assessment.id));
      }

      const told: ExplanationContext[] = [];
      const app = buildApp(
        testAppDeps({
          db,
          explanationModel: fakeExplanationModel({
            generate: async (context) => {
              told.push(context);
              return {
                explanation: { summary: 's', whyItMatters: 'w', nextStep: 'n' },
                usage: null,
              };
            },
            answerFollowUp: async (input) => {
              told.push(input.context);
              return { answer: 'a', usage: null };
            },
          }),
        }),
      );
      const logged = captureErrorLogs(app);
      const explained = await app.inject({
        method: 'POST',
        url: `/impact-assessments/${assessment.id}/explanation`,
        headers: { cookie },
      });
      const answered = await app.inject({
        method: 'POST',
        url: `/impact-assessments/${assessment.id}/explanation/follow-ups`,
        headers: { cookie, 'content-type': 'application/json' },
        payload: JSON.stringify({ question: 'Did it pass?' }),
      });
      expect([explained.statusCode, answered.statusCode]).toEqual([201, 200]);
      expect(told).toHaveLength(2);
      expect(told[1]).toEqual(told[0]);
      await cleanupUser(userId);
      return { context: told[0]!, logged, assessmentId: assessment.id };
    }

    function expectLogged(logged: string[], assessmentId: string, record: string) {
      expect(logged).toHaveLength(2); // one per request
      for (const line of logged) {
        expect(line).toContain(assessmentId);
        expect(line).toContain(record);
        expect(line).toContain('unreadableFields');
        expect(line).not.toContain('customer-secret');
      }
    }

    it('tells the model everything, and logs nothing, when all of it can be read', async () => {
      const { context, logged } = await toldAfterBreaking({});
      expect(JSON.stringify(context)).not.toContain('UNREADABLE');
      expect(context.installedStripeSdk).toHaveLength(1);
      expect(context.verification).toEqual({
        status: 'PASSED',
        steps: [{ kind: 'test', status: 'PASSED', notRun: false }],
      });
      expect(logged).toEqual([]);
    });

    it.each<[string, unknown]>([
      ['only version and patch', { version: 1, patch: manifest.patch }],
      ['not an object', 'customer-secret'],
      ['nothing saved', null],
    ])('never says a verification passed: %s', async (_name, broken) => {
      const { context, logged, assessmentId } = await toldAfterBreaking({ manifest: broken });
      expect(context.verification).toEqual({ status: 'UNREADABLE', steps: [] });
      expect(JSON.stringify(context)).not.toContain('PASSED');
      expectLogged(logged, assessmentId, 'verification record');
    });

    it.each<[string, unknown]>([
      ['cut off', { schemaVersion: 1 }],
      ['not an object', 'customer-secret'],
    ])('never says no Stripe SDK was found: %s', async (_name, evidence) => {
      const { context, logged, assessmentId } = await toldAfterBreaking({ evidence });
      expect(context.installedStripeSdk).toBe('UNREADABLE');
      expectLogged(logged, assessmentId, 'stripe evidence');
    });

    it.each<[string, unknown]>([
      ['none saved', null],
      ['not a list', 'customer-secret'],
    ])('never says a fix is ready without its check results: %s', async (_name, broken) => {
      const { context, logged, assessmentId } = await toldAfterBreaking({ checks: broken });
      expect(context.remediation.latestAttemptStatus).toBe('CHECK_RESULTS_UNREADABLE');
      expectLogged(logged, assessmentId, 'check results');
    });

    it('never says no workspace was checked', async () => {
      const { context, logged, assessmentId } = await toldAfterBreaking({
        coverage: { workspaces: 'customer-secret' },
      });
      expect(context.applicability).toBe('UNREADABLE');
      expectLogged(logged, assessmentId, 'coverage');
    });
  });

  describe('follow-up questions', () => {
    async function followUp(
      app: ReturnType<typeof buildApp>,
      cookie: string,
      assessmentId: string,
      payload: unknown,
    ) {
      return app.inject({
        method: 'POST',
        url: `/impact-assessments/${assessmentId}/explanation/follow-ups`,
        headers: { cookie, 'content-type': 'application/json' },
        payload: JSON.stringify(payload),
      });
    }

    it('returns 401 without a session', async () => {
      const app = buildApp(testAppDeps({ db }));
      const response = await app.inject({
        method: 'POST',
        url: '/impact-assessments/00000000-0000-0000-0000-000000000000/explanation/follow-ups',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ question: 'q' }),
      });
      expect(response.statusCode).toBe(401);
    });

    it('answers from the same server-built facts plus the cached explanation, and stores nothing', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      let seen: FollowUpInput | undefined;
      const model = fakeExplanationModel({
        answerFollowUp: async (input) => {
          seen = input;
          return { answer: 'src/billing.ts line 5 reads invoice.subscription.', usage: null };
        },
      });
      const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
        explanationModel: model,
      });
      const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

      // The explanation the reader saw first, cached for these exact facts.
      await app.inject({
        method: 'POST',
        url: `/impact-assessments/${assessment.id}/explanation`,
        headers: { cookie },
      });
      const rowsBefore = await db.db
        .select()
        .from(schema.impactExplanations)
        .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));

      const history = [{ question: 'Is this real?', answer: 'Yes, Patchwork confirmed it.' }];
      const response = await followUp(app, cookie, assessment.id, {
        question: '  Which files do I change?  ',
        history,
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        answer: 'src/billing.ts line 5 reads invoice.subscription.',
      });
      expect(seen?.question).toBe('Which files do I change?');
      expect(seen?.history).toEqual(history);
      expect(seen?.context.verdict).toBe('AFFECTED');
      // The facts are the explanation's own projection -- never source.
      expect(seen?.context.findings.every((f) => Object.keys(f).length === 3)).toBe(true);
      expect(JSON.stringify(seen?.context)).not.toContain(STRIPE_IMPORT);
      expect(seen?.explanation?.summary).toBe('Summary for AFFECTED.');

      // Nothing about the conversation is persisted.
      const rowsAfter = await db.db
        .select()
        .from(schema.impactExplanations)
        .where(eq(schema.impactExplanations.impactAssessmentId, assessment.id));
      expect(rowsAfter).toEqual(rowsBefore);

      await cleanupUser(userId);
    });

    it('answers before any explanation exists, with no explanation in the input', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      let seen: FollowUpInput | undefined;
      const model = fakeExplanationModel({
        answerFollowUp: async (input) => {
          seen = input;
          return { answer: 'a', usage: null };
        },
      });
      const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
        explanationModel: model,
      });
      const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

      const response = await followUp(app, cookie, assessment.id, { question: 'Why?' });
      expect(response.statusCode).toBe(200);
      expect(seen?.explanation).toBeNull();

      await cleanupUser(userId);
    });

    it('rejects an empty question, an over-long one and too much history before calling the model', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const model = fakeExplanationModel();
      const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
        explanationModel: model,
      });
      const assessment = await getAssessment(analysisRunId, INVOICE_RULE);
      const turn = { question: 'q', answer: 'a' };

      for (const payload of [
        {},
        { question: '   ' },
        { question: 'x'.repeat(501) },
        { question: 'q', history: Array.from({ length: 7 }, () => turn) },
        { question: 'q', history: [{ question: 'q' }] },
      ]) {
        const response = await followUp(app, cookie, assessment.id, payload);
        expect(response.statusCode).toBe(400);
      }
      expect(model.calls.count).toBe(0);

      await cleanupUser(userId);
    });

    it('returns 404 for an assessment connected by a different user', async () => {
      const { cookie: ownerCookie, userId: ownerId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(ownerId);
      const { analysisRunId } = await analyse(ownerCookie, repositoryId, affectedFixtureFiles());
      const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

      const { cookie: otherCookie, userId: otherId } = await createAuthenticatedUser();
      const model = fakeExplanationModel();
      const app = buildApp(testAppDeps({ db, explanationModel: model }));
      const response = await followUp(app, otherCookie, assessment.id, { question: 'q' });

      expect(response.statusCode).toBe(404);
      expect(model.calls.count).toBe(0);

      await cleanupUser(otherId);
      await cleanupUser(ownerId);
    });

    it('refuses follow-ups on a NOT_AFFECTED assessment without calling the model', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const model = fakeExplanationModel();
      const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
        explanationModel: model,
      });
      const assessment = await getAssessment(analysisRunId, ISSUING_RULE);
      expect(assessment.status).toBe('NOT_AFFECTED');

      const response = await followUp(app, cookie, assessment.id, { question: 'q' });
      expect(response.statusCode).toBe(409);
      expect(model.calls.count).toBe(0);

      await cleanupUser(userId);
    });

    it('maps invalid output to 502 and a missing provider to 503', async () => {
      const { cookie, userId } = await createAuthenticatedUser();
      const { repositoryId } = await connectRepository(userId);
      const { ExplanationModelError, createUnconfiguredExplanationModel } =
        await import('../explanations/openai.js');
      const bad = fakeExplanationModel({
        answerFollowUp: async () => {
          throw new ExplanationModelError('bad shape', 'invalid_output');
        },
      });
      const { app, analysisRunId } = await analyse(cookie, repositoryId, affectedFixtureFiles(), {
        explanationModel: bad,
      });
      const assessment = await getAssessment(analysisRunId, INVOICE_RULE);

      const invalid = await followUp(app, cookie, assessment.id, { question: 'q' });
      expect(invalid.statusCode).toBe(502);

      const unconfigured = buildApp(
        testAppDeps({ db, explanationModel: createUnconfiguredExplanationModel() }),
      );
      const disabled = await followUp(unconfigured, cookie, assessment.id, { question: 'q' });
      expect(disabled.statusCode).toBe(503);

      // The verdict is untouched either way.
      const [row] = await db.db
        .select()
        .from(schema.impactAssessments)
        .where(eq(schema.impactAssessments.id, assessment.id));
      expect(row?.status).toBe('AFFECTED');

      await cleanupUser(userId);
    });
  });
});
