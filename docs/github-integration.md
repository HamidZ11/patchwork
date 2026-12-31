# GitHub Integration

## Current (CURRENT)

The GitHub connection flow is implemented: sign in with GitHub, install the
Patchwork GitHub App, select repositories on GitHub, return to Patchwork,
and see the connected repository. See
[docs/architecture.md](architecture.md) for the code layout and
[docs/security.md](security.md) for the threat model.

**One GitHub App, two distinct purposes** — not conflated:

- **User authorization (identity)**: the App's user-to-server OAuth flow.
  `GET /auth/github/login` → `github.com/login/oauth/authorize` →
  `GET /auth/github/callback`. Establishes _who_ is using Patchwork. The
  GitHub user access token is used during the callback (to fetch
  `id`/`login`/`avatar_url` from `GET /user`, and to refresh which
  repositories the person can access) and then discarded — never persisted,
  never logged.
- **Installation (repository access)**: the App's installation flow.
  `GET /github/install` (session required) →
  `github.com/apps/<slug>/installations/new` →
  `GET /github/install/callback`. Establishes _which repositories_
  Patchwork may operate on. The callback connects nothing by itself: it
  sends the browser through one more user authorization, and the
  installation is connected only if GitHub confirms the signed-in user can
  access it (see "Installation ↔ user authorization" below).

No separate traditional OAuth App exists or is needed — GitHub Apps fully
support user-to-server OAuth for identity, so a second app type would have
been redundant complexity.

### Permissions (least privilege)

- **Repository permissions: Metadata → Read-only, Contents → Read-only.
  Nothing else.** Metadata is the mandatory baseline for any App that
  lists/sees repositories at all (repository name/owner/visibility/default
  branch). **Contents: Read-only was added for the RepositorySnapshot
  slice** — `GET /repos/{owner}/{repo}/commits/{branch}` (resolving the
  exact current commit SHA of a repository's default branch, see
  [docs/data-model.md](data-model.md)) is gated by the Contents permission
  category on GitHub's side, not Metadata, even though only a commit SHA
  (not file content) is read today. No Pull requests, Actions, Workflows,
  Administration, Issues, Secrets, or Deployments — those will be requested
  by future slices only when they actually implement functionality that
  needs them (e.g. opening a PR needs Pull requests, not requested yet).
- **Account permissions: none.** Basic identity (id, login, avatar_url) is
  available via `GET /user` with any valid user-to-server token — it's core
  OAuth identity, not a scoped capability.

**Existing installations require manual approval of this permission
change** — GitHub does not silently grant an App's newly-added permissions
to installations that already exist. After adding Contents: Read-only to
the App's settings (step 7 below):

1. GitHub will show "N installation(s) will need to approve these changes."
2. Visit `github.com/settings/installations` (or the organization
   equivalent), find the Patchwork installation, and approve the pending
   permission update — GitHub prompts for this the next time you view the
   installation there, or via a "Review request" link/email GitHub sends.
3. Until approved, `getBranchCommitSha` calls against that installation
   will fail with a GitHub API error (surfaced as `502 Bad Gateway` by
   `POST /repositories/:id/analyses`, per the fail-closed convention below)
   — this is a real manual step, not something Patchwork can complete on
   your behalf.

### Installation ↔ user authorization

The GitHub App installation flow (`/installations/new?state=...` →
Setup URL callback) is protected by a single-use `state` value bound to the
Patchwork session that initiated it (see docs/security.md). That only
proves the browser completing the callback is the one that started the
flow. It proves nothing about the `installation_id` in the query string,
which the caller chooses: GitHub's own documentation warns that "bad
actors can hit this URL with a spoofed `installation_id`". Looking the id
up with the App JWT (`GET /app/installations/{id}`) does not help either,
because that succeeds for every installation of the App, whoever is asking.

So the Setup URL callback writes nothing. It stores the requested id in a
short-lived cookie and redirects to `github.com/login/oauth/authorize`
with a fresh `state`. GitHub returns to the App's callback URL
(`GET /auth/github/callback`) with a code for the person at the browser,
and only there is the installation connected, if all of these hold:

1. the returned `state` matches the one issued for this confirmation, and
   a Patchwork session is present;
2. the user access token from that code belongs to the same GitHub account
   as the Patchwork session (`GET /user`);
3. `GET /user/installations`, called with that token, lists the
   installation.

Otherwise the browser is redirected with `error=install_not_permitted` and
nothing is stored. The user access token is used for those reads and for
listing the person's repositories, then discarded: never persisted, never
logged. The App-JWT lookup still runs afterwards, to fetch the
installation's account.

**What "can access" means.** GitHub lists an installation for a user who
has explicit read, write or admin permission on at least one repository
the installation covers: an owner, a collaborator, or a member of the
organization with access to such a repository. Access is therefore stored
per person **and** per repository, never per installation:

- **Connecting stores only what that person can access.** The repository
  list comes from `GET /user/installations/{id}/repositories` with their own
  token, and `repository_access` gets one row per listed repository for that
  person. Repositories GitHub no longer lists for them are removed.
- **Order does not matter.** Everyone gets their own rows, so a member who
  connects first cannot lock out an admin, and an admin connecting does not
  widen the member. `connected_by_user_id` only records who was first.
- **Signing in connects too.** Every sign-in runs the same refresh for each
  installation GitHub lists for the user. This is how a later arrival gets
  in: GitHub only sends the browser back to the Setup URL when an existing
  installation is changed, not when it is just viewed. It is best effort
  and never blocks the sign-in.
- **Access is re-checked on use.** Listing or opening a repository, or
  opening or acting on anything derived from one, asks GitHub for the
  person's current permission
  (`GET /repos/{owner}/{repo}/collaborators/{login}/permission`) using the
  App's installation token, so no user token is kept for it. This needs only
  the Metadata: Read-only permission. A yes is reused for 2 minutes
  (`ACCESS_CACHE_MS` in `apps/api/src/github/repository-access.ts`); a no is
  answered with the same 404 as an unknown id; no usable answer (outage, rate
  limit, 8 seconds of silence) is a 503. Neither is cached.
- **Looking needs read access; acting needs write access.** Viewing,
  analysing and explaining need read. Preparing a fix, running its
  verification and opening its pull request need GitHub to answer `write` or
  `admin` (which is also how it reports the maintain role). Those three
  always ask GitHub, never the 2-minute cache, and answer a reader with a 403
  that says why. The cached answer (`repository_access.can_write`) only
  decides whether the web app shows a button or the reason there is none.
- **The worker asks again before it writes.** The attempt's
  `requested_by_user_id` records who asked. Immediately before each step that
  writes to GitHub (commit objects, branch, pull request), the worker checks
  that this person still has write access. A no ends the attempt as `REFUSED`
  / `REQUESTER_NOT_PERMITTED`, no usable answer as `FAILED` /
  `REQUESTER_ACCESS_UNCONFIRMED`; either way nothing further is written and
  the reason is stored on the attempt.

**Known limits.**

- On a **public** repository, GitHub is expected to report `read` for anyone,
  so a person who has a `repository_access` row and then loses their role
  keeps passing the re-check there until their next sign-in removes the row.
- The re-check looks the person up by login and refuses if GitHub resolves it
  to a different account id. Someone who renames their GitHub account is
  refused until they sign in again.
- Only publishing is re-checked in the worker. A verification run that was
  queued by someone who then lost write access still runs in the sandbox; it
  writes nothing to GitHub.
- The last check and the write it guards are two separate calls to GitHub, so
  access removed in the moment between them is not seen. Access lost after
  the branch was created but before the pull request leaves the branch behind.
- A pull request attempt queued before migration 0010 has no record of who
  asked, so it is refused and has to be asked for again.

### Credentials (generate, use, discard)

Installation access tokens and App JWTs are never persisted — only the
`github_installation_id` is. Both are generated on demand via
`@octokit/auth-app` (`apps/api/src/github/auth.ts`), used immediately, and
discarded. All GitHub-specific HTTP/JWT logic is centralized in
`apps/api/src/github/` — routes (`apps/api/src/routes/github.ts`,
`routes/auth.ts`) coordinate request/response only.

## Webhooks: not implemented, and not required for this slice

Assessed and deferred. The Setup URL callback synchronously returns
`installation_id`, which is independently verified and used to
synchronously fetch the repository list — nothing about completing
"connect → see repository in Patchwork" needs an async webhook. Webhooks
would only address **staleness after the fact** (repositories
added/removed from the installation, or the App uninstalled, without going
through Patchwork again) — out of this slice's scope. No `push` or
`pull_request` subscription exists or is planned for this slice.

## Manual GitHub App setup

To run the connection flow against real GitHub, create a GitHub App once:

1. Go to **github.com/settings/apps** (personal account) or your
   organization's **Settings → Developer settings → GitHub Apps**, then
   **New GitHub App**.
2. **GitHub App name**: anything unique (e.g. `patchwork-dev-<yourname>`).
   Note the resulting URL slug (`github.com/apps/<slug>`) — that's
   `GITHUB_APP_SLUG`.
3. **Homepage URL**: `http://localhost:3000` for local dev (required field,
   not otherwise used by this slice).
4. **Callback URL** (used by the user-authorization/login flow): add
   `http://localhost:3001/auth/github/callback`, and check **"Request user
   authorization (OAuth) during installation"** is left **unchecked** —
   Patchwork starts that authorization itself from the Setup URL callback
   (see above). This must stay the **first** callback URL: the confirmation
   step sends no `redirect_uri`, so GitHub returns to the first one listed.
5. **Setup URL** (used by the installation flow): set to
   `http://localhost:3001/github/install/callback` and select **"Redirect
   on update"** too, so re-installs/permission updates also round-trip
   through Patchwork.
6. **Webhook**: uncheck **Active** — this slice doesn't use webhooks (see
   above). Leave the webhook secret blank.
7. **Permissions → Repository permissions**: set **Metadata** to
   **Read-only** and **Contents** to **Read-only**. Leave every other
   repository/organization/account permission as **No access**.
8. **Where can this GitHub App be installed?**: "Only on this account" is
   fine for local testing.
9. Click **Create GitHub App**.
10. On the App's settings page, note:
    - **App ID** → `GITHUB_APP_ID`
    - **Client ID** → `GITHUB_CLIENT_ID`
    - Click **Generate a new client secret** → `GITHUB_CLIENT_SECRET`
      (shown once — copy it immediately)
11. Scroll to **Private keys** → **Generate a private key**. This downloads
    a `.pem` file. Base64-encode it onto a single line and use that as
    `GITHUB_PRIVATE_KEY_BASE64`:
    ```bash
    base64 -i ~/Downloads/your-app.*.private-key.pem | tr -d '\n'
    ```
12. Fill in `.env` (copied from `.env.example`) with all of the above, plus
    `WEB_APP_URL=http://localhost:3000`.

You do **not** need to install the App on any repository yet — that happens
through Patchwork's own "Install GitHub App" button once you're signed in,
which exercises the real flow.

## RepositorySnapshot commit SHA resolution (CURRENT)

`POST /repositories/:id/analyses` calls the new `getBranchCommitSha`
method on `GitHubClient` (`apps/api/src/github/client.ts`):
`GET /repos/{owner}/{repo}/commits/{branch}`, using the repository's
already-stored `default_branch` rather than re-fetching repository
metadata first (one GitHub API call, not two). A fresh installation access
token is generated, used once, and discarded — same convention as the
install flow. **Accepted limitation**: if the default branch was renamed on
GitHub after the repository was connected, this call fails (surfaced as a
clean `502`) rather than silently resolving against the wrong branch, until
the repository is re-synced through the connect flow — not handled by this
slice. See [docs/data-model.md](data-model.md) for the resulting
`RepositorySnapshot`/`AnalysisRun` rows and their fail-closed,
no-partial-write behavior on any GitHub-boundary failure.

## Repository archive acquisition (CURRENT)

`POST /repositories/:id/analyses` also calls the new
`downloadRepositoryArchive` method on `GitHubClient`
(`apps/api/src/github/client.ts`):
`GET /repos/{owner}/{repo}/tarball/{commitSha}`, using the **exact commit
SHA** resolved above (never a branch/ref pointer, so the archive
corresponds exactly to the recorded `RepositorySnapshot`). **No new GitHub
App permission was needed** — the tarball/zipball archive-download
endpoints are governed by the same `Contents: Read-only` permission
already granted for commit-SHA resolution, so existing installations don't
need to re-approve anything for this slice. GitHub's tarball endpoint
redirects to a signed, time-limited `codeload.github.com` URL; the
redirect is followed automatically and needs no additional credential —
the signed URL itself authorizes the download. A fresh installation access
token is generated for the initial request, used once, and discarded —
same generate/use/discard convention as every other GitHub call. See
[docs/security.md](security.md) for how the downloaded archive is handled
(temp-directory-only, selective extraction, guaranteed cleanup, no
execution).

## RepositorySnapshot commit SHA resolution (CURRENT)

`POST /repositories/:id/analyses` calls the `getBranchCommitSha`
method on `GitHubClient` (`apps/api/src/github/client.ts`):
`GET /repos/{owner}/{repo}/commits/{branch}`, using the repository's
already-stored `default_branch` rather than re-fetching repository
metadata first (one GitHub API call, not two). A fresh installation access
token is generated, used once, and discarded — same convention as the
install flow. **Accepted limitation**: if the default branch was renamed on
GitHub after the repository was connected, this call fails (surfaced as a
clean `502`) rather than silently resolving against the wrong branch, until
the repository is re-synced through the connect flow — not handled by this
slice. See [docs/data-model.md](data-model.md) for the resulting
`RepositorySnapshot`/`AnalysisRun` rows and their fail-closed,
no-partial-write behavior on a SHA-resolution failure (archive-acquisition
failures are handled differently — see data-model.md's "Analysis-run
lifecycle").

## Open questions

- Whether/when `installation`/`installation_repositories` webhooks are
  added to keep repository data fresh without requiring the user to
  re-run the connect flow.
- Exact permission additions for future slices (Pull requests, etc.) — will
  be scoped to what those slices actually implement.

## Deferred

Branch/PR creation and CI status checks on generated PRs require
permissions not yet requested (Pull requests, Actions/Workflows) and are
out of scope until the slices that need them.
