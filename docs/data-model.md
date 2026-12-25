# Data Model

## Current (CURRENT)

Schema is defined with Drizzle in `packages/db/src/schema.ts`; see
[ADR-002](adr/0002-drizzle-for-postgres-access.md). All tables below exist
in the database.

- **`app_metadata`** (`id`, `key`, `value`, `created_at`) — the original
  foundation-proving table, not part of the product data model.

- **`users`** — a Patchwork user, identified by their GitHub account.
  `github_user_id` (bigint, **unique**) is the identity anchor — immutable,
  unlike `github_login` (text), which is a cached display value refreshed
  on every login since GitHub logins can be renamed. `avatar_url` nullable.
  `id` is an app-generated UUID.

- **`sessions`** — a browser session. `token_hash` (the SHA-256 hash of the
  random token sent to the browser in an HttpOnly cookie) is the **primary
  key** — no separate surrogate id, since the hash is already the natural
  unique key, and the raw token is never stored. `user_id` references
  `users.id`, **`ON DELETE CASCADE`** (a deleted user's sessions are
  meaningless). `expires_at` is checked at read time; there is no cleanup
  job for expired rows — an accepted, explicitly deferred gap (harmless
  table bloat, not a security issue, since expired sessions are always
  rejected on lookup regardless of whether the row still exists).

- **`github_installations`** — an installation of the Patchwork GitHub App.
  `github_installation_id` (bigint, **unique**) is the identity anchor.
  `account_type` (`'User' | 'Organization'`, validated at the application
  layer with zod rather than a DB enum — keeps migrations low-friction per
  ADR-002) and `account_id`/`account_login` describe the installed-on
  account. `connected_by_user_id` references `users.id`,
  **`ON DELETE RESTRICT`** (a placeholder-safe default — no user-deletion
  flow exists yet, so this just prevents deleting a user who still owns an
  installation rather than encoding a real policy).

  `connected_by_user_id` records _who connected it first_, as history only.
  It grants nothing: access is per person, in `repository_access`.

  **`is_active` was deliberately not implemented**, despite being a
  reasonable-sounding field: nothing in this slice sets or reads it, since
  uninstall/staleness detection (a webhook or a refresh mechanism) doesn't
  exist yet (see github-integration.md's "Webhooks" section). Adding it now
  would have been a dead column.

- **`repositories`** — a repository granted to an installation.
  `github_repository_id` (bigint, **globally unique**, not scoped per
  installation) is the identity anchor — a real GitHub repository is one
  entity regardless of which installation currently has access to it, and
  `owner`/`name`/`full_name` are cached display values (repos can be
  renamed/transferred). `installation_id` references
  `github_installations.id`, **`ON DELETE CASCADE`** (a repository row
  without its installation is meaningless). `is_private` and
  `default_branch` are genuinely used by the `/repositories` UI, not
  speculative.

- **`repository_access`** — "GitHub listed this repository as accessible to
  this user". Primary key `(user_id, repository_id)`; both sides
  **`ON DELETE CASCADE`**. Written only from GitHub's answer for that user's
  own token, and every user-scoped query goes through it. `confirmed_at` is
  when GitHub last confirmed access and backs the 2-minute reuse window; null
  forces a check. `can_write` is whether that answer included write access; it
  decides only what the web app offers. Migration 0009 seeds rows for existing connectors with null.
  See [docs/github-integration.md](github-integration.md).

### Idempotency

Both `github_installations` and `repositories` are upserted via Postgres
unique constraints + Drizzle `.onConflictDoUpdate` (not application-level
check-then-insert) — see `apps/api/src/github/persistence.ts`. A repeated
install callback for the same installation, or a repeated repository sync,
always converges to one row, never a duplicate.

### Relationships

```
users 1--N sessions            (sessions.user_id)
users 1--N github_installations (github_installations.connected_by_user_id,
                                  first connector, history only)
users N--N repositories        (repository_access)
github_installations 1--N repositories (repositories.installation_id)
repositories 1--N repository_snapshots (repository_snapshots.repository_id)
repository_snapshots 1--N analysis_runs (analysis_runs.repository_snapshot_id)
users 1--N analysis_runs        (analysis_runs.triggered_by_user_id)
analysis_runs 1--0..1 analysis_evidence (analysis_evidence.analysis_run_id, unique)
provider_changes 1--N rule_versions (rule_versions.provider_change_id)
analysis_runs 1--0..1 impact_assessments (per rule_version, unique on
                                           (analysis_run_id, rule_version_id))
rule_versions 1--N impact_assessments (impact_assessments.rule_version_id)
impact_assessments 1--N impact_findings (impact_findings.impact_assessment_id)
```

No join table for user↔repository access exists yet — access is entirely
mediated through "which installation did this user connect," and there is
no multi-user-per-installation sharing model in this slice.

- **`repository_snapshots`** — an immutable source identity: one exact
  commit SHA of one repository, never mutated once created. `repository_id`
  references `repositories.id`, **`ON DELETE CASCADE`** (a snapshot without
  its repository is meaningless). `commit_sha` is the exact SHA resolved
  from GitHub — **not** the mutable default-branch pointer. `ref` records
  which branch name it was resolved from (currently always the repository's
  stored default branch). `acquisition_method` is an app-validated string
  (currently only `'github_default_branch'`) describing how the SHA was
  obtained, left as text rather than a DB enum for the same low-friction
  reason as `account_type` above.

  **`(repository_id, commit_sha)` is unique** — see Idempotency below.

- **`analysis_runs`** — one execution attempt of Patchwork's
  snapshot/analysis logic against one `RepositorySnapshot`.
  `repository_snapshot_id` references `repository_snapshots.id`,
  **`ON DELETE RESTRICT`** (a run is a historical execution record; it
  should never silently disappear because its snapshot was deleted — delete
  the run first, matching the fail-closed convention used elsewhere).
  `triggered_by_user_id` references `users.id`, **`ON DELETE RESTRICT`**
  for the same reason. `analyzer_version` is the hardcoded constant from
  `apps/api/src/analysis/version.ts` (currently `'v2'`) — see "Analyzer
  version" below. `status` is app-validated text. `started_at`/`completed_at`
  bound the execution; there is no separate `created_at` on this table
  since `started_at` already serves that purpose.

  **`AnalysisRun` is a separate table from `RepositorySnapshot`, and always
  will be**, even though this slice always creates one of each together:
  the same snapshot can legitimately be re-analyzed later by a different
  analyzer version and produce a different `analysis_runs` row pointing at
  the same, unchanged snapshot.

  **Deliberately deferred fields** (do not exist as columns, because the
  systems they'd describe don't exist yet): `ruleset_version`,
  `provider_catalog_version`, `analysis_configuration`,
  `typescript_version_used`. Adding them now would be fake data — see the
  PROPOSED section below for what they were expected to eventually cover.

  **Status model**: only `'pending' | 'running' | 'completed' | 'failed'`
  exist in the type, matching the general run lifecycle — not a
  Patchwork-wide status enum, and no patch/verification/PR states live
  here. `'failed'` became genuinely reachable in this slice: if resolving
  the commit SHA fails, the request still fails closed with no snapshot and
  no run row (see Idempotency below, unchanged from the prior slice); but
  once the snapshot is recorded, a subsequent archive-acquisition or
  evidence-collection failure produces a real `'failed'` run (no
  `analysis_evidence` row) rather than discarding that a trigger happened.
  `'pending'`/`'running'` remain unreached — the whole operation is
  computed synchronously, then written once with its final status, so no
  interim write ever occurs (see "Analysis-run lifecycle" below).

- **`analysis_evidence`** — deterministic Stripe/TypeScript applicability
  evidence collected for one `AnalysisRun` — never a decision about
  whether any change affects the repository (that's a future
  `ImpactAssessment`'s job). `analysis_run_id` references
  `analysis_runs.id`, **unique**, **`ON DELETE CASCADE`** (evidence without
  its run is meaningless) — at most one row per run. `schema_version`
  (currently `1`) lets the JSON shape evolve without a destructive
  migration; `evidence` is a zod-validated JSON blob (see
  `apps/api/src/analysis/evidence/types.ts`) rather than a normalized
  `Dependency`/`ApiUsage` relational model — deliberately deferred per the
  research correction below as premature schema commitment. A row is only
  ever written together with its run inside the same transaction when
  `status = 'completed'`; a `'failed'` run never has one — no partially
  written state is ever observable.

### Analyzer version

`ANALYZER_VERSION` (`apps/api/src/analysis/version.ts`) is a hardcoded,
manually-bumped string constant — not our own git commit SHA (changes on
every unrelated change, e.g. a docs edit, so doesn't track "did the
analyzer change") and not `package.json`'s version (pinned at `0.0.0`, no
release process bumps it). `v0`: snapshot/run creation only, no repository
content read. `v1`: adds archive acquisition and Stripe/TypeScript
applicability evidence collection — a real behavior change. `v2` (current):
a member matches only on the exact Stripe type a rule names, so code that
already reads the replacement field is no longer affected.

### Analysis-run lifecycle

`POST /repositories/:id/analyses` computes the full outcome synchronously
before writing anything about the run: resolve SHA (fail closed, unchanged
from the prior slice) → upsert snapshot → attempt archive download +
evidence collection → insert exactly one `analysis_runs` row with its
**final** status, plus an `analysis_evidence` row if and only if that
status is `'completed'`, all in one transaction. There is deliberately no
interim `'running'` database write — the "no misleading partial state"
property holds trivially because no partial state is ever written, not
because of extra bookkeeping.

### RepositorySnapshot/AnalysisRun idempotency

- `repository_snapshots` is upserted via the `(repository_id, commit_sha)`
  unique index + Drizzle `.onConflictDoUpdate` — scanning the same
  repository at the same commit SHA any number of times converges to one
  row (`ref`/`acquisition_method` refreshed on conflict). This is a
  **per-repository** unique constraint, not a global unique on `commit_sha`
  alone — two unrelated repositories can coincidentally (or via a fork)
  share a commit SHA.
- `analysis_runs` is **not** deduplicated — every successful trigger
  inserts a new row. It represents one execution/audit event ("I attempted
  to analyze this snapshot"), not an idempotent resource; multiple runs can
  legitimately point at the same snapshot, each with its own
  `analysis_evidence` row.
- **SHA-resolution failures still fail closed**: if resolving the commit
  SHA fails (GitHub API error, repository no longer accessible, malformed
  response), **no snapshot and no run row is written at all** — same
  no-partial-write convention as the install callback (see
  [docs/github-integration.md](github-integration.md)).
- **Archive/evidence-collection failures record a `'failed'` run instead**:
  once the snapshot is valid and recorded, a subsequent failure (archive
  download error, extraction error) no longer discards the fact that a
  trigger happened — it produces a `analysis_runs` row with
  `status = 'failed'` and no `analysis_evidence` row. This is a
  deliberate difference from SHA resolution: the snapshot is real and
  worth keeping regardless of whether evidence collection succeeded.

See `apps/api/src/analysis/persistence.ts` and
`apps/api/src/routes/analyses.ts` (`POST /repositories/:id/analyses`) for
the implementation.

- **`provider_changes`** — a normalized, provider-issued API change: the
  fact of what changed, independent of how Patchwork checks whether it
  applies. `external_id` (**unique**) is a stable slug — currently four
  values, e.g. `basil-2025-03-31-invoice-preview-api-deprecations` and
  `clover-2025-09-30-remove-iterations`, each matching its source
  changelog's own URL segment (see [impact-analysis.md](impact-analysis.md#rules-implemented-current)
  for all four). Not user-authored: populated via an idempotent upsert
  from a hardcoded TypeScript definition, one file per rule under
  `apps/api/src/analysis/impact/rules/`, run lazily before evaluating it
  — no admin rule-authoring UI.

- **`rule_versions`** — one versioned, immutable check of whether/how a
  `ProviderChange` applies (`ApplicabilityConstraint`/`ImpactPredicate`
  bundle — see the `ChangeRule` splitting section below). `provider_
change_id` references `provider_changes.id`, **`ON DELETE RESTRICT`**.
  `(provider_change_id, version)` is **unique** — `version` is a hardcoded,
  manually-bumped string (`'v2'` for the `Invoice.subscription` rule, `'v1'` for the others), same
  convention as `ANALYZER_VERSION`: a future bugfix to a rule's predicate
  bumps that rule's `version` rather than silently rewriting what an
  existing `ImpactAssessment` meant. `predicate_kind` is a code
  discriminator (one per rule, e.g. `'stripe_invoices_retrieve_upcoming'`,
  `'stripe_subscription_schedule_iterations_param'`) identifying which hardcoded
  predicate function to run — not a general rule-authoring DSL.
  `migration_requirement` is Stripe's own verbatim migration text, not
  Patchwork-authored prose.

- **`impact_assessments`** — truth about one `(AnalysisRun, RuleVersion)`
  pair, never about a commit SHA alone (the same snapshot can be
  re-evaluated by a newer `RuleVersion` and legitimately produce a
  different result). `analysis_run_id`/`rule_version_id` both reference
  their tables **`ON DELETE RESTRICT`** (an assessment is a historical
  record that shouldn't silently vanish). `status` is
  `AFFECTED | NOT_AFFECTED | UNCERTAIN`; `reason` is a short human-readable
  summary; `coverage` is small structured JSON (per-workspace
  applicability breakdown, ambiguous references, load failures) — not raw
  source, no natural per-row identity of its own.

  **`(analysis_run_id, rule_version_id)` is unique, upserted** — unlike
  `analysis_runs` (an execution/audit log, deliberately not deduplicated),
  an `ImpactAssessment` is a **pure function** of two already-immutable
  inputs (the run's underlying `RepositorySnapshot`, and a versioned
  `RuleVersion`), so re-evaluating the identical pair converges to one row
  rather than accumulating duplicates. This uniqueness is per-rule, not
  per-run, so an `AnalysisRun` naturally accumulates one `ImpactAssessment`
  row per registered rule without any schema change — validated now that
  four rules actually exercise it (`POST /analysis-runs/:id/impact-
assessments` returns one assessment per rule in a single response).

- **`impact_findings`** — a specific proven location an `AFFECTED`
  assessment points to: `workspace_path`, `source_file`, `line`,
  `matched_symbol`. Real rows (small, bounded — zero to a few per
  assessment), not a JSONB blob, per the `AffectedLocation`/Finding
  candidate table named below. `impact_assessment_id` references
  `impact_assessments.id`, **`ON DELETE CASCADE`** (a finding without its
  assessment is meaningless). Re-evaluation deletes and reinserts a run's
  findings wholesale rather than diffing individual rows.

See `apps/api/src/analysis/impact/` (`rules/` for the ProviderChange/
RuleVersion definitions, `applicability.ts`, `predicates/` for the
TypeScript-Compiler-API predicates, and `assess.ts` for tri-state
aggregation), `apps/api/src/analysis/impact-persistence.ts`, and
`apps/api/src/routes/impact-assessments.ts`
(`POST /analysis-runs/:id/impact-assessments`) for the implementation. See
[docs/impact-analysis.md](impact-analysis.md) for all four encoded
`ProviderChange`s' exact provenance, the tri-state safety policy, and the
benchmark that measures whether the analyser generalizes across them.

- **`patch_attempts`** — one deterministic remediation attempt for an
  `ImpactAssessment`. Audit-log style like `analysis_runs` — never
  upserted; each `POST /impact-assessments/:id/patch-attempts` inserts a
  new row, since a future `transformation_version` bump can legitimately
  produce a different result for the same assessment.
  `impact_assessment_id` references `impact_assessments.id`,
  **`ON DELETE CASCADE`**. `transformation_kind`/`transformation_version`
  identify the code-driven `TransformationRecipe` used (or
  `'unsupported'`/`'n/a'` when no recipe exists for the rule).
  `status` is `GENERATED | REFUSED | FAILED` — never a runtime-verification
  status (see `verification_runs` below; the two are deliberately separate
  concepts). `refusal_reason`/`failure_reason` are short, Patchwork-authored
  strings, not raw exceptions. `changed_files` and `diff` (unified-diff
  text, `p0`-relative, no repository copy — see
  [security.md](security.md) on minimizing source persistence) are only
  populated for `GENERATED`. `postcondition_result` is jsonb, one entry per
  `VerificationExpectation` check the recipe ran (see the `ChangeRule`
  splitting section below) — this is the **static** postcondition result,
  not sandbox verification. See
  [docs/patch-generation.md](patch-generation.md) and
  `apps/api/src/remediation/persistence.ts` for the implementation.

- **`verification_runs`** — one sandboxed install/typecheck/test
  verification attempt for a `GENERATED` `PatchAttempt`. Audit-log style
  like `patch_attempts`/`analysis_runs` — never upserted, and **never
  automatically retried**; a worker-crash-recovered run stays whatever
  terminal status recovery assigned it (see below), and a user must
  explicitly request a new run. `patch_attempt_id` references
  `patch_attempts.id`, **`ON DELETE CASCADE`**. `status` is
  `PENDING | RUNNING | PASSED | FAILED | REFUSED | TIMED_OUT |
INFRA_ERROR` — deliberately never collapsed to generic success/failure.
  `failure_category` (`CUSTOMER_REPO_FAILURE | PATCH_FAILURE |
POLICY_REFUSAL | SANDBOX_INFRA_FAILURE | TIMEOUT`) is a second,
  independent dimension alongside `status`, not folded into it — so, e.g.,
  two different `FAILED` runs (a failing test suite vs. a patch that
  wouldn't apply) stay distinguishable. `failure_reason` is a short,
  Patchwork-authored string. `manifest_version`/`manifest` (jsonb) persist
  the exact server-generated `VerificationManifest` that drove the run,
  for reproducibility — never accepted from client input, never containing
  an arbitrary command field. `sandbox_provider` (currently always `'e2b'`
  once a manifest exists), `sandbox_runtime`, `node_version`/
  `node_version_source` (`'repository' | 'patchwork_default'` — see
  [verification.md](verification.md) on why this distinction is recorded,
  not just the resolved version number), and `package_manager` are
  environment evidence, surfaced directly in the runtime verification UI.
  `result_summary` (jsonb) is a small rollup (`stepsRun`/`stepsPassed`).
  `claimed_by`/`claimed_at`/`lease_expires_at` implement the worker's
  lease-based claim (see "Worker claim queue" below) — not part of the
  run's own result, purely operational state consumed by
  `apps/worker/src/verification/queue.ts`.

- **`verification_steps`** — one command's result within a
  `verification_run`: `sequence`, `kind`
  (`patch_apply | install | typecheck | test`), `command` (the exact
  argv actually run, for evidence — never a caller-suppliable field
  anywhere upstream), `status` (`PASSED | FAILED | TIMED_OUT | SKIPPED`),
  `exit_code`, `timed_out`, `duration_ms`. `stdout_excerpt`/
  `stderr_excerpt` are bounded (8 KiB each, by bytes, UTF-8-boundary-safe
  — see [verification.md](verification.md)'s "Bounded logs"), with
  `truncated` recorded whenever a cap was hit — the API/UI never imply
  complete logs when a cap trimmed them. `verification_run_id` references
  `verification_runs.id`, **`ON DELETE CASCADE`**. See
  `apps/worker/src/verification/persistence.ts` (write path, run inside
  the sandbox) and `apps/api/src/verification/persistence.ts` (read-only
  path for the impact-detail page) for the implementation.

### Worker claim queue (IMPLEMENTED)

No separate queue table or infrastructure — `verification_runs` itself is
the queue, claimed via `SELECT ... FOR UPDATE SKIP LOCKED` inside a
transaction (`apps/worker/src/verification/queue.ts`), matching
[ADR-002](adr/0002-drizzle-for-postgres-access.md)'s "Postgres is the only
datastore" stance. The `claimed_by`/`claimed_at`/`lease_expires_at`
columns on `verification_runs` exist specifically so a worker crash can
never leave a row `RUNNING` forever: any worker's next poll calls
`recoverStaleClaims`, which reclaims a `RUNNING` row whose lease has
expired as `INFRA_ERROR`/`SANDBOX_INFRA_FAILURE`. Verified with unit and
integration tests (including a two-workers-racing-for-one-row test and a
lease-expiry-recovery test) — not yet exercised under production-scale
concurrent load; see [verification.md](verification.md)'s "Not implemented
/ not proven live."

## Candidate domain concepts (mixed status — see each subsection)

This section began as a fully-PROPOSED candidate list; most of it has
since been implemented, subsection by subsection, and is marked
**CURRENT** inline where that happened — genuinely still-PROPOSED/DEFERRED
concepts are called out explicitly rather than left ambiguous. It was also
revised following external technical/product research (see
[docs/adr/](adr/) for whether that research warrants its own ADR) that
corrected two structural assumptions in the original candidate list — those
corrections are called out explicitly below rather than silently applied.

### RepositorySnapshot + AnalysisRun: remaining fields (PROPOSED)

The core of this model — `repository_snapshots` and `analysis_runs`, tied
to an exact commit SHA rather than a mutable "latest" pointer — is now
**CURRENT** (see above). What follows is the part still not implemented:
`AnalysisRun` eventually referencing

- `ruleset_version`
- `provider_catalog_version`
- `analysis_configuration`
- `typescript_version_used`
- `coverage_report` (programs loaded, unresolved modules, type errors,
  dynamic construction encountered — see "Analysis coverage" below)

none of which exist as columns today, since the systems they'd describe
(rules, a provider catalog, real TypeScript analysis) don't exist yet.

**Do not treat an `ImpactAssessment` as timeless truth about a commit
SHA.** It is truth about `(AnalysisRun, RuleVersion)` — re-running the
same rule against the same `AnalysisRun` converges to one row (see the new
`impact_assessments`/`impact_findings` tables above, now **CURRENT** for
the one encoded rule), and re-running a **newer** `RuleVersion` against
the _same_ `AnalysisRun`/snapshot is expected to sometimes produce a
different, and more correct, result — a second, distinct row.

```
RepositorySnapshot 1 ── * AnalysisRun
ProviderChange      1 ── * RuleVersion        (CURRENT)
AnalysisRun         1 ── * ImpactAssessment   (CURRENT)
RuleVersion         1 ── * ImpactAssessment   (CURRENT)
ImpactAssessment    1 ── * Finding            (impact_findings, CURRENT)
ImpactAssessment    1 ── * PatchAttempt       (patch_attempts, CURRENT)
PatchAttempt        1 ── * VerificationRun    (verification_runs, CURRENT)
VerificationRun     1 ── * VerificationStep   (verification_steps, CURRENT)
```

### Version applicability is evidence, not one repository field (CURRENT for InstalledSdkEvidence/ClientVersionEvidence; correction from the original candidate model)

The original candidate model implied a single, repository-level Stripe API
version. **That was wrong and was not implemented.** "This repository uses
`stripe-node` version X" does not fully determine which Stripe contract a
given usage actually experiences — API version, account default version,
and webhook version can all differ within a single repository (and can
differ per package in a monorepo, or per configured client). `stripe-node`'s
TypeScript definitions represent the SDK's _current_ supported API shape;
Stripe explicitly warns that older API versions are not accurately
represented by those definitions. No repository-level `stripe_version` or
`stripe_api_version` field exists anywhere in this schema.

Applicability evidence is collected per snapshot/usage context, as a
`StripeEvidence` JSON blob (`apps/api/src/analysis/evidence/types.ts`,
persisted in `analysis_evidence.evidence`, zod-validated on write):

- **`InstalledSdkEvidence[]` (CURRENT)** — one entry per workspace/package
  that directly declares a `stripe` dependency: `packageName`,
  `workspacePath`, `manifestPath`, `dependencyField`, `declaredRange`,
  `resolvedVersion`, `resolutionStatus`
  (`EXACT | DECLARED_ONLY | CONFLICTING | UNKNOWN`), `evidenceSources`.
  Never collapsed to one repository-wide value — a monorepo with Stripe in
  multiple packages, or at different versions, produces multiple entries.
  Resolved against `package-lock.json` and `pnpm-lock.yaml` only (see
  `docs/github-integration.md`); `yarn.lock` is recognized but not parsed,
  falling back to `DECLARED_ONLY`. Transitive (non-direct) `stripe`
  installs are not evidenced.
- **`ClientVersionEvidence[]` (CURRENT, narrower than `SdkApiVersionEvidence`
  above implied)** — one entry per `new Stripe(secret, { apiVersion })`
  construction found via AST parsing (`ts.createSourceFile`, not a
  type-checked `Program`): `workspacePath`, `sourceFile`, `line`,
  `apiVersion`, `valueKind` (`LITERAL | LOCAL_CONSTANT | DYNAMIC_UNKNOWN`).
  Only a same-file `const` with a string-literal initializer is resolved
  as `LOCAL_CONSTANT`; anything else (env vars, imported constants,
  function calls, ternaries) is `DYNAMIC_UNKNOWN` with `apiVersion: null`
  — never guessed.
- **`AccountVersionEvidence` (CURRENT, but a static stub)** — always
  `{ status: 'UNKNOWN', reason: '...' }`. No Stripe API is ever called.
- **`WebhookVersionEvidence` (CURRENT, but a static stub)** — always
  `{ status: 'OUT_OF_SCOPE', reason: '...' }`. No webhook configuration is
  analyzed.
- **`AnalysisCoverage` (CURRENT)** — `archiveAcquired`,
  `manifestsDiscovered`, `workspaceConfigDiscovered`,
  `lockfilesDiscovered/Parsed/Unsupported`, `sourceFilesScanned`,
  `sourceFilesTruncated`, `parseFailures` — distinguishes "we looked and
  found nothing" from "we couldn't fully look."

**`UNKNOWN` (and `DECLARED_ONLY`/`CONFLICTING`) is a valid, expected
outcome for every one of these**, not an error state. A repository can
legitimately have unresolvable version evidence, and that has to flow into
the tri-state assessment (see [impact-analysis.md](impact-analysis.md))
rather than being silently assumed away.

This may eventually become a `VersionContext` abstraction attached to a
specific usage rather than a snapshot-wide value (**PROPOSED, not
implemented**) — the current `StripeEvidence` JSON blob is not that
abstraction, just the discoverable evidence it would eventually draw from.

### Splitting what `ChangeRule` was implied to be (`ApplicabilityConstraint`/`ImpactPredicate`/`MigrationRequirement` now CURRENT across four encoded rules; `TransformationRecipe`/`VerificationExpectation` now CURRENT for one rule, code-level not persisted — correction)

The original model treated `ChangeRule` as one undifferentiated "rule."
That combines responsibilities that need to stay separable: **a change can
be reliably detectable but not safely auto-fixable**, and that distinction
must be first-class data, not something inferred from application logic.

```
ProviderChange (provider_changes row)
  ├── ApplicabilityConstraint[]   (CURRENT -- apps/api/src/analysis/impact/
  │                                 applicability.ts: does this change apply
  │                                 to this SDK/API version at all? one
  │                                 function, parameterized per rule by an
  │                                 ApplicabilityConfig)
  ├── ImpactPredicate[]           (CURRENT -- apps/api/src/analysis/impact/
  │                                 predicates/: does specific source code
  │                                 actually use the affected surface? three
  │                                 reusable primitives, composed per rule)
  ├── MigrationRequirement[]      (CURRENT, but a single verbatim-Stripe-text
  │                                 field on rule_versions, not yet a
  │                                 structured/multi-entry shape -- what
  │                                 needs to change, independent of whether
  │                                 it's automatable)
  ├── TransformationRecipe[]?     (CURRENT for one rule -- apps/api/src/
  │                                 remediation/recipes/: a hardcoded,
  │                                 versioned, pure transformFile() function
  │                                 per proven-mechanical migration, mirroring
  │                                 how ImpactPredicate itself is code, not
  │                                 persisted rows. Optional by construction:
  │                                 three of four rules have none, since no
  │                                 argument-shape/request-shape subset of
  │                                 those migrations was provable safe as a
  │                                 pure mechanical rewrite -- see
  │                                 impact-analysis.md#remediation)
  └── VerificationExpectation[]?  (CURRENT for one rule -- each recipe's own
                                    checkPostconditions(), re-proving the
                                    migration held via the same real
                                    TypeChecker-based engine ImpactPredicate
                                    uses, independent of the rewrite code.
                                    Distinct from the sandboxed install/
                                    typecheck/test VerificationRun below,
                                    which is now CURRENT -- see
                                    verification.md)
```

For all four rules implemented so far, `ApplicabilityConstraint`/
`ImpactPredicate` aren't yet persisted as their own structured rows —
they're deterministic code (`applicability.ts`/`predicates/*.ts`)
identified by each rule's `rule_versions.predicate_kind`, not data a
future rule-authoring surface could edit. Four rules now share this
mechanism (one `applicability.ts` function, three predicate primitives)
without needing per-rule persisted structure — see
[impact-analysis.md](impact-analysis.md#rule-predicate-reuse) for why a
generic rule DSL still isn't justified. Whether they become data-driven
(vs. code-driven) rows is an open question below — four rules sharing
this code-driven mechanism without friction is evidence against needing
it yet, not proof it will never be needed. `TransformationRecipe`/
`VerificationExpectation` follow the identical code-driven pattern for the
one rule that has them (`apps/api/src/remediation/registry.ts`, keyed by
`predicate_kind` exactly like `IMPACT_RULES`) -- not a DB table, not a
migration-language platform.

A `ProviderChange` may legitimately have high detectability, low
fixability, and only partial verifiability — that should be visible in the
data, e.g.:

```
detectability   HIGH
fixability      LOW
verifiability   MEDIUM
```

This whole bundle (the constraints/predicates/requirements derived from one
`ProviderChange`) is now versioned and immutable once an `ImpactAssessment`
references it (**CURRENT** — `rule_versions`, `(provider_change_id,
version)` unique) — rules are effectively a software supply chain: a bad
rule produces incorrect findings across every repository that references
it. The external research materials called this versioned, immutable
bundle a `RuleVersion`; that is the name actually used in the schema
(`rule_versions`), not a separately-named `ChangeRule` table — both always
named the same idea, and the schema settled on `RuleVersion`.

**Do not over-design a universal cross-provider ontology yet.** Generic
primitives (member access on an external API path, argument property,
literal value, call target, type-domain membership) are expected to port
across providers; complex provider-specific concepts (e.g. a Stripe
metered-billing migration's transition state) should stay behind a
provider-specific escape hatch rather than being forced into a generic
shape prematurely.

### Do not persist a large `ApiUsage` table yet (dependency/version evidence now CURRENT via `analysis_evidence`; the rest still PROPOSED — correction)

This was premature schema commitment when originally written. For the
initial product, persist:

- snapshot identity (`RepositorySnapshot`) — **CURRENT**
- dependency/version evidence (see above) — **CURRENT**, as the
  `analysis_evidence.evidence` JSON blob, not a normalized relational
  model — the correction below still applies to this evidence: it stays a
  schema-validated JSON document, not a `Dependency`/`ApiUsage` table.
- analysis coverage (`AnalysisCoverage`, part of `StripeEvidence` above) —
  **CURRENT**
- `ImpactAssessment`s — **CURRENT** (`impact_assessments`, for the one
  encoded rule)
- findings/evidence spans (`AffectedLocation` / "Finding" — the specific
  file/line/usage an assessment points to) — **CURRENT** (`impact_findings`)
- analyzer/rule versions — **CURRENT** (`ANALYZER_VERSION` constant;
  `rule_versions.version`)

The intermediate, complete API-usage graph (every resolved symbol/call in a
snapshot, not just the ones relevant to a specific `ProviderChange`) should
stay a recomputable, in-memory, or artifact-based representation until real
query patterns prove it deserves a table. Similarly, `Dependency` may start
as an immutable inventory attached to one `AnalysisRun`, not a globally
normalized, cross-snapshot business entity.

### Full candidate list

`User`, `GitHubInstallation`, `Repository`, `RepositorySnapshot`,
`AnalysisRun`, `ProviderChange`, `ChangeRule` (as `RuleVersion`),
`ImpactAssessment`, `AffectedLocation`/Finding (all now CURRENT, as
`users`, `github_installations`, `repositories`, `repository_snapshots`,
`analysis_runs`, `provider_changes`, `rule_versions`,
`impact_assessments`, `impact_findings` above), `PatchAttempt` and
`VerificationRun` (both now **CURRENT**, as `patch_attempts` and
`verification_runs`/`verification_steps` — see the "Current" section
above for full column detail and [verification.md](verification.md) for
the sandboxed install/typecheck/test pipeline that produces a
`VerificationRun`; a `VerificationRun` is distinct from the static
postcondition checks a `PatchAttempt` already carries on its own).
`Dependency`, `PullRequest`, `AuditEvent` remain **PROPOSED/DEFERRED** —
no schema exists for any of them yet. See
[CLAUDE.md](../CLAUDE.md#product) for the core workflow these will support,
and [docs/impact-analysis.md](impact-analysis.md) for the pipeline that
produces an `ImpactAssessment`.

## Open questions

- Multi-tenancy model beyond per-person repository access (organizations,
  Patchwork-side roles) is undecided.
- Whether/how `is_active` (or an equivalent) gets added once uninstall
  detection exists.
- Retention policy for `RepositorySnapshot` source data (see
  [docs/security.md](security.md) on minimizing source-code persistence).
- Exact relationship cardinality between `ProviderChange`, the structured
  `RuleVersion` bundle, and `ImpactAssessment` beyond the four encoded
  rules (e.g. can one `ImpactAssessment` span multiple rule bundles) is
  undecided — each of the four so far maps one `ProviderChange` to
  exactly one `ImpactAssessment` per `AnalysisRun`.
- Whether/when `VersionContext` becomes its own entity versus staying
  embedded evidence on an `ImpactAssessment`.
- Whether `ApplicabilityConstraint`/`ImpactPredicate` become data-driven
  rows (a small rule DSL) versus staying code identified by each rule's
  `rule_versions.predicate_kind` — four rules now share one applicability
  function and three predicate primitives without friction, which is
  evidence against needing a DSL yet, not proof it will never be needed;
  revisit only if a future rule needs a fourth predicate shape these
  three genuinely can't express.

## Deferred

`Dependency`, `PullRequest`, and `AuditEvent` (the remainder of the
candidate list above, now that `RepositorySnapshot`, `AnalysisRun`, the
evidence subset, the `ProviderChange`/`RuleVersion`/`ImpactAssessment`/
Finding subset for four rules, `PatchAttempt`/one `TransformationRecipe`,
and `VerificationRun`/`VerificationStep` are implemented) require their
own design pass once GitHub write access is scoped. Full repository-content
persistence remains deferred: an exact-SHA archive is downloaded and
extracted per analysis (evidence collection, impact assessment,
remediation, and now sandbox verification — never reused/cached across
these, and never persisted between requests), but only ever to an OS temp
directory deleted immediately after use
(`apps/api/src/analysis/archive.ts`, `packages/archive/`) — no source file
content is ever persisted to PostgreSQL; a `PatchAttempt` persists only a
small, bounded unified diff for the changed file(s), and a
`VerificationRun` persists only bounded log excerpts, never a repository
copy. Automated changelog ingestion, additional rules'
`TransformationRecipe`/`VerificationExpectation` (Rules A/C/D were
evaluated and found to have no provable-safe mechanical subset -- see
impact-analysis.md#remediation), build/lint verification (only
install/typecheck/test are implemented — see
[verification.md](verification.md)), and any GitHub write (branch, commit,
PR) remain explicitly out of scope.
