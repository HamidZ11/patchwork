import { Fragment } from 'react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ArrowLeft, ChevronRight, ExternalLink } from 'lucide-react';
import { apiFetch } from '@/lib/api';
import { ErrorBanner, WarningNotice, hasErrorMessage } from '@/components/error-banner';
import { FormSubmitButton } from '@/components/form-submit-button';
import {
  ExplainAssessment,
  type ExplainResult,
  type Explanation,
  type FollowUpResult,
  type FollowUpTurn,
  type SupportingFact,
} from './explain-assessment';
import { AccessUnconfirmed } from '@/components/access-unconfirmed';
import { buttonVariantClassName } from '@/components/button-styles';
import { AssessmentSelector, type AssessmentTab } from './assessment-selector';
import { buildRepositoryIndex } from '../../repositories/repository-index';
import {
  formatAbsoluteTime,
  formatRelativeTime,
  type Repository,
} from '../../repositories/repository-state';
import { Breakable } from '../../repositories/breakable';
import { TechText } from '../../repositories/tech-text';
import { PAGE_MAIN } from '../../repositories/section';

interface InstalledSdk {
  packageName: string;
  workspacePath: string;
  declaredRange: string;
  resolvedVersion: string | null;
  resolutionStatus: string;
  /** The manifest the range was declared in -- real provenance for the
   * declared-range ledger row. Present in the payload; previously just not
   * declared here. */
  manifestPath: string;
}

/** Always `UNKNOWN` under the current backend schema, carrying the real
 * reason it is unknown. Optional here only defensively: older persisted
 * evidence blobs predate the field, and a missing row must render as
 * nothing rather than as a fabricated "known" value. */
interface AccountVersionEvidence {
  status: string;
  reason: string;
}

interface AnalysisRunEvidence {
  installedSdks: InstalledSdk[];
  accountVersion?: AccountVersionEvidence;
}

/** "stripe" reads as a package name; "Stripe" reads as the product this
 * page is actually about -- a display-only capitalization, not a change
 * to the underlying evidence. Only prefixes with a real workspace path
 * (never the placeholder "." for the common single-workspace case). */
function formatSdkEvidence(sdk: InstalledSdk): string {
  const label = sdk.packageName === 'stripe' ? 'Stripe' : sdk.packageName;
  const prefix = sdk.workspacePath ? `${sdk.workspacePath}: ` : '';
  return `${prefix}${label} ${sdk.resolvedVersion ?? 'unresolved'} (declared ${sdk.declaredRange})`;
}

interface Finding {
  workspacePath: string;
  sourceFile: string;
  line: number;
  matchedSymbol: string;
}

interface AmbiguousReference {
  sourceFile: string;
  line: number;
}

interface WorkspaceCoverage {
  workspacePath: string;
  applicability: 'APPLICABLE' | 'NOT_APPLICABLE' | 'UNKNOWN';
  applicabilityReason: string;
  sourceFilesScanned: number;
  filesFailedToLoad: string[];
  ambiguousReferences: AmbiguousReference[];
}

interface PostconditionCheck {
  name: string;
  passed: boolean;
  detail: string;
}

type VerificationRunStatus =
  'PENDING' | 'RUNNING' | 'PASSED' | 'FAILED' | 'REFUSED' | 'TIMED_OUT' | 'INFRA_ERROR';

interface VerificationStep {
  sequence: number;
  kind: string;
  command: string;
  status: 'PASSED' | 'FAILED' | 'TIMED_OUT' | 'SKIPPED';
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number | null;
  stdoutExcerpt: string | null;
  stderrExcerpt: string | null;
  truncated: boolean;
  /** Frontend-synthesized placeholder for a canonical step kind absent from
   * the real manifest (e.g. no test script declared) -- never persisted,
   * never mistaken for a real SKIPPED step. See VerificationSection. */
  notRun?: boolean;
}

interface VerificationRun {
  id: string;
  status: VerificationRunStatus;
  failureCategory: string | null;
  failureReason: string | null;
  manifestVersion: string | null;
  sandboxProvider: string | null;
  sandboxRuntime: string | null;
  nodeVersion: string | null;
  nodeVersionSource: string | null;
  packageManager: string | null;
  createdAt: string;
  /** The run passed, but the record of what it verified cannot be read. It is
   * then never shown as passed, and never publishable. */
  recordUnreadable: boolean;
  /** The code publishing this fix would be refused with, known from the saved
   * fix alone. It stands on every visit, unlike the error in the URL. */
  publishRefusal: string | null;
  steps: VerificationStep[];
}

type PullRequestAttemptStatus = 'PENDING' | 'RUNNING' | 'OPENED' | 'REFUSED' | 'FAILED';

type PullRequestFailureCategory =
  | 'STALE_BASE'
  | 'POLICY_REFUSAL'
  | 'GITHUB_PERMISSION_FAILURE'
  | 'GITHUB_RULESET_FAILURE'
  | 'BRANCH_COLLISION'
  | 'PATCH_APPLICATION_FAILURE'
  | 'GITHUB_API_FAILURE'
  | 'RATE_LIMITED'
  | 'REQUESTER_NOT_PERMITTED'
  | 'REQUESTER_ACCESS_UNCONFIRMED';

interface PullRequestAttempt {
  id: string;
  status: PullRequestAttemptStatus;
  failureCategory: PullRequestFailureCategory | null;
  failureReason: string | null;
  branchName: string | null;
  commitSha: string | null;
  githubPrNumber: number | null;
  githubPrUrl: string | null;
  createdAt: string;
  completedAt: string | null;
}

interface PatchAttempt {
  id: string;
  status: 'GENERATED' | 'REFUSED' | 'FAILED';
  refusalReason: string | null;
  failureReason: string | null;
  changedFiles: string[];
  diff: string | null;
  /** Null on a prepared fix when its saved results are missing or cannot be
   * read. It is then never shown as validated, and never publishable. */
  postconditionResult: PostconditionCheck[] | null;
  createdAt: string;
  verificationRuns: VerificationRun[];
  pullRequestAttempts: PullRequestAttempt[];
}

interface AssessmentDetail {
  id: string;
  status: 'AFFECTED' | 'NOT_AFFECTED' | 'UNCERTAIN';
  reason: string;
  /**
   * Null when the API couldn't validate the persisted coverage JSON
   * against the current ImpactCoverage contract (a legacy row from an
   * older analyzer version). Never defaulted to an empty workspace list --
   * that would read as "fully scanned, nothing found" and misrepresent
   * genuinely unavailable evidence as a confirmed negative.
   */
  coverage: { workspaces: WorkspaceCoverage[] } | null;
  findings: Finding[];
  providerChangeTitle: string;
  providerChangeSourceUrl: string;
  migrationRequirement: string;
  predicateKind: string;
  remediationSupported: boolean;
  patchAttempts: PatchAttempt[];
}

interface AnalysisRunDetail {
  id: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  repositoryFullName: string;
  commitSha: string;
  evidence: AnalysisRunEvidence | null;
  /** The saved evidence could not be read, which is why it is null. */
  evidenceUnreadable: boolean;
  /** Whether GitHub says this viewer can write to the repository. Decides only
   * what is offered: the API and the worker each check again. */
  viewerCanWrite: boolean;
  assessments: AssessmentDetail[];
}

const STATUS_ORDER: Record<AssessmentDetail['status'], number> = {
  AFFECTED: 0,
  UNCERTAIN: 1,
  NOT_AFFECTED: 2,
};

const STATUS_STYLE: Record<AssessmentDetail['status'], { dot: string; text: string }> = {
  AFFECTED: { dot: 'bg-mark-attention', text: 'text-attention' },
  UNCERTAIN: { dot: 'bg-mark-indeterminate', text: 'text-indeterminate' },
  NOT_AFFECTED: { dot: 'bg-mark-neutral', text: 'text-fg-tertiary' },
};

const STATUS_LABEL: Record<AssessmentDetail['status'], string> = {
  AFFECTED: 'Affected',
  UNCERTAIN: 'Uncertain',
  NOT_AFFECTED: 'Not affected',
};

/**
 * Where to go after an action that needs write access: back to the report,
 * naming the reason if the API refused it because GitHub did not confirm that
 * access, which can change between loading the page and pressing the button.
 */
function reportAfter(response: Response, analysisRunId: string): string {
  const report = `/analysis-runs/${analysisRunId}`;
  if (response.status === 403) return `${report}?error=write_access_required`;
  if (response.status === 503) return `${report}?error=access_unconfirmed`;
  return report;
}

/**
 * The same after publishing, except that no refusal is ever silent: one the
 * API names is explained, and any other still says that nothing was published.
 * It goes back to the change it is about, so what the reader is told to press
 * is on screen.
 */
async function reportAfterPublishing(
  response: Response,
  analysisRunId: string,
  assessmentId: string,
): Promise<string> {
  let report = reportAfter(response, analysisRunId);
  if (response.ok) return report;
  if (response.status !== 403 && response.status !== 503) {
    const body: unknown = await response.json().catch(() => null);
    const code = body && typeof body === 'object' && 'code' in body ? body.code : null;
    report += `?error=${hasErrorMessage(code) ? code : 'publish_refused'}`;
  }
  return `${report}&change=${encodeURIComponent(assessmentId)}`;
}

async function prepareFix(assessmentId: string, analysisRunId: string) {
  'use server';
  const response = await apiFetch(`/impact-assessments/${assessmentId}/patch-attempts`, {
    method: 'POST',
  });
  redirect(reportAfter(response, analysisRunId));
}

async function verifyInSandbox(patchAttemptId: string, analysisRunId: string) {
  'use server';
  const response = await apiFetch(`/patch-attempts/${patchAttemptId}/verification-runs`, {
    method: 'POST',
  });
  redirect(reportAfter(response, analysisRunId));
}

/**
 * Generates (or returns the cached) plain-English explanation of one
 * assessment. Unlike the other actions on this page it does not `redirect`:
 * an explanation changes nothing on the server that the page renders, so
 * re-rendering the route would be wasted work. It returns the result to the
 * client component instead, which is also what keeps a model failure scoped
 * to that one block rather than turning the page into an error.
 *
 * The assessment id is bound server-side; the browser never chooses it, and
 * never sees the API or the model provider.
 */
async function explainAssessment(assessmentId: string): Promise<ExplainResult> {
  'use server';
  const response = await apiFetch(`/impact-assessments/${assessmentId}/explanation`, {
    method: 'POST',
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    return {
      ok: false,
      message: body.message ?? 'The explanation could not be generated.',
    };
  }
  const { explanation } = (await response.json()) as { explanation: Explanation };
  return { ok: true, explanation };
}

/**
 * One follow-up question about an explained assessment. The assessment id is
 * bound server-side like the explanation's; the browser supplies only its
 * own earlier turns and the new question, which the API bounds and treats as
 * the reader's words, never as facts. Nothing is stored, so there is nothing
 * to re-render -- the answer goes straight back to the conversation.
 */
async function askFollowUp(
  assessmentId: string,
  history: FollowUpTurn[],
  question: string,
): Promise<FollowUpResult> {
  'use server';
  const response = await apiFetch(`/impact-assessments/${assessmentId}/explanation/follow-ups`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ history, question }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string };
    return { ok: false, message: body.message ?? 'The answer could not be generated.' };
  }
  const { answer } = (await response.json()) as { answer: string };
  return { ok: true, answer };
}

/** Starter questions, by verdict. Fixed copy, not generated: each is a
 * question the facts can answer for that verdict, so the first follow-up a
 * reader taps never asks for evidence Patchwork does not have. */
const FOLLOW_UP_SUGGESTIONS: Record<'AFFECTED' | 'UNCERTAIN', string[]> = {
  AFFECTED: [
    'Which files do I need to change?',
    'What breaks if I upgrade without changing them?',
    'How do I migrate this?',
  ],
  UNCERTAIN: [
    'What evidence is missing?',
    'What should I check by hand?',
    'Why can Patchwork not decide?',
  ],
};

async function createPullRequest(
  verificationRunId: string,
  analysisRunId: string,
  assessmentId: string,
) {
  'use server';
  const response = await apiFetch(`/verification-runs/${verificationRunId}/pull-requests`, {
    method: 'POST',
  });
  redirect(await reportAfterPublishing(response, analysisRunId, assessmentId));
}

function ExternalLinkIcon() {
  return <ExternalLink aria-hidden="true" className="size-3" />;
}

function ChevronIcon() {
  return (
    <ChevronRight
      aria-hidden="true"
      className="size-3.5 shrink-0 transition-transform duration-150 ease-out-strong group-open:rotate-90 motion-reduce:transition-none"
    />
  );
}

/**
 * How much weight a piece of applicability evidence actually carries.
 * `indeterminate` is the calibrated-uncertainty tone: it marks evidence
 * Patchwork genuinely does not have (`UNKNOWN`) or has only partially
 * (`DECLARED_ONLY` -- a declared range with no lockfile pin). It is
 * deliberately not the failure tone: not knowing something is not an
 * error, and rendering it as one would train the reader to dismiss it.
 * `CONFLICTING` is the one resolution state that does need review, so it
 * takes the attention role.
 */
function resolutionTone(status: string): { label: string; className: string } {
  switch (status) {
    case 'EXACT':
      return { label: 'Exact', className: 'text-fg-tertiary' };
    case 'DECLARED_ONLY':
      return { label: 'Declared only', className: 'text-indeterminate' };
    case 'CONFLICTING':
      return { label: 'Conflicting', className: 'text-attention' };
    case 'UNKNOWN':
      return { label: 'Unknown', className: 'text-indeterminate' };
    default:
      return { label: status, className: 'text-fg-tertiary' };
  }
}

interface LedgerRow {
  label: string;
  /** Rendered monospace: a version, a range, a path, a count. */
  value: string;
  /** The qualifier: resolution state, provenance, or why something is unknown. */
  note?: string;
  noteClassName?: string;
}

/**
 * The applicability evidence ledger: the facts behind the one-sentence
 * conclusion the opening already states. Aligned label / value / state
 * columns so the reader can scan what Patchwork knows -- and, just as
 * importantly, what it does not -- rather than parsing prose.
 *
 * Every row comes from real persisted evidence. Rows whose backing data is
 * absent are omitted entirely rather than rendered empty or defaulted, so
 * the ledger never implies coverage Patchwork does not have.
 */
function ApplicabilityLedger({
  evidence,
  workspaces,
}: {
  evidence: AnalysisRunEvidence | null;
  workspaces: WorkspaceCoverage[];
}) {
  const rows: LedgerRow[] = [];

  for (const sdk of evidence?.installedSdks ?? []) {
    const tone = resolutionTone(sdk.resolutionStatus);
    rows.push({
      label: sdk.workspacePath ? `${sdk.packageName} (${sdk.workspacePath})` : sdk.packageName,
      value: sdk.resolvedVersion ?? sdk.declaredRange,
      note: tone.label,
      noteClassName: tone.className,
    });
    rows.push({
      label: 'Declared range',
      value: sdk.declaredRange,
      note: sdk.manifestPath,
    });
  }

  // Always UNKNOWN today, and materially so: several rules can only be
  // decided from the account's pinned API version, which Patchwork cannot
  // read without a live Stripe call. Showing it is what keeps an UNCERTAIN
  // verdict legible rather than arbitrary.
  if (evidence?.accountVersion) {
    rows.push({
      label: 'Account API version',
      value: resolutionTone(evidence.accountVersion.status).label,
      note: evidence.accountVersion.reason,
      noteClassName: 'text-indeterminate',
    });
  }

  for (const workspace of workspaces) {
    const scope = workspace.workspacePath ? ` (${workspace.workspacePath})` : '';
    rows.push({
      label: `Source files scanned${scope}`,
      value: String(workspace.sourceFilesScanned),
      note: APPLICABILITY_LABEL[workspace.applicability] ?? workspace.applicability,
      noteClassName:
        workspace.applicability === 'UNKNOWN' ? 'text-indeterminate' : 'text-fg-tertiary',
    });
    if (workspace.filesFailedToLoad.length > 0) {
      rows.push({
        label: 'Files not readable',
        value: String(workspace.filesFailedToLoad.length),
        note: 'scan incomplete for these files',
        noteClassName: 'text-indeterminate',
      });
    }
    if (workspace.ambiguousReferences.length > 0) {
      rows.push({
        label: 'Unresolved references',
        value: String(workspace.ambiguousReferences.length),
        note: 'could not be resolved to a definition',
        noteClassName: 'text-indeterminate',
      });
    }
  }

  if (rows.length === 0) return null;

  return (
    <dl className="grid min-w-0 gap-x-6 gap-y-3 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
      {rows.map((row, index) => (
        <Fragment key={`${row.label}-${index}`}>
          <dt className="min-w-0 text-ui text-fg-tertiary">{row.label}</dt>
          <dd className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <span className="font-mono text-xs break-all text-fg">{row.value}</span>
            {row.note && (
              <span className={`text-xs ${row.noteClassName ?? 'text-fg-tertiary'}`}>
                {row.note}
              </span>
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

const APPLICABILITY_LABEL: Record<WorkspaceCoverage['applicability'], string> = {
  APPLICABLE: 'applicable',
  NOT_APPLICABLE: 'not applicable',
  UNKNOWN: 'applicability unknown',
};

function CoverageDetail({ workspaces }: { workspaces: WorkspaceCoverage[] }) {
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-fg-tertiary hover:text-fg-secondary">
        <ChevronIcon />
        Coverage detail
      </summary>
      <div className="mt-2 flex flex-col gap-3 border-l border-rule pl-3">
        {workspaces.map((workspace) => (
          <div key={workspace.workspacePath} className="flex flex-col gap-0.5 text-xs">
            <span className="font-mono text-fg-tertiary">
              {workspace.workspacePath || '.'} · {workspace.applicability}
            </span>
            <span className="text-fg-tertiary">{workspace.applicabilityReason}</span>
            <span className="text-fg-tertiary">
              {workspace.sourceFilesScanned} file(s) scanned
              {workspace.filesFailedToLoad.length > 0 &&
                ` · ${workspace.filesFailedToLoad.length} failed to load`}
              {workspace.ambiguousReferences.length > 0 &&
                ` · ${workspace.ambiguousReferences.length} ambiguous reference(s)`}
            </span>
            {workspace.ambiguousReferences.map((ref) => (
              <span key={`${ref.sourceFile}:${ref.line}`} className="font-mono text-fg-tertiary">
                Unresolved: {ref.sourceFile}:{ref.line}
              </span>
            ))}
          </div>
        ))}
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Diff rendering: a real per-file, line-numbered, gutter'd diff table --
// see DESIGN.md Section 20 for why this is hand-rolled rather than a
// dependency (the unified-diff format Patchwork produces is simple enough
// to parse directly, and every existing library either wants a browser
// runtime or brings its own opinionated CSS that would fight this file's
// zinc palette). Treated as a real evidence artifact, not `<pre>{text}</pre>`.
// ---------------------------------------------------------------------------

interface DiffLine {
  type: 'add' | 'del' | 'context';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

interface DiffHunk {
  lines: DiffLine[];
}

interface DiffFile {
  path: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of diff.split('\n')) {
    if (line.startsWith('Index: ')) {
      currentFile = {
        path: line.slice('Index: '.length).trim(),
        hunks: [],
        additions: 0,
        deletions: 0,
      };
      files.push(currentFile);
      currentHunk = null;
      continue;
    }
    if (line.startsWith('===') || line.startsWith('--- ') || line.startsWith('+++ ')) continue;

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      if (!currentFile) continue;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      currentHunk = { lines: [] };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (!currentFile || !currentHunk) continue;
    if (line.startsWith('+')) {
      currentHunk.lines.push({ type: 'add', oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
      currentFile.additions += 1;
    } else if (line.startsWith('-')) {
      currentHunk.lines.push({ type: 'del', oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
      currentFile.deletions += 1;
    } else {
      const text = line.startsWith(' ') ? line.slice(1) : line;
      currentHunk.lines.push({ type: 'context', oldLine, newLine, text });
      oldLine += 1;
      newLine += 1;
    }
  }
  return files;
}

const DIFF_ROW_BG: Record<DiffLine['type'], string> = {
  add: 'bg-diff-add-bg',
  del: 'bg-diff-del-bg',
  context: '',
};

const DIFF_TEXT_COLOR: Record<DiffLine['type'], string> = {
  add: 'text-diff-add-fg',
  del: 'text-diff-del-fg',
  context: 'text-fg-tertiary',
};

const DIFF_MARKER: Record<DiffLine['type'], string> = { add: '+', del: '-', context: ' ' };

function DiffFileView({ file }: { file: DiffFile }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-control bg-raised shadow-hairline">
      <div className="flex items-center justify-between gap-3 border-b border-rule px-3 py-2">
        <span className="font-mono text-xs font-medium text-fg-secondary">{file.path}</span>
        <span className="font-mono text-xs">
          <span className="text-success">+{file.additions}</span>{' '}
          <span className="text-failure">-{file.deletions}</span>
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse font-mono text-xs leading-relaxed">
          <tbody>
            {file.hunks.map((hunk, hunkIndex) => (
              <Fragment key={hunkIndex}>
                {hunkIndex > 0 && (
                  <tr aria-hidden="true">
                    <td colSpan={3} className="h-2 border-t border-rule" />
                  </tr>
                )}
                {hunk.lines.map((line, lineIndex) => (
                  <tr key={lineIndex} className={DIFF_ROW_BG[line.type]}>
                    <td className="select-none px-2 py-0.5 text-right text-fg-faint">
                      {line.oldLine ?? ''}
                    </td>
                    <td className="select-none px-2 py-0.5 text-right text-fg-faint">
                      {line.newLine ?? ''}
                    </td>
                    <td
                      className={`w-full px-2 py-0.5 whitespace-pre ${DIFF_TEXT_COLOR[line.type]}`}
                    >
                      {DIFF_MARKER[line.type]}
                      {line.text}
                    </td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function DiffView({ diff }: { diff: string }) {
  const files = parseDiff(diff);
  if (files.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {files.map((file) => (
        <DiffFileView key={file.path} file={file} />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------

const STEP_LABEL: Record<string, string> = {
  patch_apply: 'Patch apply',
  install: 'Install dependencies',
  typecheck: 'Typecheck',
  test: 'Tests',
};

/** The kinds a verification run always has a defined answer for, one way
 * or another -- either a real executed step, or (per CLAUDE.md's "never
 * imply a check ran when it did not") an explicit "Not run" row. Excludes
 * patch_apply, which is rendered faithfully from real steps only (it can
 * legitimately appear zero, one, or two times -- a dry-run check plus the
 * real apply -- and its absence is already explained by the run's own
 * status/failureReason). */
const CANONICAL_STEP_KINDS = ['install', 'typecheck', 'test'] as const;

function stepLabel(step: VerificationStep): string {
  if (step.kind === 'patch_apply') {
    return step.command.includes('--dry-run') ? 'Patch check' : 'Patch apply';
  }
  return STEP_LABEL[step.kind] ?? step.kind;
}

/** Appends an explicit "Not run" placeholder for every canonical step kind
 * missing from the real, persisted step list -- never silently omitted,
 * per DESIGN.md Section 34's zero-exception rule against implying a check
 * ran when it did not. */
function withNotRunSteps(steps: VerificationStep[]): VerificationStep[] {
  const presentKinds = new Set(steps.map((step) => step.kind));
  const notRun: VerificationStep[] = CANONICAL_STEP_KINDS.filter(
    (kind) => !presentKinds.has(kind),
  ).map((kind, index) => ({
    sequence: 10_000 + index,
    kind,
    command: '',
    status: 'SKIPPED',
    exitCode: null,
    timedOut: false,
    durationMs: null,
    stdoutExcerpt: null,
    stderrExcerpt: null,
    truncated: false,
    notRun: true,
  }));
  return [...steps, ...notRun];
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const VERIFICATION_STATUS_STYLE: Record<VerificationRunStatus, { dot: string; text: string }> = {
  PENDING: { dot: 'bg-mark-neutral', text: 'text-fg-tertiary' },
  RUNNING: { dot: 'animate-pulse bg-mark-indeterminate', text: 'text-indeterminate' },
  PASSED: { dot: 'bg-mark-success', text: 'text-success' },
  FAILED: { dot: 'bg-mark-failure', text: 'text-failure' },
  REFUSED: { dot: 'bg-mark-neutral', text: 'text-fg-tertiary' },
  TIMED_OUT: { dot: 'bg-mark-failure', text: 'text-failure' },
  INFRA_ERROR: { dot: 'bg-mark-failure', text: 'text-failure' },
};

const ACTIVE_VERIFICATION_STATUSES = new Set<VerificationRunStatus>(['PENDING', 'RUNNING']);
const RETRYABLE_VERIFICATION_STATUSES = new Set<VerificationRunStatus>([
  'FAILED',
  'TIMED_OUT',
  'INFRA_ERROR',
]);

/** Whether this run still proves something about the fix. The only test of
 * "passed" on this page: a passed run whose record cannot be read is not. */
function provesFix(run: VerificationRun | undefined): boolean {
  return run?.status === 'PASSED' && !run.recordUnreadable;
}

/** A prepared fix whose check results are missing or cannot be read. The API
 * and the worker both refuse to publish one. */
function lostCheckResults(attempt: PatchAttempt | undefined): boolean {
  return attempt?.status === 'GENERATED' && !attempt.postconditionResult?.length;
}

function verificationStatusStyle(run: VerificationRun): { dot: string; text: string } {
  return VERIFICATION_STATUS_STYLE[run.recordUnreadable ? 'INFRA_ERROR' : run.status];
}

function needsAnotherRun(run: VerificationRun): boolean {
  return run.recordUnreadable || RETRYABLE_VERIFICATION_STATUSES.has(run.status);
}

function verificationStatusLabel(run: VerificationRun): string {
  if (run.recordUnreadable) return 'Verification record cannot be read';
  switch (run.status) {
    case 'PENDING':
      return 'Queued for runtime verification';
    case 'RUNNING':
      return 'Verification running';
    case 'PASSED':
      return 'Runtime verification passed';
    case 'FAILED':
      return run.failureCategory === 'PATCH_FAILURE'
        ? 'Candidate patch could not be applied'
        : 'Runtime verification failed';
    case 'REFUSED':
      return 'Runtime verification not supported for this repository';
    case 'TIMED_OUT':
      return 'Verification exceeded the allowed time';
    case 'INFRA_ERROR':
      return 'Sandbox verification could not run';
  }
}

const PULL_REQUEST_STATUS_STYLE: Record<PullRequestAttemptStatus, { dot: string; text: string }> = {
  PENDING: { dot: 'bg-mark-neutral', text: 'text-fg-tertiary' },
  RUNNING: { dot: 'animate-pulse bg-mark-indeterminate', text: 'text-indeterminate' },
  OPENED: { dot: 'bg-mark-success', text: 'text-success' },
  REFUSED: { dot: 'bg-mark-neutral', text: 'text-fg-tertiary' },
  FAILED: { dot: 'bg-mark-failure', text: 'text-failure' },
};

const ACTIVE_PULL_REQUEST_STATUSES = new Set<PullRequestAttemptStatus>(['PENDING', 'RUNNING']);

function pullRequestStatusLabel(attempt: PullRequestAttempt): string {
  switch (attempt.status) {
    case 'PENDING':
      return 'Queued to publish to GitHub';
    case 'RUNNING':
      return 'Publishing to GitHub';
    case 'OPENED':
      return `Pull request #${attempt.githubPrNumber} opened`;
    case 'REFUSED':
      switch (attempt.failureCategory) {
        case 'STALE_BASE':
          return 'Repository has changed since this fix was verified';
        case 'REQUESTER_NOT_PERMITTED':
          return 'The person who asked does not have write access';
        default:
          return 'Publishing not supported for this patch attempt';
      }
    case 'FAILED':
      switch (attempt.failureCategory) {
        case 'GITHUB_PERMISSION_FAILURE':
          return 'Patchwork lacks permission to publish to this repository';
        case 'GITHUB_RULESET_FAILURE':
          return 'Blocked by a GitHub branch protection rule';
        case 'BRANCH_COLLISION':
          return 'A branch with this name already exists';
        case 'PATCH_APPLICATION_FAILURE':
          return 'The candidate patch could not be applied to the current branch';
        case 'REQUESTER_ACCESS_UNCONFIRMED':
          return 'GitHub could not confirm write access';
        case 'RATE_LIMITED':
          return 'GitHub rate limit reached while publishing';
        default:
          return 'Publishing to GitHub failed';
      }
  }
}

/**
 * What to do about a publish that stopped, shown under its reason. Null when
 * the worker's reason already says it (see reVerifyEligibility in apps/worker).
 */
function publishNextStep(attempt: PullRequestAttempt): string | null {
  if (attempt.status !== 'REFUSED' && attempt.status !== 'FAILED') return null;
  switch (attempt.failureCategory) {
    case 'POLICY_REFUSAL':
    case 'REQUESTER_ACCESS_UNCONFIRMED':
      return null;
    case 'STALE_BASE':
      return 'Open the repository and analyse it again, then prepare a fix from its current code.';
    case 'REQUESTER_NOT_PERMITTED':
      return 'Someone with write access to the repository on GitHub can create the pull request.';
    case 'GITHUB_PERMISSION_FAILURE':
      return 'Check that the Patchwork GitHub App can still access this repository in your GitHub settings, then create the pull request again.';
    case 'GITHUB_RULESET_FAILURE':
      return 'Ask a repository admin to change the rules so Patchwork can create patchwork/ branches and pull requests, then create the pull request again.';
    case 'BRANCH_COLLISION':
      return 'Prepare the fix again to get a new branch name, then verify it.';
    case 'PATCH_APPLICATION_FAILURE':
      return 'Prepare the fix again, then verify it.';
    case 'RATE_LIMITED':
      return 'Wait a few minutes, then create the pull request again.';
    default:
      return 'Create the pull request again. If it keeps failing, make the change by hand using the diff in the candidate patch.';
  }
}

/**
 * Whether the last publish of this fix stopped and still stands in the way.
 * Verifying it again clears that, except when the repository has moved on:
 * the fix is then out of date however often it is verified.
 */
function publishStopped(attempt: PatchAttempt): boolean {
  const publish = attempt.pullRequestAttempts[0];
  if (publish?.status !== 'REFUSED' && publish?.status !== 'FAILED') return false;
  const verification = attempt.verificationRuns[0];
  return (
    publish.failureCategory === 'STALE_BASE' ||
    !verification ||
    new Date(publish.createdAt) >= new Date(verification.createdAt)
  );
}

/** What to do about a verified fix that publishing would refuse as it is. */
function blockedPublish(
  code: string,
  viewerCanWrite: boolean,
): { text: string; stage: string; link: string } {
  switch (code) {
    case 'fix_changed_since_verified':
      return {
        text: viewerCanWrite
          ? 'This fix is not the one that was verified. Verify it again before publishing.'
          : 'This fix is not the one that was verified. Someone with write access can verify it again.',
        stage: '06',
        link: viewerCanWrite ? 'Go to verification' : 'See verification',
      };
    case 'forbidden_file':
      return {
        text: 'This fix changes a package or workflow file, which Patchwork never publishes automatically. Make the change by hand, using the diff.',
        stage: '05',
        link: 'See the diff',
      };
    default:
      return {
        text: viewerCanWrite
          ? 'Patchwork cannot publish this fix as it is. Prepare it again.'
          : 'Patchwork cannot publish this fix as it is. Someone with write access can prepare it again.',
        stage: '05',
        link: viewerCanWrite ? 'Go to the fix' : 'See the fix',
      };
  }
}

/** The page reads the code of the refusal from the URL and shows it on top. */
const REFUSED_JUST_NOW =
  'The last attempt to publish this fix did not go through. The reason is at the top of this report.';

type StageTone = 'neutral' | 'pending' | 'success' | 'failure';

const STAGE_DOT_COLOR: Record<StageTone, string> = {
  neutral: 'bg-mark-neutral',
  pending: 'animate-pulse bg-mark-indeterminate',
  success: 'bg-mark-success',
  failure: 'bg-mark-failure',
};

/**
 * One numbered link in an assessment's evidence chain: External change ->
 * Applicability -> Code impact -> Migration -> Candidate patch ->
 * Verification -> Pull request. Replaces the earlier `Pipeline`/`Stage`
 * pair, which expressed only the last three of those seven as a connected
 * rail; the chain is the same idea widened to the whole proof, so the
 * reader can follow "upstream change -> why it applies -> where -> what to
 * do -> what we proved" as one sequence instead of an evidence blob
 * followed by a separate remediation rail.
 *
 * The number is a fixed identity per stage, never a position counter: a
 * stage that cannot exist for this assessment is omitted, so the sequence
 * truncates (01-04 for a change with no supported fix) but never
 * renumbers, and "05" always means Candidate patch on every assessment.
 * `tone` is only passed where a real backend status exists -- an omitted
 * tone renders no dot at all rather than a neutral one, so a dot is never
 * decoration standing in for evidence Patchwork does not have.
 */
function ChainSection({
  number,
  label,
  tone,
  muted,
  children,
}: {
  number: string;
  label: string;
  tone?: StageTone;
  muted?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      id={`stage-${number}`}
      aria-label={label}
      className="scroll-mt-20 border-t border-rule px-5 py-6 sm:px-6"
    >
      {/* An eyebrow, deliberately not a heading: the assessment's provider-change
          title in the opening is the article's only `h2`, so promoting these
          labels to `h3` would put an `h3` before it in document order.
          `aria-label` on the section above already gives the region its name. */}
      <p className="flex items-center gap-2">
        <span aria-hidden="true" className="w-6 font-mono text-2xs text-fg-tertiary tabular-nums">
          {number}
        </span>
        {tone && (
          <span
            className={`size-1.5 shrink-0 rounded-full ${muted ? 'bg-mark-neutral' : STAGE_DOT_COLOR[tone]}`}
            aria-hidden="true"
          />
        )}
        <span className={`text-heading font-semibold ${muted ? 'text-fg-tertiary' : 'text-fg'}`}>
          {label}
        </span>
      </p>
      <div className="mt-3 min-w-0 sm:pl-8">{children}</div>
    </section>
  );
}

function Blocked({ reason }: { reason: string }) {
  return <span className="text-xs text-fg-tertiary">{reason}</span>;
}

/** Shown to a read-only viewer where a writer gets a button, so the control's
 * absence is explained rather than silent. */
function NeedsWriteAccess({ action }: { action: string }) {
  return (
    <span className="text-xs leading-5 text-fg-tertiary">
      {action} needs write access to this repository on GitHub. You have read access.
    </span>
  );
}

/** Each stage's dot tone mirrors that stage's own real status -- the same
 * emerald/rose/slate/zinc roles already used everywhere else (Section 11),
 * just surfaced one level higher so the whole pipeline's health reads at a
 * glance without opening any of it. REFUSED is `neutral`, not `failure` --
 * it's a policy decision, not a broken attempt (Section 25). */
function fixStageTone(attempt: PatchAttempt | undefined): StageTone {
  if (!attempt) return 'neutral';
  if (lostCheckResults(attempt)) return 'failure';
  if (attempt.status === 'GENERATED') return 'success';
  if (attempt.status === 'FAILED') return 'failure';
  return 'neutral';
}

function verificationStageTone(run: VerificationRun | undefined): StageTone {
  if (!run) return 'neutral';
  if (ACTIVE_VERIFICATION_STATUSES.has(run.status)) return 'pending';
  if (provesFix(run)) return 'success';
  if (needsAnotherRun(run)) return 'failure';
  return 'neutral';
}

/**
 * The current attempt's own outcome always wins: a FAILED publish on this
 * attempt is this stage's state even though the assessment has an older
 * OPENED pull request. The assessment-level publication only sets the tone
 * when the current attempt has no publish outcome of its own -- otherwise a
 * concluded stage would render as if nothing had happened.
 */
function pullRequestStageTone(
  attempt: PullRequestAttempt | undefined,
  publishedForAssessment?: PullRequestAttempt | undefined,
): StageTone {
  if (!attempt) return publishedForAssessment ? 'success' : 'neutral';
  if (ACTIVE_PULL_REQUEST_STATUSES.has(attempt.status)) return 'pending';
  if (attempt.status === 'OPENED') return 'success';
  if (attempt.status === 'FAILED') return 'failure';
  return 'neutral';
}

/**
 * The one cross-attempt fact Stage 07 surfaces: Patchwork has already opened a
 * pull request for this assessment, from a patch attempt other than the one
 * this report shows as current.
 *
 * Deliberately narrow. Only the publication itself crosses the attempt
 * boundary -- never the older attempt's diff, verification result or patch
 * status, all of which belong to a different lineage and would be false if
 * attached to the attempt stages 05 and 06 describe. This block therefore
 * carries no verification claim of its own, and the caller states plainly that
 * the current attempt is not the published one, so it can never read as "the
 * patch above shipped".
 */
function ExistingAssessmentPullRequest({ attempt }: { attempt: PullRequestAttempt }) {
  const openedAt = attempt.completedAt ?? attempt.createdAt;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <span className="inline-flex min-w-0 items-center gap-2">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${PULL_REQUEST_STATUS_STYLE.OPENED.dot}`}
          aria-hidden="true"
        />
        <span className={`text-sm font-semibold ${PULL_REQUEST_STATUS_STYLE.OPENED.text}`}>
          {attempt.githubPrNumber === null
            ? 'Pull request already created'
            : `Pull request #${attempt.githubPrNumber} already created`}
        </span>
      </span>

      <p className="min-w-0 text-xs leading-5 text-fg-secondary">
        Patchwork previously opened a pull request for this assessment from an earlier patch
        attempt.
      </p>

      {(attempt.branchName || attempt.commitSha) && (
        <dl className="grid min-w-0 gap-x-6 gap-y-2 sm:grid-cols-[minmax(0,7rem)_minmax(0,1fr)]">
          {attempt.branchName && (
            <>
              <dt className="text-xs text-fg-tertiary">Branch</dt>
              <dd className="min-w-0 font-mono text-xs break-all text-fg">{attempt.branchName}</dd>
            </>
          )}
          {attempt.commitSha && (
            <>
              <dt className="text-xs text-fg-tertiary">Commit</dt>
              <dd className="min-w-0 font-mono text-xs break-all text-fg">
                {attempt.commitSha.slice(0, 7)}
              </dd>
            </>
          )}
          <dt className="text-xs text-fg-tertiary">Opened</dt>
          <dd className="min-w-0 text-xs text-fg">{new Date(openedAt).toLocaleString()}</dd>
        </dl>
      )}

      {attempt.githubPrUrl && (
        <a
          href={attempt.githubPrUrl}
          target="_blank"
          rel="noreferrer"
          className={`${buttonVariantClassName.secondary} inline-flex w-fit items-center gap-1.5`}
        >
          View pull request
          <ExternalLinkIcon />
        </a>
      )}

      <span className="text-xs text-fg-tertiary">
        Patchwork opened this pull request for review. It does not merge or deploy.
      </span>
    </div>
  );
}

function PullRequestSection({
  assessmentId,
  analysisRunId,
  viewerCanWrite,
  latestVerificationRun,
  fixChecksLost,
  pullRequestAttempts,
  publishedForAssessment,
  openRepositoryLink,
}: {
  assessmentId: string;
  analysisRunId: string;
  viewerCanWrite: boolean;
  latestVerificationRun: VerificationRun | undefined;
  /** See lostCheckResults: no verification can make this fix publishable. */
  fixChecksLost: boolean;
  pullRequestAttempts: PullRequestAttempt[];
  /**
   * An OPENED pull request belonging to a different patch attempt of the same
   * assessment. Its presence removes the create action: the API refuses a
   * second publication for an assessment that already has one, so offering the
   * button would promise an action the server would reject.
   */
  publishedForAssessment: PullRequestAttempt | undefined;
  /** Where the repository can be analysed again. */
  openRepositoryLink: React.ReactNode;
}) {
  const passedVerificationRunId =
    !fixChecksLost && latestVerificationRun && provesFix(latestVerificationRun)
      ? latestVerificationRun.id
      : null;
  const [latest, ...earlier] = pullRequestAttempts;

  // A workflow prerequisite, not an error: publishing is gated on a passed
  // runtime verification, so this states the dependency plainly rather than
  // presenting the absence as a failure. Skipped when a pull request already
  // exists for the assessment -- an unmet prerequisite for an action that is
  // no longer on offer is noise, and the block below is the real answer.
  if (!latest && !passedVerificationRunId && !publishedForAssessment) {
    return (
      <Blocked
        reason={
          fixChecksLost
            ? 'Requires a fix with readable check results before publishing.'
            : 'Requires a passed runtime verification before publishing.'
        }
      />
    );
  }

  const isActive = latest !== undefined && ACTIVE_PULL_REQUEST_STATUSES.has(latest.status);
  const canCreate =
    publishedForAssessment === undefined &&
    passedVerificationRunId !== null &&
    (!latest || (!isActive && latest.status !== 'OPENED'));
  const isOpened = latest?.status === 'OPENED';
  // None once the change is published: the pull request above is the answer.
  const nextStep = latest && !publishedForAssessment ? publishNextStep(latest) : null;
  const buttonVariant = !latest ? 'primary' : latest.status === 'REFUSED' ? 'quiet' : 'primary';

  return (
    <div className="flex flex-col gap-2">
      {publishedForAssessment && <ExistingAssessmentPullRequest attempt={publishedForAssessment} />}

      {!latest ? (
        publishedForAssessment ? (
          // The current attempt's own state, stated separately from the
          // publication above so the two are never conflated: this attempt has
          // no pull request of its own, and none will be offered.
          <span className="border-t border-rule pt-3 text-xs leading-5 text-fg-tertiary">
            The current patch attempt has not been published. Patchwork does not open a second pull
            request for a change it has already published.
          </span>
        ) : (
          <div className="flex items-center gap-2">
            <span className="text-xs text-fg-tertiary">Not yet published</span>
            {passedVerificationRunId && !viewerCanWrite && (
              <NeedsWriteAccess action="Creating a pull request" />
            )}
            {passedVerificationRunId && viewerCanWrite && (
              <form
                action={createPullRequest.bind(
                  null,
                  passedVerificationRunId,
                  analysisRunId,
                  assessmentId,
                )}
              >
                <FormSubmitButton
                  label="Create pull request"
                  pendingLabel="Publishing…"
                  variant={buttonVariant}
                />
              </form>
            )}
          </div>
        )
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <span className="inline-flex min-w-0 items-center gap-2">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${PULL_REQUEST_STATUS_STYLE[latest.status].dot}`}
                aria-hidden="true"
              />
              <span
                className={`${isOpened ? 'text-sm font-semibold' : 'text-xs font-medium'} ${PULL_REQUEST_STATUS_STYLE[latest.status].text}`}
              >
                {pullRequestStatusLabel(latest)}
              </span>
            </span>
            {canCreate && !viewerCanWrite && <NeedsWriteAccess action="Creating a pull request" />}
            {canCreate && passedVerificationRunId && viewerCanWrite && (
              <form
                action={createPullRequest.bind(
                  null,
                  passedVerificationRunId,
                  analysisRunId,
                  assessmentId,
                )}
              >
                <FormSubmitButton
                  label="Create pull request"
                  pendingLabel="Publishing…"
                  variant={buttonVariant}
                />
              </form>
            )}
          </div>

          {/* A refusal is a policy decision Patchwork made on purpose; a failure
              is GitHub or the network not cooperating. The labels already differ
              per category -- these keep the *kind* of outcome explicit so a
              refusal never reads as a broken integration. */}
          {latest.status === 'REFUSED' && (
            <span className="text-xs text-fg-tertiary">
              Patchwork declined to publish. This is a safety decision, not a failed request.
            </span>
          )}
          {latest.status === 'FAILED' && (
            <span className="text-xs text-fg-tertiary">
              Publishing was attempted and did not complete.
            </span>
          )}

          {latest.failureReason && (
            <p className="min-w-0 border-l-2 border-rule-strong pl-3 text-xs leading-5 break-words text-fg-secondary">
              {latest.failureReason}
            </p>
          )}
          {nextStep && <p className="text-xs leading-5 text-fg">{nextStep}</p>}
          {nextStep && latest.failureCategory === 'STALE_BASE' && openRepositoryLink}

          {isOpened && (
            <div className="flex min-w-0 flex-col gap-3">
              {(latest.branchName || latest.commitSha) && (
                <dl className="grid min-w-0 gap-x-6 gap-y-2 sm:grid-cols-[minmax(0,7rem)_minmax(0,1fr)]">
                  {latest.branchName && (
                    <>
                      <dt className="text-xs text-fg-tertiary">Branch</dt>
                      <dd className="min-w-0 font-mono text-xs break-all text-fg">
                        {latest.branchName}
                      </dd>
                    </>
                  )}
                  {latest.commitSha && (
                    <>
                      <dt className="text-xs text-fg-tertiary">Commit</dt>
                      <dd className="min-w-0 font-mono text-xs break-all text-fg">
                        {latest.commitSha.slice(0, 7)}
                      </dd>
                    </>
                  )}
                </dl>
              )}

              {latest.githubPrUrl && (
                <a
                  href={latest.githubPrUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={`${buttonVariantClassName.secondary} inline-flex w-fit items-center gap-1.5`}
                >
                  View pull request
                  <ExternalLinkIcon />
                </a>
              )}

              {/* Patchwork's authority stops at opening the PR -- it never
                  merges or deploys (CLAUDE.md's PR scope). Saying so here stops
                  an opened PR reading as "shipped". */}
              <span className="text-xs text-fg-tertiary">
                Patchwork opened this pull request for review. It does not merge or deploy.
              </span>
            </div>
          )}
        </>
      )}

      {earlier.length > 0 && (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-fg-tertiary hover:text-fg-secondary">
            <ChevronIcon />
            {earlier.length} earlier attempt{earlier.length === 1 ? '' : 's'}
          </summary>
          <div className="mt-2 flex flex-col gap-1.5 border-l border-rule pl-3">
            {earlier.map((attempt) => (
              <div key={attempt.id} className="flex items-center gap-2 text-xs">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${PULL_REQUEST_STATUS_STYLE[attempt.status].dot}`}
                  aria-hidden="true"
                />
                <span className={PULL_REQUEST_STATUS_STYLE[attempt.status].text}>
                  {pullRequestStatusLabel(attempt)}
                </span>
                <span className="text-fg-tertiary">
                  {new Date(attempt.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function StepOutputBlock({ label, text }: { label: string; text: string | null }) {
  if (!text) return null;
  return (
    <div className="flex flex-col gap-0.5">
      <span className="font-medium text-fg-tertiary">{label}</span>
      <pre className="overflow-x-auto rounded-chip bg-chrome px-2 py-1.5 font-mono text-2xs leading-relaxed text-fg-tertiary shadow-hairline">
        {text}
      </pre>
    </div>
  );
}

/**
 * Four visually distinct step outcomes, never three. `Not run` (a canonical
 * step Patchwork synthesizes because the real manifest never contained it)
 * takes the indeterminate role -- the same calibrated-uncertainty tone the
 * applicability ledger uses -- so it can never be mistaken for `Passed`,
 * and is also kept separate from a real `Skipped` step the run genuinely
 * recorded. Colour is always paired with the status word.
 */
function stepOutcome(step: VerificationStep): {
  glyph: string;
  label: string;
  className: string;
} {
  if (step.notRun) return { glyph: '–', label: 'Not run', className: 'text-indeterminate' };
  if (step.status === 'SKIPPED')
    return { glyph: '–', label: 'Skipped', className: 'text-fg-tertiary' };
  if (step.status === 'PASSED') return { glyph: '✓', label: 'Passed', className: 'text-success' };
  if (step.status === 'TIMED_OUT')
    return { glyph: '✗', label: 'Timed out', className: 'text-failure' };
  return { glyph: '✗', label: 'Failed', className: 'text-failure' };
}

function VerificationStepRow({ step }: { step: VerificationStep }) {
  const outcome = stepOutcome(step);
  const hasOutput = step.status !== 'SKIPPED' && (step.stdoutExcerpt || step.stderrExcerpt);

  return (
    <div className="flex min-w-0 flex-col gap-1 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className={`w-3 shrink-0 font-mono ${outcome.className}`} aria-hidden="true">
          {outcome.glyph}
        </span>
        <span
          className={`min-w-0 flex-1 ${step.notRun ? 'text-fg-tertiary' : 'text-fg-secondary'}`}
        >
          {stepLabel(step)}
        </span>
        <span className={`shrink-0 font-medium ${outcome.className}`}>{outcome.label}</span>
        {step.durationMs != null && (
          <span className="shrink-0 font-mono text-2xs text-fg-tertiary">
            {formatDuration(step.durationMs)}
          </span>
        )}
        {step.exitCode != null && step.exitCode !== 0 && (
          <span className="shrink-0 font-mono text-2xs text-fg-tertiary">exit {step.exitCode}</span>
        )}
      </div>

      {/* The command that actually ran -- the most direct answer to "what did
          this step do". Synthesized `Not run` steps carry no command, so
          nothing is shown for them rather than an invented one. */}
      {step.command && (
        <span className="ml-6 min-w-0 font-mono text-2xs break-all text-fg-tertiary">
          {step.command}
        </span>
      )}

      {hasOutput && (
        <details className="group ml-6">
          <summary className="cursor-pointer list-none text-2xs text-fg-tertiary hover:text-fg">
            View output
          </summary>
          <div className="mt-1.5 flex flex-col gap-2">
            {step.truncated && (
              <span className="text-2xs text-fg-tertiary">Output truncated by Patchwork.</span>
            )}
            <StepOutputBlock label="stdout" text={step.stdoutExcerpt} />
            <StepOutputBlock label="stderr" text={step.stderrExcerpt} />
          </div>
        </details>
      )}
    </div>
  );
}

function EnvironmentDetail({ run, commitSha }: { run: VerificationRun; commitSha: string }) {
  if (!run.sandboxProvider) return null;

  const nodeSourceLabel =
    run.nodeVersionSource === 'patchwork_default'
      ? 'Patchwork default, no repository version declared'
      : run.nodeVersionSource === 'repository'
        ? 'declared by repository'
        : null;

  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-fg-tertiary hover:text-fg-secondary">
        <ChevronIcon />
        Environment
      </summary>
      <div className="mt-2 flex flex-col gap-0.5 border-l border-rule pl-3 text-xs text-fg-tertiary">
        <span className="font-mono">{commitSha.slice(0, 7)}</span>
        <span>
          {run.sandboxProvider}
          {run.sandboxRuntime && ` · ${run.sandboxRuntime}`}
        </span>
        {run.nodeVersion && (
          <span>
            Node {run.nodeVersion}
            {nodeSourceLabel && ` (${nodeSourceLabel})`}
          </span>
        )}
        {run.packageManager && <span>{run.packageManager}</span>}
        {run.manifestVersion && <span>manifest v{run.manifestVersion}</span>}
      </div>
    </details>
  );
}

function VerificationSection({
  patchAttemptId,
  analysisRunId,
  viewerCanWrite,
  commitSha,
  verificationRuns,
}: {
  patchAttemptId: string;
  analysisRunId: string;
  viewerCanWrite: boolean;
  commitSha: string;
  verificationRuns: VerificationRun[];
}) {
  const [latest, ...earlier] = verificationRuns;
  const isActive = latest !== undefined && ACTIVE_VERIFICATION_STATUSES.has(latest.status);
  // Without a readable record there is nothing to tie these steps to this fix.
  const displaySteps =
    latest && latest.steps.length > 0 && !latest.recordUnreadable
      ? withNotRunSteps(latest.steps)
      : [];
  const buttonVariant = !latest || needsAnotherRun(latest) ? 'primary' : 'quiet';

  return (
    <div className="flex flex-col gap-2">
      {!latest ? (
        <div className="flex items-center gap-2">
          <span className="text-xs text-fg-tertiary">Not yet verified</span>
          {viewerCanWrite ? (
            <form action={verifyInSandbox.bind(null, patchAttemptId, analysisRunId)}>
              <FormSubmitButton
                label="Verify in sandbox"
                pendingLabel="Starting verification…"
                variant={buttonVariant}
              />
            </form>
          ) : (
            <NeedsWriteAccess action="Verifying a fix" />
          )}
        </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
              <span className="inline-flex min-w-0 items-center gap-2">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${verificationStatusStyle(latest).dot}`}
                  aria-hidden="true"
                />
                <span className={`text-sm font-semibold ${verificationStatusStyle(latest).text}`}>
                  {verificationStatusLabel(latest)}
                </span>
              </span>
              {!isActive && !viewerCanWrite && <NeedsWriteAccess action="Verifying a fix" />}
              {!isActive && viewerCanWrite && (
                <form action={verifyInSandbox.bind(null, patchAttemptId, analysisRunId)}>
                  <FormSubmitButton
                    label="Verify again"
                    pendingLabel="Starting verification…"
                    variant={buttonVariant}
                  />
                </form>
              )}
            </div>
            {/* The complementary half of Stage 05's static/runtime boundary,
                stated once and briefly: this stage is the one that actually
                executed the repository, and only claims a sandbox when the run
                really recorded one. */}
            {latest.sandboxProvider && (
              <span className="text-xs text-fg-tertiary">
                Ran the repository in an isolated sandbox.
              </span>
            )}
            {latest.recordUnreadable && (
              <span className="text-xs text-fg-tertiary">
                Patchwork cannot confirm what this run checked, so it does not count. Verify the fix
                again before publishing.
              </span>
            )}
            {/* INFRA_ERROR is a Patchwork-side failure, not a verdict about the
                repository's code -- collapsing it into a generic red "failed"
                would tell the reader something untrue about their code. */}
            {latest.status === 'INFRA_ERROR' && (
              <span className="text-xs text-fg-tertiary">
                Patchwork&rsquo;s sandbox could not run. This is not a result about your code.
              </span>
            )}
            {latest.status === 'TIMED_OUT' && (
              <span className="text-xs text-fg-tertiary">
                Execution exceeded the time allowed for a verification run.
              </span>
            )}
          </div>

          {latest.failureReason && (
            <p className="min-w-0 border-l-2 border-rule-strong pl-3 text-xs leading-5 break-words text-fg-secondary">
              {latest.failureReason}
            </p>
          )}

          {displaySteps.length > 0 && (
            <div className="flex flex-col divide-y divide-rule">
              {displaySteps.map((step) => (
                <VerificationStepRow key={step.sequence} step={step} />
              ))}
            </div>
          )}

          <EnvironmentDetail run={latest} commitSha={commitSha} />
        </>
      )}

      {earlier.length > 0 && (
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-fg-tertiary hover:text-fg-secondary">
            <ChevronIcon />
            {earlier.length} earlier run{earlier.length === 1 ? '' : 's'}
          </summary>
          <div className="mt-2 flex flex-col gap-1.5 border-l border-rule pl-3">
            {earlier.map((run) => (
              <div key={run.id} className="flex items-center gap-2 text-xs">
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${verificationStatusStyle(run).dot}`}
                  aria-hidden="true"
                />
                <span className={verificationStatusStyle(run).text}>
                  {verificationStatusLabel(run)}
                </span>
                <span className="text-fg-tertiary">{new Date(run.createdAt).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function FixStageContent({
  assessment,
  analysisRunId,
  viewerCanWrite,
  latestAttempt,
  actionInOpening,
}: {
  assessment: AssessmentDetail;
  analysisRunId: string;
  viewerCanWrite: boolean;
  latestAttempt: PatchAttempt | undefined;
  /** True when the opening already renders the prepare-fix control, so this
   * stage shows only patch state/evidence. Prevents the same primary action
   * appearing twice for one assessment. */
  actionInOpening: boolean;
}) {
  const buttonVariant =
    !latestAttempt || latestAttempt.status !== 'GENERATED' || lostCheckResults(latestAttempt)
      ? 'primary'
      : 'quiet';

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {!actionInOpening && (
        <PrepareFixForm
          assessmentId={assessment.id}
          analysisRunId={analysisRunId}
          viewerCanWrite={viewerCanWrite}
          label={latestAttempt ? 'Prepare fix again' : 'Prepare fix'}
          variant={buttonVariant}
        />
      )}

      {/* With the control moved into the opening this stage would otherwise be
          empty, which would read as missing rather than as "nothing generated
          yet" -- the same absence-must-not-read-as-silence rule the blocked
          stages follow. */}
      {!latestAttempt && (
        <span className="text-xs text-fg-tertiary">No candidate fix prepared yet.</span>
      )}

      {/* A refusal is a safety decision, not a breakage: Patchwork could not
          prove this specific usage shape rewrites safely, so it declined to
          rewrite it. Kept in the neutral role, visually distinct from FAILED
          below, and never softened into a generic "could not complete". */}
      {latestAttempt?.status === 'REFUSED' && (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-sm font-semibold text-fg-secondary">
            Patchwork declined to rewrite this usage
          </span>
          <span className="text-xs text-fg-tertiary">
            A safe transformation could not be proven for this code shape, so no patch was produced.
          </span>
          {latestAttempt.refusalReason && (
            <p className="mt-1 border-l-2 border-rule-strong pl-3 text-xs leading-5 break-words text-fg-secondary">
              {latestAttempt.refusalReason}
            </p>
          )}
        </div>
      )}

      {/* Distinct from a refusal: generation itself broke. Carries the
          attention role because, unlike a refusal, it is not an expected
          outcome of the safety policy. */}
      {latestAttempt?.status === 'FAILED' && (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-sm font-semibold text-attention">Patch generation failed</span>
          <span className="text-xs text-fg-tertiary">
            This is a generation error, not a safety refusal.
          </span>
          {latestAttempt.failureReason && (
            <p className="mt-1 border-l-2 border-rule-strong pl-3 text-xs leading-5 break-words text-fg-secondary">
              {latestAttempt.failureReason}
            </p>
          )}
        </div>
      )}

      {latestAttempt?.status === 'GENERATED' && <PatchAttemptArtifact attempt={latestAttempt} />}
    </div>
  );
}

/** `detail` is always either a bare file path (the "source parses" check)
 * or `"<file path>: <specific finding>"` -- split it into the two so
 * checks can be grouped by file, matching the diff's and findings' own
 * file-first grouping (Section 20/21), instead of repeating the same
 * three check names once per changed file with no visual grouping, and
 * discarding real per-check evidence (`detail`) that was already there. */
function splitCheckDetail(detail: string): { file: string; note: string | null } {
  const separatorIndex = detail.indexOf(': ');
  if (separatorIndex === -1) return { file: detail, note: null };
  return { file: detail.slice(0, separatorIndex), note: detail.slice(separatorIndex + 2) };
}

/** Static validation and runtime verification are both evidence for "why
 * trust this patch" and share this same label/dot/summary shape (Section
 * 32) -- but static validation never runs code (Patchwork's own
 * deterministic checks against the transformation) while Verification
 * (below) is real sandboxed execution. Keeping the distinct label and
 * keeping this nested inside `05 Candidate patch` rather than giving it
 * its own ChainSection is what keeps that difference visible. */
function StaticValidation({ checks }: { checks: PostconditionCheck[] }) {
  const passed = checks.every((check) => check.passed);
  const passedCount = checks.filter((check) => check.passed).length;
  const byFile = new Map<string, PostconditionCheck[]>();
  for (const check of checks) {
    const { file } = splitCheckDetail(check.detail);
    const list = byFile.get(file) ?? [];
    list.push(check);
    byFile.set(file, list);
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center gap-1.5">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${passed ? 'bg-mark-success' : 'bg-mark-attention'}`}
          aria-hidden="true"
        />
        <span className="text-xs font-medium text-fg-tertiary">Static validation</span>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className={`text-sm font-semibold ${passed ? 'text-success' : 'text-attention'}`}>
          {passed ? 'Static validation passed' : 'Static validation failed'}
          <span className="ml-2 font-mono text-2xs font-normal text-fg-tertiary">
            {passedCount}/{checks.length} checks
          </span>
        </span>
        {/* Keeps the static/runtime boundary explicit at the point a reader
            is deciding how much the result proves. Truthful: postcondition
            checks re-analyse the rewritten source with the same semantic
            engine impact analysis uses -- they never execute the repository. */}
        <span className="text-xs text-fg-tertiary">
          Checks on the rewritten source. No repository code was executed here; that is runtime
          verification below.
        </span>
      </div>

      <div className="flex min-w-0 flex-col gap-3">
        {[...byFile.entries()].map(([file, fileChecks]) => (
          <div key={file} className="flex min-w-0 flex-col gap-1">
            <span className="font-mono text-2xs break-all text-fg-tertiary">{file}</span>
            <ul className="flex min-w-0 flex-col gap-1">
              {fileChecks.map((check, index) => {
                const { note } = splitCheckDetail(check.detail);
                return (
                  <li key={index} className="flex min-w-0 items-baseline gap-2">
                    <span
                      aria-hidden="true"
                      className={`w-3 shrink-0 font-mono text-xs ${
                        check.passed ? 'text-success' : 'text-attention'
                      }`}
                    >
                      {check.passed ? '✓' : '✗'}
                    </span>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span
                        className={`text-xs ${check.passed ? 'text-fg-secondary' : 'text-attention'}`}
                      >
                        {check.name}
                        <span className="sr-only">{check.passed ? ' passed' : ' failed'}</span>
                      </span>
                      {note && (
                        <span className="font-mono text-2xs break-all text-fg-tertiary">
                          {note}
                        </span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Splits provider-authored migration prose into sentences so it renders as
 * separate paragraphs instead of one dense block.
 *
 * Purely presentational and text-preserving: the split points are
 * sentence-ending periods already followed by whitespace and a capital
 * letter, so re-joining the parts with a single space reproduces the input
 * exactly. It never rewrites, reorders, summarizes or re-punctuates the
 * provider's wording -- the semantics of a migration requirement are the
 * provider's to state, not Patchwork's to paraphrase.
 *
 * Deliberately conservative: it will under-split (leaving a longer
 * paragraph) rather than risk splitting inside a version like `v18.0.0`, a
 * path like `subscription_details.items`, or an abbreviation.
 */
function splitMigrationSentences(text: string): string[] {
  const parts = text
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z])/)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [text.trim()];
}

/**
 * The provider's own statement of what must change, quoted rather than
 * produced by Patchwork -- hence the left-rule treatment (DESIGN.md Section
 * 12: a quotation gets a left border only, never the full bordered box an
 * artifact Patchwork computed would get).
 *
 * Rendered in the prose face, not mono: an earlier revision set this in
 * `font-mono text-xs`, which both read as machine output it is not and
 * clipped at narrow widths, because long identifiers inside the prose
 * (`subscription_proration_date`) cannot break in a monospace measure.
 * Prose type plus `break-words` fixes both.
 */
function MigrationRequirement({ text }: { text: string }) {
  const sentences = splitMigrationSentences(text);
  return (
    <div className="flex min-w-0 flex-col gap-2 border-l-2 border-rule-strong pl-4">
      {sentences.map((sentence, index) => (
        <p key={index} className="max-w-[70ch] text-sm leading-6 break-words text-fg-secondary">
          <TechText text={sentence} />
        </p>
      ))}
    </div>
  );
}

/**
 * A GENERATED patch attempt, read top-down as its own small lifecycle:
 * what was produced -> what it changes -> what was proved about it.
 *
 * Each part is rendered only from real persisted data, and an absent part
 * says so rather than rendering nothing: silence there would read as
 * "nothing to see" instead of "not recorded".
 */
function PatchAttemptArtifact({ attempt }: { attempt: PatchAttempt }) {
  const fileCount = attempt.changedFiles.length;
  const checks = attempt.postconditionResult ?? [];

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-semibold text-success">
          Deterministic transformation generated
        </span>
        {fileCount > 0 && (
          <span className="font-mono text-2xs text-fg-tertiary">
            {fileCount} file{fileCount === 1 ? '' : 's'} changed
          </span>
        )}
      </div>

      {attempt.diff ? (
        <DiffView diff={attempt.diff} />
      ) : (
        <span className="text-xs text-fg-tertiary">No diff recorded for this patch attempt.</span>
      )}

      {checks.length > 0 ? (
        <StaticValidation checks={checks} />
      ) : (
        <span className="text-xs text-fg-tertiary">
          The saved check results for this fix are missing or cannot be read, so it cannot be
          published.
        </span>
      )}
    </div>
  );
}

/** Findings grouped by source file -- file identity is the primary key
 * (matching the diff's own per-file grouping), with each matched location
 * rendered as a small two-line evidence unit: the exact location, then the
 * matched code fragment beneath it, mono throughout. */
/**
 * One row per confirmed usage, not one row per file. Grouping by file
 * merged several distinct locations into a single visual block, which read
 * as one piece of evidence; a flat list makes "2 confirmed usages" legible
 * as two separate proofs at a glance. Each row states its address
 * (`file:line`) quietly and the matched expression at full strength --
 * the expression is the evidence, the location is where to find it.
 *
 * Deliberately no hover or pointer affordance: these are static facts, and
 * nothing here navigates anywhere.
 */
function FindingsEvidence({ findings }: { findings: Finding[] }) {
  if (findings.length === 0) return null;

  return (
    <ol className="min-w-0 divide-y divide-rule overflow-hidden rounded-control bg-raised shadow-hairline">
      {findings.map((finding) => (
        <li
          key={`${finding.workspacePath}:${finding.sourceFile}:${finding.line}:${finding.matchedSymbol}`}
          className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-6 gap-y-0.5 px-3 py-2 font-mono text-xs"
        >
          <span className="min-w-0 break-all text-fg-secondary">
            {finding.sourceFile}
            <span className="text-fg-tertiary">:{finding.line}</span>
          </span>
          <code className="min-w-0 break-all text-fg">{finding.matchedSymbol}</code>
        </li>
      ))}
    </ol>
  );
}

interface AssessmentSummary {
  countLabel: string | null;
  reason: string;
}

/**
 * The backend's `reason` string is real, correct evidence, but its prose
 * is analyzer output, not product copy: it always starts with an internal
 * `[workspace] STATUS: ` disambiguation prefix, and for AFFECTED it
 * restates the provider-change title (already the heading right above)
 * before the actual reason clause. Reconstructs the same underlying facts
 * -- a real usage count from `findings`, the real per-workspace
 * `applicabilityReason` already used by CoverageDetail -- into product
 * copy, changing presentation only. Falls back to the raw reason (prefix
 * stripped) whenever the structured data doesn't confidently match, so
 * this can never show something false, only occasionally less polished.
 */
function summarizeAssessment(assessment: AssessmentDetail): AssessmentSummary {
  const strippedReason = assessment.reason.replace(
    /^\[.*?\]\s*(AFFECTED|UNCERTAIN|NOT_AFFECTED):\s*/,
    '',
  );
  const workspaces = assessment.coverage?.workspaces ?? [];

  if (assessment.status === 'AFFECTED') {
    const applicable = workspaces.find((w) => w.applicability === 'APPLICABLE');
    const count = assessment.findings.length;
    const countLabel = count > 0 ? `${count} confirmed usage${count === 1 ? '' : 's'}` : null;
    return { countLabel, reason: applicable ? applicable.applicabilityReason : strippedReason };
  }
  if (assessment.status === 'UNCERTAIN') {
    const unknown = workspaces.find((w) => w.applicability === 'UNKNOWN');
    return { countLabel: null, reason: unknown ? unknown.applicabilityReason : strippedReason };
  }
  const notApplicable = workspaces.find((w) => w.applicability === 'NOT_APPLICABLE');
  return {
    countLabel: null,
    reason: notApplicable ? notApplicable.applicabilityReason : strippedReason,
  };
}

interface RepositoryProof {
  usageLabel: string;
  /** The single matched symbol, when every finding matched the same one --
   * null when findings matched several distinct symbols, so the sentence
   * never names one symbol while counting usages of others. */
  symbol: string | null;
  fileLabel: string;
}

/**
 * The repository-specific half of "why this repository is affected",
 * derived only from the real `findings` array: how many confirmed usages,
 * of which symbol, in how many files. No rule-identity lookup table and no
 * prose parsing -- every value here is a count or a verbatim
 * `matchedSymbol` the analyzer already recorded, so this can never drift
 * out of step with a rule's real meaning the way hardcoded per-predicate
 * copy would. Null for anything but a confirmed AFFECTED verdict with real
 * findings, so it can never imply evidence that does not exist.
 */
function repositoryProof(assessment: AssessmentDetail): RepositoryProof | null {
  if (assessment.status !== 'AFFECTED') return null;
  const { findings } = assessment;
  if (findings.length === 0) return null;

  const symbols = new Set(findings.map((finding) => finding.matchedSymbol));
  const files = new Set(findings.map((finding) => finding.sourceFile));

  return {
    usageLabel: `${findings.length} confirmed usage${findings.length === 1 ? '' : 's'}`,
    symbol: symbols.size === 1 ? [...symbols][0] : null,
    fileLabel: `${files.size} file${files.size === 1 ? '' : 's'}`,
  };
}

/**
 * Whether the prepare-fix action belongs in the assessment opening rather
 * than in Stage 05. True only for the clean frontier: an AFFECTED change
 * with a registered deterministic recipe and no attempt yet.
 *
 * Everything else deliberately keeps the action down in Stage 05 next to
 * the context that explains it -- a REFUSED or FAILED attempt's reason sits
 * there, and a top-level "Prepare fix again" divorced from why the last one
 * refused would read as a fresh offer rather than a retry. A GENERATED
 * attempt has already moved the frontier downstream to verification, where
 * Stage 05 keeps only its quiet re-run.
 *
 * This is a placement decision, not a second interpretation of remediation
 * state: exactly one prepare-fix control renders per assessment either way,
 * so the opening and Stage 05 cannot contradict each other.
 */
function showPrepareFixInOpening(
  assessment: AssessmentDetail,
  latestAttempt: PatchAttempt | undefined,
): boolean {
  return (
    assessment.status === 'AFFECTED' &&
    assessment.remediationSupported &&
    latestAttempt === undefined
  );
}

/** The one prepare-fix control, rendered either in the opening or in Stage
 * 05 -- never both. Extracted so both call sites bind the identical server
 * action against the same stable assessment id. */
function PrepareFixForm({
  assessmentId,
  analysisRunId,
  viewerCanWrite,
  label,
  variant,
}: {
  assessmentId: string;
  analysisRunId: string;
  viewerCanWrite: boolean;
  label: string;
  variant: 'primary' | 'secondary' | 'quiet';
}) {
  if (!viewerCanWrite) return <NeedsWriteAccess action="Preparing a fix" />;
  return (
    <form action={prepareFix.bind(null, assessmentId, analysisRunId)}>
      <FormSubmitButton label={label} pendingLabel="Preparing…" variant={variant} />
    </form>
  );
}

/**
 * The orientation layer above the numbered evidence chain: verdict, what
 * changed, why it lands on this repository, how much confirmed impact
 * exists, and the safe next action where one is genuinely available. It
 * summarizes evidence the chain then shows in full -- it never introduces
 * a claim the chain cannot substantiate.
 */
/**
 * The deterministic facts shown as chips beside a generated explanation.
 *
 * Every one is read from state Patchwork already proved and already renders
 * elsewhere on this page -- the resolved SDK version from run evidence, the
 * confirmed finding count, whether a registered remediation recipe exists,
 * the current attempt's verification status, and whether a pull request is
 * open for this assessment. Nothing is derived from the model's prose, and no
 * field was added to the API to populate this: if a fact is not already here,
 * it does not get a chip.
 *
 * Absence is stated rather than omitted where the absence is the point:
 * "Verification not run" and "No automatic fix" are real, load-bearing facts
 * about an assessment, and leaving them out would let the prose imply
 * otherwise unchallenged.
 */
function supportingFacts(
  assessment: AssessmentDetail,
  latestAttempt: PatchAttempt | undefined,
  publishedPullRequest: PullRequestAttempt | undefined,
  evidence: AnalysisRunEvidence | null,
): SupportingFact[] {
  const facts: SupportingFact[] = [];

  const stripe = evidence?.installedSdks.find((sdk) => sdk.packageName === 'stripe');
  if (stripe?.resolvedVersion) {
    facts.push({ label: `Stripe ${stripe.resolvedVersion}`, mono: true });
  }

  const count = assessment.findings.length;
  facts.push({
    label: count === 0 ? 'No confirmed usage' : `${count} confirmed usage${count === 1 ? '' : 's'}`,
  });

  if (assessment.status === 'AFFECTED') {
    facts.push({
      label: assessment.remediationSupported ? 'Deterministic fix available' : 'No automatic fix',
    });
  }

  const verification = latestAttempt?.verificationRuns[0];
  if (latestAttempt?.status === 'GENERATED') {
    facts.push({
      label:
        verification === undefined
          ? 'Verification not run'
          : verification.recordUnreadable
            ? 'Verification cannot be read'
            : verification.status === 'PASSED'
              ? 'Verification passed'
              : `Verification ${verification.status.toLowerCase().replace(/_/g, ' ')}`,
    });
  }

  const openedPullRequest =
    publishedPullRequest ??
    latestAttempt?.pullRequestAttempts.find((attempt) => attempt.status === 'OPENED');
  if (openedPullRequest) {
    facts.push({
      label:
        openedPullRequest.githubPrNumber === null
          ? 'Pull request opened'
          : `Pull request #${openedPullRequest.githubPrNumber} opened`,
    });
  }

  return facts;
}

function AssessmentOpening({
  assessment,
  analysisRunId,
  viewerCanWrite,
  latestAttempt,
  publishedPullRequest,
  evidence,
  evidenceUnreadable,
  publishError,
  summary,
}: {
  assessment: AssessmentDetail;
  analysisRunId: string;
  viewerCanWrite: boolean;
  latestAttempt: PatchAttempt | undefined;
  publishedPullRequest: PullRequestAttempt | undefined;
  /** Run-level SDK evidence: the resolved Stripe version in the header's
   * relevance line, and a supporting fact beside the AI explanation. */
  evidence: AnalysisRunEvidence | null;
  evidenceUnreadable: boolean;
  publishError: string | undefined;
  summary: AssessmentSummary;
}) {
  const style = STATUS_STYLE[assessment.status];
  const proof = repositoryProof(assessment);
  const stripe = evidence?.installedSdks.length === 1 ? evidence.installedSdks[0] : null;

  const whyHeading =
    assessment.status === 'AFFECTED'
      ? 'Why this repository is affected'
      : assessment.status === 'UNCERTAIN'
        ? 'Why this is uncertain'
        : 'Why this repository is not affected';

  return (
    <div className="flex min-w-0 flex-col gap-8">
      {/* The header separates what changed (the provider's own title) and why
          it lands here (the relevance line: the SDK
          this repository resolves, and how many confirmed usages in how many
          files). Every value is persisted evidence; nothing is rewritten. */}
      <header className="min-w-0">
        <span className={`inline-flex items-center gap-1.5 text-xs font-medium ${style.text}`}>
          <span className={`size-1.5 shrink-0 rounded-full ${style.dot}`} aria-hidden="true" />
          {STATUS_LABEL[assessment.status]}
        </span>
        <h2
          className={`mt-2 min-w-0 font-semibold [overflow-wrap:anywhere] text-fg ${
            assessment.status === 'NOT_AFFECTED'
              ? 'text-title'
              : 'text-title sm:text-display sm:tracking-[-0.015em]'
          }`}
        >
          {/* Prose face even for the API names it contains: at display size,
              mono names outweigh the words around them and stretch a phone
              title to five lines. The relevance line below names the matched
              symbol in mono. */}
          <Breakable text={assessment.providerChangeTitle} />
        </h2>
        <p className="mt-3 flex min-w-0 flex-col gap-1 text-ui text-fg-secondary sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-2">
          {stripe && (
            <>
              <span>
                {stripe.packageName === 'stripe' ? 'Stripe' : stripe.packageName} SDK{' '}
                <code className="font-mono text-xs text-fg">
                  {stripe.resolvedVersion ?? stripe.declaredRange}
                </code>
                {stripe.resolvedVersion === null && ' declared'}
              </span>
              <span aria-hidden="true" className="hidden text-fg-tertiary sm:inline">
                ·
              </span>
            </>
          )}
          {proof && (
            <>
              <span>
                {proof.usageLabel}
                {proof.symbol && (
                  <>
                    {' of '}
                    <code className="font-mono text-xs text-fg">{proof.symbol}</code>
                  </>
                )}{' '}
                in {proof.fileLabel}
              </span>
              <span aria-hidden="true" className="hidden text-fg-tertiary sm:inline">
                ·
              </span>
            </>
          )}
          {/* The upstream provenance for the title above, rendered exactly once. */}
          <a
            href={assessment.providerChangeSourceUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex w-fit items-center gap-1 rounded-chip text-fg-secondary underline decoration-rule-strong underline-offset-4 transition-colors duration-100 hover:text-fg hover:decoration-fg-tertiary focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none"
          >
            Provider changelog
            <ExternalLinkIcon />
          </a>
        </p>
      </header>

      <section aria-label={whyHeading} className="min-w-0">
        <p className="text-xs font-medium text-fg-tertiary">{whyHeading}</p>
        {/* `summary.reason` is the existing safe reconstruction of the
            per-workspace applicability evidence -- never the raw analyzer
            `reason` string. */}
        <p className="mt-1.5 max-w-[70ch] text-body text-fg">
          <TechText text={summary.reason} />
        </p>
        {assessment.status === 'UNCERTAIN' && (
          <p className="mt-3 max-w-[70ch] text-sm leading-6 text-fg-secondary">
            Patchwork could not determine whether this change applies, so it is not asserting impact
            either way.
          </p>
        )}
      </section>

      <NextAction
        assessment={assessment}
        analysisRunId={analysisRunId}
        viewerCanWrite={viewerCanWrite}
        latestAttempt={latestAttempt}
        publishedPullRequest={publishedPullRequest}
        publishError={publishError}
      />

      {/* The AI action sits under the deterministic next action and before
          the evidence chain -- close enough to be obviously about this
          verdict, subordinate enough that the proof and the action are read
          first. Offered only for the two verdicts where the copy earns its
          cost: a proven NOT_AFFECTED is already fully explained above, and
          the API refuses to generate one regardless. Nor offered when the
          evidence it would explain cannot be read. */}
      {!evidenceUnreadable && assessment.status !== 'NOT_AFFECTED' && (
        <ExplainAssessment
          action={explainAssessment.bind(null, assessment.id)}
          ask={askFollowUp.bind(null, assessment.id)}
          suggestions={FOLLOW_UP_SUGGESTIONS[assessment.status]}
          label={assessment.status === 'AFFECTED' ? 'Explain impact' : 'Explain uncertainty'}
          supportingFacts={supportingFacts(
            assessment,
            latestAttempt,
            publishedPullRequest,
            evidence,
          )}
        />
      )}
    </div>
  );
}

/** A link to a numbered stage of the chain below, styled as a control. */
function StageLink({
  stage,
  children,
  variant = 'secondary',
}: {
  stage: string;
  children: React.ReactNode;
  variant?: 'primary' | 'secondary';
}) {
  return (
    <a href={`#stage-${stage}`} className={buttonVariantClassName[variant]}>
      {children}
    </a>
  );
}

/**
 * The one thing to do next, decided from deterministic state alone -- the
 * verdict, whether a registered recipe exists, the current patch attempt,
 * its verification and its pull request. Never from the AI explanation:
 * the model proposes nothing here (CLAUDE.md, "The LLM proposes. Patchwork
 * decides").
 *
 * Each state's action is either the existing prepare-fix control (rendered
 * here only when `showPrepareFixInOpening`, so it still appears exactly
 * once) or a link down to the stage that owns the action. No form is
 * duplicated: Verify and Create pull request stay in stages 06 and 07, next
 * to the evidence that justifies them.
 */
function NextAction({
  assessment,
  analysisRunId,
  viewerCanWrite,
  latestAttempt,
  publishedPullRequest,
  publishError,
}: {
  assessment: AssessmentDetail;
  analysisRunId: string;
  viewerCanWrite: boolean;
  latestAttempt: PatchAttempt | undefined;
  publishedPullRequest: PullRequestAttempt | undefined;
  /** Set when publishing this change was refused just now. */
  publishError: string | undefined;
}) {
  if (assessment.status === 'NOT_AFFECTED') return null;

  const openedPullRequest =
    latestAttempt?.pullRequestAttempts.find((attempt) => attempt.status === 'OPENED') ??
    publishedPullRequest;
  const verification = latestAttempt?.verificationRuns[0];
  let text: string;
  let actions: React.ReactNode;

  if (assessment.status === 'UNCERTAIN') {
    text =
      'Patchwork cannot decide this change from the evidence it has. Check the unresolved evidence by hand.';
    actions = <StageLink stage="02">Review the evidence</StageLink>;
  } else if (openedPullRequest) {
    // Refused because of this pull request, it may be closed, merged or out of
    // reach. An earlier fix's one is still the thing to review.
    text =
      publishError && publishError !== 'already_published'
        ? REFUSED_JUST_NOW
        : openedPullRequest.githubPrNumber === null
          ? 'A pull request with the fix is open for review. Patchwork does not merge it.'
          : `Pull request #${openedPullRequest.githubPrNumber} with the fix is open for review. Patchwork does not merge it.`;
    actions = (
      <>
        {openedPullRequest.githubPrUrl && (
          <a
            href={openedPullRequest.githubPrUrl}
            target="_blank"
            rel="noreferrer"
            className={buttonVariantClassName.primary}
          >
            View pull request
            <ExternalLinkIcon />
          </a>
        )}
        <StageLink stage="05">Review patch</StageLink>
      </>
    );
  } else if (latestAttempt?.status === 'GENERATED') {
    if (lostCheckResults(latestAttempt)) {
      text = viewerCanWrite
        ? 'The saved check results for this fix cannot be read. Prepare the fix again before publishing.'
        : 'The saved check results for this fix cannot be read. Someone with write access can prepare it again.';
      actions = (
        <StageLink stage="05" variant="primary">
          {viewerCanWrite ? 'Go to the fix' : 'See the fix'}
        </StageLink>
      );
    } else if (verification?.recordUnreadable) {
      text = viewerCanWrite
        ? 'The saved verification record cannot be read. Verify the fix again before publishing.'
        : 'The saved verification record cannot be read. Someone with write access can verify the fix again.';
      actions = (
        <StageLink stage="06" variant="primary">
          {viewerCanWrite ? 'Go to verification' : 'See verification'}
        </StageLink>
      );
    } else if (provesFix(verification) && verification?.publishRefusal) {
      const blocked = blockedPublish(verification.publishRefusal, viewerCanWrite);
      text = blocked.text;
      actions = (
        <StageLink stage={blocked.stage} variant="primary">
          {blocked.link}
        </StageLink>
      );
    } else if (provesFix(verification) && publishError) {
      text = REFUSED_JUST_NOW;
      actions = <StageLink stage="07">Go to pull request</StageLink>;
    } else if (provesFix(verification) && publishStopped(latestAttempt)) {
      text = 'The last attempt to publish this fix did not go through.';
      actions = (
        <StageLink stage="07" variant="primary">
          See why
        </StageLink>
      );
    } else if (provesFix(verification)) {
      text = viewerCanWrite
        ? 'The fix passed runtime verification and is ready to publish as a pull request.'
        : 'The fix passed runtime verification. Someone with write access can publish it as a pull request.';
      actions = (
        <StageLink stage={viewerCanWrite ? '07' : '05'} variant="primary">
          {viewerCanWrite ? 'Review and publish' : 'Review patch'}
        </StageLink>
      );
    } else if (verification && ACTIVE_VERIFICATION_STATUSES.has(verification.status)) {
      text = 'A fix is prepared and its verification is running.';
      actions = <StageLink stage="06">Follow verification</StageLink>;
    } else {
      text = viewerCanWrite
        ? 'A fix is prepared. Review it, then verify it in a sandbox before publishing.'
        : 'A fix is prepared. You can review it. Someone with write access can verify and publish it.';
      actions = (
        <StageLink stage="05" variant="primary">
          Review patch
        </StageLink>
      );
    }
  } else if (showPrepareFixInOpening(assessment, latestAttempt)) {
    // Truthful because `remediationSupported` means the backend found a
    // registered deterministic remediation recipe for this predicate kind --
    // not an LLM, and not a guess.
    text = 'Patchwork can rewrite these usages with a deterministic transformation.';
    actions = (
      <PrepareFixForm
        assessmentId={assessment.id}
        analysisRunId={analysisRunId}
        viewerCanWrite={viewerCanWrite}
        label="Prepare fix"
        variant="primary"
      />
    );
  } else if (latestAttempt?.status === 'REFUSED' || latestAttempt?.status === 'FAILED') {
    text =
      latestAttempt.status === 'REFUSED'
        ? 'Patchwork could not prove a safe rewrite for this code, so it made none. Migrate these usages by hand.'
        : 'Generating the fix failed. Try again from the candidate patch, or migrate by hand.';
    actions = (
      <>
        <StageLink stage="04" variant="primary">
          See the migration
        </StageLink>
        <StageLink stage="05">See why</StageLink>
      </>
    );
  } else {
    text = 'There is no automatic fix for this change. Migrate these usages by hand.';
    actions = (
      <StageLink stage="04" variant="primary">
        See the migration
      </StageLink>
    );
  }

  return (
    <section
      aria-label="What to do next"
      className="flex min-w-0 flex-col gap-4 rounded-card bg-raised px-4 py-4 shadow-btn sm:flex-row sm:items-center sm:justify-between sm:gap-6"
    >
      <div className="min-w-0">
        <p className="text-xs font-medium text-fg-tertiary">What to do next</p>
        <p className="mt-1.5 max-w-[60ch] text-body text-fg">{text}</p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
    </section>
  );
}

/**
 * The patch attempt that represents this assessment's current state.
 *
 * `PatchAttempt` is an audit log: re-running "Prepare fix" appends a new row
 * rather than replacing the old one, so an assessment can hold several
 * attempts, and older ones legitimately keep their own verification runs and
 * pull-request attempts (including an OPENED PR) as history.
 *
 * The current attempt is the most recently created one. The API already
 * guarantees that order -- `getPatchAttemptsForAssessments` sorts
 * `desc(createdAt)` and the route projects that ordering through untouched --
 * so index 0 is the newest attempt, not an arbitrary insertion order. This
 * reads it through a named helper rather than inline indexing so the
 * dependency on that ordering is explicit at the point of use; the contract is
 * pinned by a regression test in `patch-attempts.integration.test.ts`.
 *
 * Deliberately NOT "the attempt that has the most interesting downstream
 * state": selecting an older attempt because it owns an OPENED PR would show a
 * superseded diff as current and pair a newer patch with an older attempt's
 * PASSED verification, which is exactly the lineage crossing the workflow must
 * never imply.
 */
function selectCurrentPatchAttempt(assessment: AssessmentDetail): PatchAttempt | undefined {
  return assessment.patchAttempts[0];
}

/**
 * A pull request Patchwork has already opened for this assessment from a patch
 * attempt other than the current one.
 *
 * Publication is a fact about the assessment, not about one patch attempt:
 * re-running "Prepare fix" appends a new PatchAttempt for the same change, so
 * reading only the current attempt's own pull-request attempts would show
 * "Not yet published" for a change Patchwork has in fact already published,
 * and would offer a create action the API now refuses (see
 * apps/api/src/routes/pull-request-attempts.ts).
 *
 * Both levels arrive newest-first from the API, so the first OPENED row found
 * is the most recent one. The current attempt is skipped because its own pull
 * requests are its own state, already rendered as such.
 */
function selectAssessmentPublishedPullRequest(
  assessment: AssessmentDetail,
  currentAttempt: PatchAttempt | undefined,
): PullRequestAttempt | undefined {
  for (const attempt of assessment.patchAttempts) {
    if (attempt.id === currentAttempt?.id) continue;
    const opened = attempt.pullRequestAttempts.find((pr) => pr.status === 'OPENED');
    if (opened) return opened;
  }
  return undefined;
}

/**
 * One provider change rendered as its own evidence chain. The seven stages
 * are a property of a single assessment, not of the analysis run: a run
 * holds N assessments (one per registered rule), and each carries its own
 * upstream change, applicability verdict, findings, migration text, patch
 * attempt, verification and PR. Stages truncate honestly rather than
 * rendering placeholders -- 04-07 only exist once a change is AFFECTED,
 * and 06/07 only once remediation is actually supported for it, matching
 * the pre-existing conditions exactly.
 */
function AssessmentReport({
  assessment,
  analysisRunId,
  viewerCanWrite,
  commitSha,
  evidence,
  evidenceUnreadable,
  openRepositoryLink,
  publishError,
}: {
  assessment: AssessmentDetail;
  analysisRunId: string;
  viewerCanWrite: boolean;
  commitSha: string;
  openRepositoryLink: React.ReactNode;
  /** Run-level applicability evidence (installed SDKs, account API version).
   * Applicability is decided from run-level facts plus this assessment's own
   * coverage, so Stage 02 needs both. */
  evidence: AnalysisRunEvidence | null;
  evidenceUnreadable: boolean;
  publishError: string | undefined;
}) {
  const latestAttempt = selectCurrentPatchAttempt(assessment);
  const publishedForAssessment = selectAssessmentPublishedPullRequest(assessment, latestAttempt);
  const isAffected = assessment.status === 'AFFECTED';
  const isGenerated = latestAttempt?.status === 'GENERATED';
  const summary = summarizeAssessment(assessment);

  return (
    // One panel per report, whatever the verdict (DESIGN.md Amendment B8):
    // the opening, then the numbered chain as ruled sections inside it.
    <article className="min-w-0 overflow-hidden rounded-window bg-panel shadow-card">
      <div className="px-5 py-7 sm:px-6">
        <AssessmentOpening
          assessment={assessment}
          analysisRunId={analysisRunId}
          viewerCanWrite={viewerCanWrite}
          latestAttempt={latestAttempt}
          publishedPullRequest={publishedForAssessment}
          evidence={evidence}
          evidenceUnreadable={evidenceUnreadable}
          publishError={publishError}
          summary={summary}
        />
      </div>

      {/* Stage 01 is not rendered as its own block: the opening above already
          carries every part of it -- the change's verdict, headline and source
          provenance -- so a standalone section here held nothing the reader had
          not just read. The chain therefore begins at 02, which keeps its fixed
          identity (Section 32: a stage number names a stage, it is not a
          position counter, so omitting one never renumbers the rest). */}
      <ChainSection number="02" label="Applicability">
        {/* No applicability sentence here: the opening's "Why this repository is
            affected" already states it from the same `summary.reason`. This
            stage is the evidence behind that sentence -- the ledger by
            default, the per-workspace narrative still one disclosure away. */}
        <div className="flex min-w-0 flex-col gap-4">
          <ApplicabilityLedger
            evidence={evidence}
            workspaces={assessment.coverage?.workspaces ?? []}
          />
          {assessment.coverage ? (
            <CoverageDetail workspaces={assessment.coverage.workspaces} />
          ) : (
            <span className="text-xs text-fg-tertiary">
              Coverage detail unavailable for this assessment.
            </span>
          )}
        </div>
      </ChainSection>

      <ChainSection number="03" label="Code impact">
        {/* The count is not repeated here -- the opening already states it for
            every AFFECTED assessment, and the rows below are self-counting. */}
        <div className="flex min-w-0 flex-col gap-3">
          {assessment.findings.length > 0 ? (
            <FindingsEvidence findings={assessment.findings} />
          ) : (
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-xs text-fg-tertiary">No confirmed usages were recorded.</span>
              {assessment.status === 'UNCERTAIN' && (
                <span className="text-xs text-fg-tertiary">
                  Applicability could not be determined, so the absence of a match is not evidence
                  that this change does not apply.
                </span>
              )}
            </div>
          )}
        </div>
      </ChainSection>

      {isAffected && (
        <ChainSection number="04" label="Migration">
          <MigrationRequirement text={assessment.migrationRequirement} />
        </ChainSection>
      )}

      {isAffected &&
        (!assessment.remediationSupported ? (
          <ChainSection number="05" label="Candidate patch" tone="neutral">
            <span className="text-xs text-fg-tertiary">
              Automatic fix not available for this change.
            </span>
          </ChainSection>
        ) : (
          <>
            <ChainSection number="05" label="Candidate patch" tone={fixStageTone(latestAttempt)}>
              <FixStageContent
                assessment={assessment}
                analysisRunId={analysisRunId}
                viewerCanWrite={viewerCanWrite}
                latestAttempt={latestAttempt}
                actionInOpening={showPrepareFixInOpening(assessment, latestAttempt)}
              />
            </ChainSection>

            <ChainSection
              number="06"
              label="Verification"
              tone={verificationStageTone(latestAttempt?.verificationRuns[0])}
              muted={!isGenerated}
            >
              {isGenerated && latestAttempt ? (
                <VerificationSection
                  patchAttemptId={latestAttempt.id}
                  analysisRunId={analysisRunId}
                  viewerCanWrite={viewerCanWrite}
                  commitSha={commitSha}
                  verificationRuns={latestAttempt.verificationRuns}
                />
              ) : (
                <Blocked reason="Requires a candidate fix" />
              )}
            </ChainSection>

            <ChainSection
              number="07"
              label="Pull request"
              tone={pullRequestStageTone(
                latestAttempt?.pullRequestAttempts[0],
                publishedForAssessment,
              )}
              muted={!isGenerated}
            >
              {isGenerated && latestAttempt ? (
                <PullRequestSection
                  assessmentId={assessment.id}
                  analysisRunId={analysisRunId}
                  viewerCanWrite={viewerCanWrite}
                  latestVerificationRun={latestAttempt.verificationRuns[0]}
                  fixChecksLost={lostCheckResults(latestAttempt)}
                  pullRequestAttempts={latestAttempt.pullRequestAttempts}
                  publishedForAssessment={publishedForAssessment}
                  openRepositoryLink={openRepositoryLink}
                />
              ) : (
                <Blocked reason="Requires a candidate fix" />
              )}
            </ChainSection>
          </>
        ))}
    </article>
  );
}

function countByStatus(
  assessments: AssessmentDetail[],
): Record<AssessmentDetail['status'], number> {
  const counts: Record<AssessmentDetail['status'], number> = {
    AFFECTED: 0,
    UNCERTAIN: 0,
    NOT_AFFECTED: 0,
  };
  for (const assessment of assessments) counts[assessment.status] += 1;
  return counts;
}

/** The run's verdicts at a glance, above the change list: the counts
 * behind each status, never a sentence that ranks them. */
function ChangeListHeading({ assessments }: { assessments: AssessmentDetail[] }) {
  const counts = countByStatus(assessments);
  return (
    <div>
      <h2 className="flex items-center gap-2 text-ui font-medium text-fg">
        Changes
        <span className="text-fg-tertiary tabular-nums">{assessments.length}</span>
      </h2>
      <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-tertiary tabular-nums">
        {(['AFFECTED', 'UNCERTAIN', 'NOT_AFFECTED'] as const)
          .filter((status) => counts[status] > 0)
          .map((status) => (
            <span key={status} className="inline-flex items-center gap-1.5">
              <span
                className={`size-1.5 rounded-full ${STATUS_STYLE[status].dot}`}
                aria-hidden="true"
              />
              {counts[status]} {STATUS_LABEL[status].toLowerCase()}
            </span>
          ))}
      </p>
    </div>
  );
}

/** The snapshot every verdict on this page is true about. Secondary to the
 * change list above it, so it is one compact line -- commit, SDK, when --
 * with the full list one disclosure away (DESIGN.md Amendment B10). Every
 * value is real; entries with no backing data are omitted rather than
 * rendered empty. */
function RunSnapshot({
  analysisRun,
  installedSdks,
}: {
  analysisRun: AnalysisRunDetail;
  installedSdks: InstalledSdk[];
}) {
  const singleSdk = installedSdks.length === 1 ? installedSdks[0] : null;
  const sdkVersion = singleSdk ? (singleSdk.resolvedVersion ?? singleSdk.declaredRange) : null;
  const sdkName = singleSdk?.packageName === 'stripe' ? 'Stripe' : singleSdk?.packageName;
  const when = new Date(analysisRun.completedAt ?? analysisRun.startedAt);
  const relative = formatRelativeTime(when);
  const facts: { label: string; value: React.ReactNode; mono?: boolean }[] = [
    ...(singleSdk
      ? [
          {
            label: `${sdkName} SDK`,
            value: (
              <>
                {sdkVersion}
                {singleSdk.resolvedVersion === null && (
                  <span className="font-sans text-fg-tertiary"> declared</span>
                )}
              </>
            ),
            mono: true,
          },
        ]
      : []),
    {
      label: 'Commit',
      value: <span title={analysisRun.commitSha}>{analysisRun.commitSha.slice(0, 7)}</span>,
      mono: true,
    },
    {
      label: 'Analysis',
      value: analysisRun.status.charAt(0).toUpperCase() + analysisRun.status.slice(1),
    },
    {
      label: 'Analysed',
      value: (
        <time dateTime={when.toISOString()} title={formatAbsoluteTime(when)}>
          {relative}
        </time>
      ),
    },
  ];

  return (
    <details className="group min-w-0 border-t border-rule pt-4">
      <summary className="flex cursor-pointer list-none items-start justify-between gap-3 rounded-control focus-visible:ring-2 focus-visible:ring-focus focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <span className="min-w-0">
          <span className="block text-ui font-medium text-fg">Analysis details</span>
          <span className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-xs text-fg-secondary">
            <span className="font-mono">{analysisRun.commitSha.slice(0, 7)}</span>
            {sdkVersion && (
              <>
                <span aria-hidden="true" className="text-fg-tertiary">
                  ·
                </span>
                <span>
                  {sdkName} <span className="font-mono">{sdkVersion}</span>
                </span>
              </>
            )}
            <span aria-hidden="true" className="text-fg-tertiary">
              ·
            </span>
            <span>{relative}</span>
          </span>
        </span>
        <span className="mt-0.5 text-fg-tertiary">
          <ChevronIcon />
        </span>
      </summary>

      <dl className="mt-3 divide-y divide-rule border-y border-rule">
        {facts.map((fact) => (
          <div key={fact.label} className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 py-2">
            <dt className="text-ui text-fg-tertiary">{fact.label}</dt>
            <dd
              className={`min-w-0 truncate text-fg ${fact.mono ? 'font-mono text-xs leading-5' : 'text-ui'}`}
            >
              {fact.value}
            </dd>
          </div>
        ))}
      </dl>

      {/* With more than one installed SDK there is no single "the" version,
          so each workspace's evidence is listed in full rather than collapsed
          into one misleading value. */}
      {installedSdks.length > 1 && (
        <ul className="mt-3 flex flex-col gap-1">
          {installedSdks.map((sdk) => (
            <li
              key={`${sdk.workspacePath}:${sdk.packageName}`}
              className="font-mono text-xs break-all text-fg-tertiary"
            >
              {formatSdkEvidence(sdk)}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/**
 * The evidence count shown beside a verdict in the selector. Deliberately
 * null unless the number is both real and unambiguous: only an AFFECTED
 * assessment with confirmed findings gets one. An UNCERTAIN change reads
 * simply "Uncertain" -- printing "0 confirmed usages" there would read as
 * negative evidence Patchwork never concluded, which is exactly the
 * AFFECTED/NOT_AFFECTED confusion the truth model exists to prevent.
 */
function selectorEvidenceLabel(assessment: AssessmentDetail): string | null {
  if (assessment.status !== 'AFFECTED') return null;
  const count = assessment.findings.length;
  if (count === 0) return null;
  return `${count} confirmed usage${count === 1 ? '' : 's'}`;
}

/**
 * The assessment selected when the page first renders, chosen on the
 * server so it is identical on every load and in every client: the first
 * AFFECTED change, else the first UNCERTAIN, else the first NOT_AFFECTED.
 * Computed explicitly rather than leaning on `STATUS_ORDER` having already
 * sorted the list -- the two agree today, but an ordering change should
 * not silently move the default selection.
 */
function defaultSelectedAssessment(assessments: AssessmentDetail[]): AssessmentDetail | undefined {
  const byPriority: AssessmentDetail['status'][] = ['AFFECTED', 'UNCERTAIN', 'NOT_AFFECTED'];
  for (const status of byPriority) {
    const match = assessments.find((assessment) => assessment.status === status);
    if (match) return match;
  }
  return assessments[0];
}

export default async function AnalysisRunPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  /** `change` is the assessment to open on, when an action was about one. */
  searchParams: Promise<{ error?: string; change?: string }>;
}) {
  const { id } = await params;
  const { error, change } = await searchParams;

  const [runResponse, repositoriesResponse] = await Promise.all([
    apiFetch(`/analysis-runs/${id}`),
    apiFetch('/repositories'),
  ]);
  if (runResponse.status === 404) notFound();
  if (runResponse.status === 503) return <AccessUnconfirmed />;
  if (!runResponse.ok) {
    throw new Error(`Failed to load analysis run (${runResponse.status})`);
  }
  const { analysisRun } = (await runResponse.json()) as { analysisRun: AnalysisRunDetail };

  // The repository list is context only, from the same ownership-scoped
  // endpoint the other pages read: the way back to this repository's
  // overview, and the estate-wide change numbers, so `02` here is `02` on
  // the index. If it cannot be read the report still renders in full, with
  // a link to the index and positional numbers.
  const repositories = repositoriesResponse.ok
    ? ((await repositoriesResponse.json()) as { repositories: Repository[] }).repositories
    : [];
  const repository = repositories.find((repo) => repo.fullName === analysisRun.repositoryFullName);
  const changeLabel = new Map(
    buildRepositoryIndex(repositories).changes.map((change) => [change.title, change.label]),
  );
  const labelOrder = (assessment: AssessmentDetail) =>
    changeLabel.get(assessment.providerChangeTitle) ?? '99';

  // The pre-existing product ordering rule, unchanged: AFFECTED first, then
  // UNCERTAIN, then NOT_AFFECTED -- within a status, in the index's change
  // order, the same order the repository overview lists them in.
  const assessments = [...analysisRun.assessments].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || labelOrder(a).localeCompare(labelOrder(b)),
  );
  const shows = (status: AssessmentDetail['status']) =>
    assessments.some((assessment) => assessment.status === status);
  const installedSdks = analysisRun.evidence?.installedSdks ?? [];
  const repositoryHref = repository
    ? `/repositories/${encodeURIComponent(repository.id)}`
    : '/repositories';
  const openRepositoryLink = (
    <Link href={repositoryHref} className={`${buttonVariantClassName.secondary} w-fit`}>
      {repository ? 'Open the repository' : 'Open your repositories'}
    </Link>
  );

  // Each report is rendered here, on the server, and handed to the client
  // selector as an already-built element. Every `'use server'` action inside
  // it is therefore bound server-side against that assessment's own stable
  // id -- selection never rebinds an action, it only swaps which prepared
  // element occupies the panel.
  const assessmentTabs: AssessmentTab[] = assessments.map((assessment) => ({
    id: assessment.id,
    label: changeLabel.get(assessment.providerChangeTitle),
    title: assessment.providerChangeTitle,
    statusLabel: STATUS_LABEL[assessment.status],
    statusDotClassName: STATUS_STYLE[assessment.status].dot,
    statusTextClassName: STATUS_STYLE[assessment.status].text,
    evidenceLabel: selectorEvidenceLabel(assessment),
    report: (
      <AssessmentReport
        assessment={assessment}
        analysisRunId={analysisRun.id}
        viewerCanWrite={analysisRun.viewerCanWrite}
        commitSha={analysisRun.commitSha}
        evidence={analysisRun.evidence}
        evidenceUnreadable={analysisRun.evidenceUnreadable}
        openRepositoryLink={openRepositoryLink}
        publishError={assessment.id === change ? error : undefined}
      />
    ),
  }));
  const defaultSelectedId =
    assessments.find((assessment) => assessment.id === change)?.id ??
    defaultSelectedAssessment(assessments)?.id ??
    '';
  const snapshot = <RunSnapshot analysisRun={analysisRun} installedSdks={installedSdks} />;

  return (
    <main className={PAGE_MAIN}>
      <Link
        href={repositoryHref}
        className={`group max-w-full pl-2.5 ${buttonVariantClassName.primary}`}
      >
        <ArrowLeft
          aria-hidden="true"
          className="size-3.5 shrink-0 transition-[translate] duration-150 ease-out-strong group-hover:-translate-x-0.5 motion-reduce:group-hover:translate-x-0"
        />
        <span className="truncate">{repository ? repository.name : 'Repositories'}</span>
      </Link>

      <header className="mt-6">
        <h1 className="text-title font-semibold tracking-[-0.02em] text-fg">Impact report</h1>
        <p className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-sm text-fg-tertiary">
          <span className="[overflow-wrap:anywhere]">{analysisRun.repositoryFullName}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono text-xs">{analysisRun.commitSha.slice(0, 7)}</span>
        </p>
      </header>

      {error && (
        <div className="mt-6">
          <ErrorBanner code={error} />
        </div>
      )}

      {analysisRun.evidenceUnreadable && (
        <div className="mt-6 flex flex-col items-start gap-3">
          <WarningNotice>
            The saved Stripe details for this analysis cannot be read.
            {shows('UNCERTAIN') && ' “Not affected” results now show as Uncertain.'}
            {shows('AFFECTED') &&
              ' “Affected” results were saved earlier and cannot be rechecked.'}{' '}
            Open the repository to analyse it again.
          </WarningNotice>
          {openRepositoryLink}
        </div>
      )}

      <div className="mt-10">
        {assessments.length === 0 ? (
          <div className="flex min-w-0 flex-col gap-8 lg:grid lg:grid-cols-[minmax(0,1fr)_17rem] lg:items-start lg:gap-x-12 xl:grid-cols-[minmax(0,1fr)_18.5rem]">
            <p className="rounded-window bg-panel px-6 py-10 text-center text-ui text-fg-secondary shadow-card">
              No impact assessments yet for this analysis run.
            </p>
            {snapshot}
          </div>
        ) : (
          <AssessmentSelector
            items={assessmentTabs}
            defaultSelectedId={defaultSelectedId}
            heading={<ChangeListHeading assessments={assessments} />}
            aside={snapshot}
          />
        )}
      </div>
    </main>
  );
}
