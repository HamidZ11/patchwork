export type { VerificationManifest } from '@patchwork/db/stored-json';

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn';

export type VerificationStatus =
  'PENDING' | 'RUNNING' | 'PASSED' | 'FAILED' | 'REFUSED' | 'TIMED_OUT' | 'INFRA_ERROR';

export type FailureCategory =
  | 'CUSTOMER_REPO_FAILURE'
  | 'PATCH_FAILURE'
  | 'POLICY_REFUSAL'
  | 'SANDBOX_INFRA_FAILURE'
  | 'TIMEOUT';

export type StepKind = 'patch_apply' | 'install' | 'typecheck' | 'test';
export type StepStatus = 'PASSED' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED';

export interface StepResult {
  sequence: number;
  kind: StepKind;
  command: string;
  status: StepStatus;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  truncated: boolean;
  startedAt: Date;
  completedAt: Date;
}

export interface VerificationOutcome {
  status: VerificationStatus;
  failureCategory: FailureCategory | null;
  failureReason: string | null;
  steps: StepResult[];
  sandboxRuntime: string | null;
}
