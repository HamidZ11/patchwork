# Security

Patchwork's core function — reading customer source code, understanding
third-party API surfaces, and proposing code changes — makes it a
security-sensitive system by design. This document is an initial threat
model plus what's actually implemented today.

## Implemented controls (CURRENT)

- Secrets are never committed. `.env` is gitignored; `.env.example`
  documents required variables without values.
- Environment configuration is validated and parsed centrally — shared
  config in `packages/config`, `apps/api`-only config (GitHub App
  credentials, session cookie domain) in `apps/api/src/config.ts` — failing
  fast on startup if invalid, instead of reading `process.env` ad hoc.
- Structured logging (pino) never logs full environment/config objects,
  only specific fields, and never logs GitHub credentials (user access
  tokens, installation tokens, the App private key) — see "Credential
  handling" below.
- Dependencies are pinned via `pnpm-lock.yaml`.
- `GET /health` and `GET /ready` return no sensitive information.

### Authentication & sessions

- Sessions are DB-backed and opaque: a random 256-bit token
  (`crypto.randomBytes(32)`) is sent to the browser in an `HttpOnly`,
  `SameSite=Lax`, `Secure`-in-production cookie; only its SHA-256 hash is
  persisted (`sessions.token_hash`), so a database read alone can never
  yield a usable session. See ADR-002 for why DB-backed over a stateless
  signed cookie (revocable, no new signing dependency).
- GitHub identity (`GET /auth/github/login` → callback) and GitHub App
  installation (`GET /github/install` → callback) are both protected by a
  `state` value: `crypto.randomBytes(32)`, stored server-side via a
  short-lived (~10 min) HttpOnly cookie, compared with
  `crypto.timingSafeEqual`, and **cleared on first successful use** —
  single-use, not just time-boxed.
  - **Documented limitation**: clearing relies on the browser honoring the
    `Set-Cookie` response and not resending the old cookie value. A client
    that deliberately resends the exact same (still-valid-length) cookie
    bypasses this. The primary protection against state leakage (via
    URL/Referer/browser history) is that an attacker who only has the
    leaked `state` value — not the HttpOnly cookie, which never left the
    legitimate browser — cannot complete the callback at all, since
    validation requires both to match.
- `installation_id` returned from a GitHub installation callback is
  caller-supplied and is never trusted. An installation is connected only
  after GitHub confirms, for a user access token freshly issued to the
  person at the browser, that (a) the token belongs to the same GitHub
  account as the Patchwork session and (b) `GET /user/installations` lists
  that installation. The App-JWT lookup (`GET /app/installations/{id}`) is
  not an authorization check: it succeeds for any installation of the App.
  The user token is discarded when the callback ends. See
  [docs/github-integration.md](github-integration.md) for the flow and for
  who GitHub counts as able to access an installation.
- Auth/authorization enforcement lives in `apps/api/src/plugins/session.ts`
  (resolves `request.user` for every request) and a `requireAuth`
  preHandler applied per-route (`/auth/me`, `/github/install`,
  `/github/install/callback`, `/repositories`) — matching this document's
  earlier intent: middleware applied per-route, not globally bypassed.
- Repository access is per person and re-checked with GitHub. Every route
  that takes the id of a repository, or of anything derived from one, also
  runs `requireRepositoryAccess` (`apps/api/src/plugins/repository-access.ts`):
  GitHub must confirm the user's current permission, with a yes reused for at
  most 2 minutes. A no is a 404, no usable answer is a 503, and both fail
  closed. Routes that lead to a change in the repository pass `'write'`: they
  need write access, always ask GitHub, and answer a reader with a 403. The
  worker checks the requester's write access again immediately before each
  GitHub write. A new `:id` route must add it. Known limits are listed in
  [docs/github-integration.md](github-integration.md).

### GitHub credentials

- Least privilege: the GitHub App requests **Metadata: Read-only** and
  **Contents: Read-only** (added for exact-commit-SHA resolution — see
  below), and nothing else (see
  [docs/github-integration.md](github-integration.md) for the full
  permission rationale, including the manual approval step existing
  installations must complete).
- **Generate, use, discard** — no GitHub credential is ever persisted:
  - The user's OAuth access token is used only while the callback that
    received it runs (their profile, and the installations and repositories
    they can access) and discarded — never written to the database.
  - Installation access tokens and App JWTs are generated on demand via
    `@octokit/auth-app` (`apps/api/src/github/auth.ts`), used immediately,
    and discarded. Only the `github_installation_id` is persisted.
  - The App private key, OAuth client secret, and client ID are read only
    from validated env config, never logged, never returned in any API
    response.
- No GitHub credential of any kind ever reaches `apps/web` or browser
  JavaScript. `apps/web` only ever holds the opaque Patchwork session
  cookie.

### No CORS (server-to-server cookie forwarding)

`apps/api` exposes no CORS policy. `apps/web`'s Server Components forward
the session cookie manually on server-to-server requests to `apps/api`
(never subject to browser CORS); the browser only ever navigates directly
to `apps/api` for the GitHub OAuth/install redirects, which aren't CORS
requests either. See [ADR-003](adr/0003-server-to-server-cookie-forwarding.md).

## Threat model (initial)

**Private source code.** Customer repositories are sensitive, untrusted
input. **Genuinely relevant on three routes now**: `POST /repositories/:id
/analyses` (evidence collection), `POST /analysis-runs/:id/impact-
assessments` (impact assessment), and `POST /impact-assessments/:id
/patch-attempts` (deterministic remediation, `apps/api/src/remediation/`)
— each independently re-downloads and re-extracts the same exact-SHA
archive, never reusing or caching a prior download. All three call
`GitHubClient.downloadRepositoryArchive`
(`apps/api/src/github/client.ts`) and extract a narrow allowlist of files
(manifests, lockfiles, `tsconfig.json`, `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`
/`.cjs` source, excluding `node_modules`/`.git`/build output — see
`apps/api/src/analysis/archive.ts`), reading their text content to
produce evidence and findings. Controls in place:

- **No permanent storage**: the archive and every extracted file live only
  in a per-request OS temp directory
  (`fs.mkdtemp(os.tmpdir(), 'patchwork-archive-')`), removed in a `finally`
  block on both success and failure — verified by automated tests
  (`analysis/__tests__/archive.test.ts`) that assert the temp directory no
  longer exists afterward, including when the caller's handler throws.
  **Only structured evidence/findings** (package names, version strings,
  an `apiVersion` value and its source file/line; for impact assessment, a
  matched symbol name and file/line; for remediation, a small, bounded
  unified diff for the changed file(s) — never the whole file, never a
  repository copy) is persisted to PostgreSQL
  (`analysis_evidence.evidence`, `impact_findings`, `patch_attempts.diff`)
  — never raw file content beyond that bounded diff.
- **Untrusted archive treated as untrusted**: extraction uses the `tar`
  library, which rejects/strips absolute paths and `..` traversal entries
  by default (`preservePaths` is never set) — Zip Slip protection from the
  library, verified by automated tests using a hand-crafted malicious tar
  entry. Extraction is additionally selective (an allowlist `filter`, not
  "extract everything"), with per-entry and total-file-count size caps.
  The raw archive download itself is also capped (200 MB, enforced by
  streaming byte-counting, not trusting `Content-Length`).
- **No content ever logged**: only file _paths_ appear in log output on
  failure (`request.log.error({ err })`), never file contents or archive
  bytes.
- **No repository code execution**: reading/parsing is the only operation
  performed on extracted files — no `npm install`/`pnpm install`, no
  scripts, no compilation/execution against installed dependencies
  (`node_modules` is never extracted in the first place). Evidence
  collection parses with `ts.createSourceFile` (syntax only). Impact
  assessment goes further — a real `ts.Program`/`TypeChecker` (needed for
  genuine semantic proof, not a text match) — but still only ever
  type-checks against a small, **Patchwork-owned, trusted, committed**
  ambient type stub (`apps/api/src/analysis/impact/stripe-type-stub.ts`,
  not downloaded, not customer-supplied, reviewed like any other rule
  code) plus one candidate source file at a time, in-memory (`noLib: true`,
  no real lib/`node_modules` ever read) — still reading/type-analyzing
  text, never executing it.

Retention/scope beyond "delete immediately after each request" remains an
open question if a future slice needs to keep source around longer (e.g.
for caching across repeated analyses) — not needed by this slice; evidence
collection and impact assessment each independently download-use-delete,
accepted as a bounded, explained tradeoff rather than building a source
cache.

**GitHub credentials.** Addressed above (generate/use/discard,
least-privilege permissions, never logged).

**Webhook spoofing/replay.** No webhooks are implemented in this slice (see
github-integration.md). When they are, signatures must be verified before
being trusted, and processing must be idempotent.

**Tenant/repository isolation.** Once multiple customers exist,
authorization must enforce that one customer's data (repositories, patches,
assessments) is never visible or actionable by another. Addressed per
repository: a user sees and acts on only the repositories GitHub currently
confirms they can access. People with access to the same repository share its
results. There are no Patchwork-side roles.

**Untrusted repository execution.** Anything that runs customer code —
including `npm install` / `pnpm install`, which can execute arbitrary
install scripts — is code execution on untrusted input, not a safe setup
step. Required future control: this must happen in an isolated sandbox,
never directly inside the `apps/api` or `apps/worker` process/environment.
**Still not crossed**: impact assessment now runs a real TypeScript
`Program`/`TypeChecker` over candidate source files (see above), which is
meaningfully deeper analysis than the evidence slice's syntax-only
parsing, but remains reading/type-checking text — never installing
dependencies, never compiling to executable output, never running a
script or test from the repository. Remediation (`apps/api/src/
remediation/`) goes one step further — it _rewrites_ text — but the same
boundary holds: the rewrite is a syntax-guided text splice computed from
an in-memory `ts.Program` (same construction as impact assessment's,
never a second/diverging implementation — see
[impact-analysis.md](impact-analysis.md#remediation)), the rewritten text
is only ever re-parsed/re-type-checked in memory to independently verify
it, and it is never written back to the archive, never written to disk
outside the per-request temp directory, and never executed.

**Remediation write scope (new).** `POST /impact-assessments/:id
/patch-attempts` never writes to GitHub — no branch, no commit, no PR; it
only reads (the exact-SHA archive) and persists a candidate `PatchAttempt`
to Patchwork's own database. Additional controls specific to this route:

- **Trusted inputs only.** The file path, line, and matched symbol used to
  locate what to rewrite always come from already-persisted `Finding` rows
  tied to the assessment (via the same ownership-scoped lookup as every
  other route) — never from the request body. A client cannot supply an
  arbitrary file path or source span.
- **Whole-attempt refusal, not best-effort.** If any finding can't be
  proven safe (wrong shape, stale span, a write position, ...), nothing in
  that file is rewritten and the whole attempt is REFUSED with a specific
  reason — never a partial patch silently covering only the "easy"
  findings.
- **Patch policy (forbidden paths).** `package.json`, lockfiles, and
  `.github/**` are refused outright even if a transformation somehow
  targeted them (`apps/api/src/remediation/generate.ts`); today's one
  recipe only ever targets `.ts` source, so this is defense in depth for
  future rules, not a control this rule currently needs to rely on.
- **Bounded diff.** A candidate diff exceeding a fixed character bound is
  refused rather than persisted, so this endpoint can't become a vector
  for smuggling large source dumps into PostgreSQL under the guise of a
  "small" patch.

Verified with a real request against the real `HamidZ11/stripe-basil-
fixture` repository (not just faked-archive tests): confirmed via the
GitHub API afterward that `main` remained the only branch, its tip commit
was unchanged, and no pull request (open or closed) existed — a candidate
patch attempt was generated/refused and persisted, and nothing was ever
written to GitHub.

**Prompt injection.** Customer source code and external API documentation
are both untrusted input to any LLM step. Content from either must not be
able to change what actions the system takes — see "AI system principles"
in [CLAUDE.md](../CLAUDE.md#ai-system-principles).

The only LLM usage today is the read-only explanation layer
(`apps/api/src/explanations/`): a plain-English explanation of one
AFFECTED or UNCERTAIN assessment, and follow-up questions about it
(`POST /impact-assessments/:id/explanation/follow-ups`). Both receive the
same server-built projection of persisted facts — never source files, an
archive, or a credential — and the model has no tools: it cannot run code,
write to GitHub, or change a verdict, so the worst a manipulated answer can
do is be wrong on the asker's own screen. Follow-ups add one more untrusted
input, the reader's own text. It is bounded (a 500-character question and
at most 6 earlier turns, enforced by `followUpRequestSchema`), sent only as
user/assistant turns while the facts travel in a developer message the
caller cannot write to, and the answer is schema-validated and
length-capped like the explanation. Follow-ups are answered, logged as
token usage only (never the question or answer text), and not stored.

**Malicious external documentation.** Changelogs, release notes, and API
docs ingested for change detection are external, untrusted input and should
be treated the same as any other untrusted content. Not yet relevant.

**Sensitive logging.** Secrets, credentials, and full customer source code
must never be written to logs. Addressed above for GitHub credentials.

**Dependency/supply-chain risk.** Lockfile is committed and CI installs
with `--frozen-lockfile`. No automated vulnerability scanning exists yet.

## Open questions

- Secret storage for customer GitHub credentials at rest (currently nothing
  is stored beyond the installation ID, so this is moot until a credential
  actually needs persisting).
- Exact sandbox design for untrusted repository execution (see
  [verification.md](verification.md)) is undecided.
- Access model beyond per-person repository access, such as Patchwork-side
  roles (see data-model.md).
- Whether a future slice needs to cache/retain extracted repository
  content across repeated analyses (currently: none, every trigger
  re-downloads and deletes immediately).

## Deferred

- Rate limiting, audit logging, and automated dependency vulnerability
  scanning in CI. Explanation follow-ups are the first endpoint where a
  signed-in user can trigger repeated model spend; until rate limiting
  exists, only the web page caps it (10 follow-ups per page load), which a
  direct caller can bypass.
- The sandbox for untrusted repository/package-install execution.
- Session cleanup for expired rows (harmless bloat, not a security issue —
  see data-model.md).
