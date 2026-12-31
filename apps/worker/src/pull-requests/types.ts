export type PullRequestAttemptStatus = 'PENDING' | 'RUNNING' | 'OPENED' | 'REFUSED' | 'FAILED';

export type PullRequestFailureCategory =
  | 'STALE_BASE'
  | 'POLICY_REFUSAL'
  | 'GITHUB_PERMISSION_FAILURE'
  | 'GITHUB_RULESET_FAILURE'
  | 'BRANCH_COLLISION'
  | 'PATCH_APPLICATION_FAILURE'
  | 'GITHUB_API_FAILURE'
  | 'RATE_LIMITED'
  /** GitHub says the person who asked cannot write to the repository. */
  | 'REQUESTER_NOT_PERMITTED'
  /** GitHub gave no usable answer about the person who asked. */
  | 'REQUESTER_ACCESS_UNCONFIRMED';

export interface PublishContext {
  patchAttemptId: string;
  /** The assessment this patch attempt belongs to. Publication is deduplicated per assessment, not per attempt -- re-running "Prepare fix" appends a new PatchAttempt for the same change. */
  impactAssessmentId: string;
  patchAttemptStatus: string;
  diff: string | null;
  changedFiles: string[];
  transformationKind: string;
  /** The checks run on the prepared fix, or null if none were saved or they cannot be read. */
  postconditionChecks: { name: string; passed: boolean }[] | null;
  verificationRunId: string;
  verificationRunStatus: string;
  /** The hash of the diff that was verified, or null if the saved record of it cannot be read. */
  verificationDiffSha256: string | null;
  verificationSteps: {
    kind: string;
    status: string;
    exitCode: number | null;
  }[];
  nodeVersion: string | null;
  nodeVersionSource: string | null;
  packageManager: string | null;
  sandboxRuntime: string | null;
  repositoryOwner: string;
  repositoryName: string;
  repositoryFullName: string;
  githubInstallationId: number;
  defaultBranch: string;
  /** The exact RepositorySnapshot commit SHA the PatchAttempt's diff was generated against -- the required base for both the stale-base check and the new commit's single parent. */
  analysedCommitSha: string;
  providerChangeTitle: string;
  providerChangeSourceUrl: string;
  providerChangeExternalId: string;
  migrationRequirement: string;
  /** Who asked for this pull request, or null if that was never recorded. */
  requestedBy: { githubUserId: number; githubLogin: string } | null;
}

/** Saved JSON that could not be read while loading a PublishContext: what it
 * was and which fields stopped it, never what it held. */
export interface UnreadableRecord {
  record: 'verification record' | 'check results';
  unreadableFields: string[];
}

export interface PublishOutcome {
  status: PullRequestAttemptStatus;
  failureCategory: PullRequestFailureCategory | null;
  failureReason: string | null;
  branchName: string | null;
  commitSha: string | null;
  githubPrNumber: number | null;
  githubPrUrl: string | null;
}
