import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withExtractedArchiveForVerification } from '@patchwork/archive';
import {
  askRepositoryPermission,
  type GitHubAppAuth,
  type GitHubClient,
  type InstallationToken,
  type WriteStep,
  type WriteToken,
} from '@patchwork/github';
import { resolveBotIdentity } from './bot-identity.js';
import { classifyGitHubError } from './classify.js';
import { deriveBranchName, deriveCommitMessage, derivePrBody, derivePrTitle } from './policy.js';
import { reconstructFinalFileContents } from './reconstruct.js';
import type { PublishContext, PublishOutcome, PullRequestFailureCategory } from './types.js';

const FORBIDDEN_PATH_PATTERNS: RegExp[] = [
  /(^|\/)package\.json$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)\.github\//,
];

export interface PublishDeps {
  githubClient: GitHubClient;
  githubAppAuth: GitHubAppAuth;
  appSlug: string;
  /**
   * Every OTHER PullRequestAttempt for the same PatchAttempt that has a
   * persisted commit_sha, newest first -- fetched by the caller
   * (apps/worker/src/pull-requests/process.ts) before invoking this pure
   * orchestration function, so run.ts itself stays DB-free and testable
   * against only a fake GitHubClient, matching verification/run.ts's own
   * architecture (DB access lives in persistence.ts/process.ts, never in
   * the orchestration function itself).
   */
  priorCommitShas: string[];
  /**
   * A still-OPENED Patchwork pull request belonging to a DIFFERENT
   * PatchAttempt of the same ImpactAssessment, or null if there is none --
   * fetched by process.ts for the same DB-free reason as priorCommitShas.
   * Its presence means Patchwork has already published this change; opening
   * a second pull request for it is refused below.
   */
  assessmentOpenedPullRequest: { githubPrNumber: number | null; githubPrUrl: string | null } | null;
}

function refused(category: PullRequestFailureCategory, reason: string): PublishOutcome {
  return {
    status: 'REFUSED',
    failureCategory: category,
    failureReason: reason,
    branchName: null,
    commitSha: null,
    githubPrNumber: null,
    githubPrUrl: null,
  };
}

function failed(
  category: PullRequestFailureCategory,
  reason: string,
  branchName: string | null = null,
  commitSha: string | null = null,
): PublishOutcome {
  return {
    status: 'FAILED',
    failureCategory: category,
    failureReason: reason,
    branchName,
    commitSha,
    githubPrNumber: null,
    githubPrUrl: null,
  };
}

function opened(
  branchName: string,
  commitSha: string,
  prNumber: number,
  prUrl: string,
): PublishOutcome {
  return {
    status: 'OPENED',
    failureCategory: null,
    failureReason: null,
    branchName,
    commitSha,
    githubPrNumber: prNumber,
    githubPrUrl: prUrl,
  };
}

/**
 * Every reason here ends with what to do next: they share one category, so
 * the report cannot work it out from that.
 *
 * Re-verifies every eligibility rule server-side, from freshly-read
 * persisted state -- defense in depth alongside the API's own offline
 * checks at enqueue time, since this is the actual point a GitHub write
 * happens. Every one of these is a pure, already-persisted-data check;
 * none require a GitHub call (the one check that does -- current default
 * branch HEAD -- happens separately below as the stale-base check).
 */
function reVerifyEligibility(
  context: PublishContext,
  assessmentOpenedPullRequest: PublishDeps['assessmentOpenedPullRequest'],
): { kind: 'ok'; diff: string } | { kind: 'refused'; reason: string } {
  if (assessmentOpenedPullRequest) {
    const prLabel =
      assessmentOpenedPullRequest.githubPrNumber === null
        ? 'a pull request'
        : `pull request #${assessmentOpenedPullRequest.githubPrNumber}`;
    return {
      kind: 'refused',
      reason: `Patchwork already opened ${prLabel} for this change from an earlier patch attempt, so it did not open a second one. Review that one instead.`,
    };
  }
  if (context.patchAttemptStatus !== 'GENERATED') {
    return {
      kind: 'refused',
      reason: `This fix was not prepared successfully (its status is ${context.patchAttemptStatus}), so nothing was published. Prepare the fix again, then verify it.`,
    };
  }
  if (!context.diff || context.changedFiles.length === 0) {
    return {
      kind: 'refused',
      reason:
        'This fix changes nothing, so nothing was published. Prepare the fix again, then verify it.',
    };
  }
  if (context.verificationRunStatus !== 'PASSED') {
    return {
      kind: 'refused',
      reason: `This fix has not passed its sandbox verification (its status is ${context.verificationRunStatus}), so nothing was published. Verify the fix again.`,
    };
  }
  if (context.postconditionChecks === null) {
    return {
      kind: 'refused',
      reason:
        'The saved check results for this fix are missing or cannot be read, so nothing was published. Prepare the fix again, then verify it.',
    };
  }
  if (context.verificationDiffSha256 === null) {
    return {
      kind: 'refused',
      reason:
        'The saved verification record cannot be read, so nothing was published. Verify the fix again.',
    };
  }
  const actualDiffSha256 = createHash('sha256').update(context.diff).digest('hex');
  if (context.verificationDiffSha256 !== actualDiffSha256) {
    return {
      kind: 'refused',
      reason:
        'This fix is not the one that was verified, so nothing was published. Verify the fix again.',
    };
  }
  for (const path of context.changedFiles) {
    if (FORBIDDEN_PATH_PATTERNS.some((pattern) => pattern.test(path))) {
      return {
        kind: 'refused',
        reason: `This fix changes ${path}, which Patchwork never publishes automatically. Make this change by hand, using the diff above.`,
      };
    }
  }
  return { kind: 'ok', diff: context.diff };
}

/**
 * A token for `step` if GitHub confirms, now, that the person who asked for
 * this pull request can write to the repository; otherwise the outcome to
 * stop with. This is the only place a WriteToken is made, and every GitHub
 * call that writes needs one for its own step. The API checked this when the
 * request was queued, but any amount of time can pass before the worker gets
 * here, so it is asked again immediately before each step that writes. Never
 * cached.
 */
async function confirmRequesterCanWrite<Step extends WriteStep>(
  _step: Step,
  context: PublishContext,
  deps: PublishDeps,
  installationToken: InstallationToken,
  written: { branchName: string; commitSha: string } | null = null,
): Promise<
  { kind: 'confirmed'; token: WriteToken<Step> } | { kind: 'refused'; outcome: PublishOutcome }
> {
  const stop = (outcome: PublishOutcome) => ({
    kind: 'refused' as const,
    outcome: { ...outcome, ...written },
  });
  const { requestedBy, repositoryFullName } = context;
  if (requestedBy === null) {
    return stop(
      refused(
        'REQUESTER_NOT_PERMITTED',
        'there is no record of who asked for this pull request, so their write access could not be checked -- ask for it again',
      ),
    );
  }

  const permission = await askRepositoryPermission(
    {
      githubClient: deps.githubClient,
      getInstallationToken: deps.githubAppAuth.getInstallationToken,
    },
    {
      owner: context.repositoryOwner,
      name: context.repositoryName,
      githubInstallationId: context.githubInstallationId,
      ...requestedBy,
    },
  );
  switch (permission) {
    case 'write':
      return { kind: 'confirmed', token: installationToken as WriteToken<Step> };
    case 'unavailable':
      return stop(
        failed(
          'REQUESTER_ACCESS_UNCONFIRMED',
          `GitHub could not confirm that @${requestedBy.githubLogin} still has write access to ${repositoryFullName}, so Patchwork did not open a pull request. Try again shortly.`,
        ),
      );
    case 'read':
    case 'denied':
      return stop(
        refused(
          'REQUESTER_NOT_PERMITTED',
          `GitHub says @${requestedBy.githubLogin}, who asked for this pull request, does not have write access to ${repositoryFullName}, so Patchwork did not open it.`,
        ),
      );
  }
}

/**
 * Downloads the exact analysed snapshot, reconstructs each changed
 * file's final content from that snapshot plus the exact persisted diff
 * (never current mutable HEAD), and creates blobs/a tree/a commit object
 * -- not yet reachable from any ref. Nothing is visible on GitHub until
 * the caller successfully creates the branch ref pointing at the
 * returned commit SHA.
 */
async function buildNewCommit(
  context: PublishContext,
  diff: string,
  deps: PublishDeps,
  installationToken: InstallationToken,
): Promise<{ kind: 'ok'; commitSha: string } | { kind: 'failed'; outcome: PublishOutcome }> {
  const downloadDir = await mkdtemp(join(tmpdir(), 'patchwork-pr-download-'));
  const archivePath = join(downloadDir, 'archive.tar.gz');

  let filesByPath: Map<string, string>;
  try {
    try {
      await deps.githubClient.downloadRepositoryArchive(
        context.repositoryOwner,
        context.repositoryName,
        context.analysedCommitSha,
        installationToken,
        archivePath,
      );
    } catch (error) {
      const { category, reason } = classifyGitHubError(error, 'other');
      return { kind: 'failed', outcome: failed(category, reason) };
    }

    const extraction = await withExtractedArchiveForVerification(archivePath, (result) => result);
    if (extraction.truncated) {
      return {
        kind: 'failed',
        outcome: failed(
          'GITHUB_API_FAILURE',
          'repository snapshot extraction was truncated -- refusing to publish against an incomplete snapshot',
        ),
      };
    }

    const originalContentByPath = new Map<string, string>();
    for (const file of extraction.files) {
      if (context.changedFiles.includes(file.path)) {
        originalContentByPath.set(
          file.path,
          Buffer.from(file.contentBase64, 'base64').toString('utf-8'),
        );
      }
    }

    const reconstructed = reconstructFinalFileContents(
      diff,
      context.changedFiles,
      originalContentByPath,
    );
    if (reconstructed.kind !== 'ok') {
      return { kind: 'failed', outcome: failed('PATCH_APPLICATION_FAILURE', reconstructed.reason) };
    }
    filesByPath = reconstructed.filesByPath;
  } finally {
    await rm(downloadDir, { recursive: true, force: true });
  }

  const permission = await confirmRequesterCanWrite('commit', context, deps, installationToken);
  if (permission.kind === 'refused') return { kind: 'failed', outcome: permission.outcome };

  try {
    const baseTreeSha = await deps.githubClient.getCommitTreeSha(
      context.repositoryOwner,
      context.repositoryName,
      context.analysedCommitSha,
      installationToken,
    );

    const entries: { path: string; blobSha: string }[] = [];
    for (const [path, content] of filesByPath) {
      const blobSha = await deps.githubClient.createBlob(
        context.repositoryOwner,
        context.repositoryName,
        Buffer.from(content, 'utf-8').toString('base64'),
        permission.token,
      );
      entries.push({ path, blobSha });
    }

    const treeSha = await deps.githubClient.createTree(
      context.repositoryOwner,
      context.repositoryName,
      baseTreeSha,
      entries,
      permission.token,
    );

    const author = await resolveBotIdentity(deps.githubClient, deps.appSlug);
    const commitSha = await deps.githubClient.createCommit(
      context.repositoryOwner,
      context.repositoryName,
      {
        message: deriveCommitMessage(context),
        treeSha,
        parentShas: [context.analysedCommitSha],
        author,
      },
      permission.token,
    );

    return { kind: 'ok', commitSha };
  } catch (error) {
    const { category, reason } = classifyGitHubError(error, 'other');
    return { kind: 'failed', outcome: failed(category, reason) };
  }
}

/**
 * Publishes one PASSED VerificationRun's already-verified PatchAttempt to
 * GitHub. Every step re-checks live GitHub state rather than trusting
 * this attempt's own (or a prior attempt's) persisted fields as proof an
 * earlier write happened -- a crash can occur after GitHub successfully
 * creates a ref/commit/PR but before that success is persisted, so
 * recovery always reconciles against GitHub itself. See docs/verification.md-
 * style reasoning in types.ts's doc comment for the full rationale.
 */
export async function publishPullRequest(
  context: PublishContext,
  deps: PublishDeps,
): Promise<PublishOutcome> {
  const eligibility = reVerifyEligibility(context, deps.assessmentOpenedPullRequest);
  if (eligibility.kind === 'refused') return refused('POLICY_REFUSAL', eligibility.reason);
  const { diff } = eligibility;

  let installationToken: InstallationToken;
  try {
    installationToken = await deps.githubAppAuth.getInstallationToken(context.githubInstallationId);
  } catch (error) {
    const { category, reason } = classifyGitHubError(error, 'other');
    return failed(category, `could not obtain an installation token: ${reason}`);
  }

  // Stale-base check: current default-branch HEAD MUST equal the exact
  // commit SHA this patch was analysed against. No rebase, no
  // three-way merge, no "probably still applies."
  let currentHeadSha: string;
  try {
    currentHeadSha = await deps.githubClient.getBranchCommitSha(
      context.repositoryOwner,
      context.repositoryName,
      context.defaultBranch,
      installationToken,
    );
  } catch (error) {
    const { category, reason } = classifyGitHubError(error, 'other');
    return failed(category, `could not verify the current default branch: ${reason}`);
  }
  if (currentHeadSha !== context.analysedCommitSha) {
    return refused(
      'STALE_BASE',
      `The repository's default branch has moved since this fix was analysed (from ${context.analysedCommitSha.slice(0, 7)} to ${currentHeadSha.slice(0, 7)}), so nothing was published.`,
    );
  }

  const branchName = deriveBranchName(context.transformationKind, context.patchAttemptId);
  const priorCommitSha = deps.priorCommitShas[0] ?? null;

  let existingRefSha: string | null;
  try {
    existingRefSha = await deps.githubClient.getBranchRefSha(
      context.repositoryOwner,
      context.repositoryName,
      branchName,
      installationToken,
    );
  } catch (error) {
    const { category, reason } = classifyGitHubError(error, 'other');
    return failed(category, reason);
  }

  let commitSha: string;

  if (existingRefSha !== null) {
    // The branch already exists on GitHub -- reconcile, never overwrite.
    if (priorCommitSha !== null && existingRefSha === priorCommitSha) {
      commitSha = existingRefSha;
    } else {
      return failed(
        'BRANCH_COLLISION',
        `a branch named ${branchName} already exists and does not point at a commit Patchwork created for this patch attempt`,
        branchName,
      );
    }
  } else {
    // No ref yet. Reuse a still-valid prior commit object if one exists
    // (do not create an unnecessary duplicate commit); otherwise build
    // fresh from the exact snapshot + exact diff.
    let reusableCommitSha: string | null = null;
    if (priorCommitSha !== null) {
      try {
        await deps.githubClient.getCommitTreeSha(
          context.repositoryOwner,
          context.repositoryName,
          priorCommitSha,
          installationToken,
        );
        reusableCommitSha = priorCommitSha;
      } catch {
        reusableCommitSha = null;
      }
    }

    if (reusableCommitSha !== null) {
      commitSha = reusableCommitSha;
    } else {
      const built = await buildNewCommit(context, diff, deps, installationToken);
      if (built.kind !== 'ok') return built.outcome;
      commitSha = built.commitSha;
    }

    const permission = await confirmRequesterCanWrite('branch', context, deps, installationToken);
    if (permission.kind === 'refused') return permission.outcome;

    try {
      await deps.githubClient.createBranchRef(
        context.repositoryOwner,
        context.repositoryName,
        branchName,
        commitSha,
        permission.token,
      );
    } catch (error) {
      const { category, reason } = classifyGitHubError(error, 'branch_ref');
      return failed(category, reason, branchName, commitSha);
    }
  }

  // PR reconciliation: a live head-branch lookup before ever calling
  // create, so a prior attempt that created the PR but crashed before
  // persisting it is discovered and reused, never duplicated.
  try {
    const existingOpenPrs = await deps.githubClient.listOpenPullRequestsForHead(
      context.repositoryOwner,
      context.repositoryName,
      branchName,
      installationToken,
    );
    const existing = existingOpenPrs[0];
    if (existing) {
      return opened(branchName, commitSha, existing.number, existing.url);
    }

    const permission = await confirmRequesterCanWrite(
      'pull_request',
      context,
      deps,
      installationToken,
      { branchName, commitSha },
    );
    if (permission.kind === 'refused') return permission.outcome;

    const created = await deps.githubClient.createPullRequest(
      context.repositoryOwner,
      context.repositoryName,
      {
        title: derivePrTitle(context),
        body: derivePrBody(context, { branchName, commitSha }),
        head: branchName,
        base: context.defaultBranch,
      },
      permission.token,
    );
    return opened(branchName, commitSha, created.number, created.url);
  } catch (error) {
    const { category, reason } = classifyGitHubError(error, 'pull_request');
    return failed(category, reason, branchName, commitSha);
  }
}
