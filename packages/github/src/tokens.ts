declare const kind: unique symbol;
declare const confirmedFor: unique symbol;

/**
 * GitHub's credentials are all strings at runtime, and using the wrong one
 * only shows up as a 401 from GitHub. Giving each its own type makes that a
 * compile error. There is no runtime difference.
 */
type Credential<Kind extends string> = string & { readonly [kind]: Kind };

/** The App's own JWT. GitHub accepts it on `/app/*` and nowhere else. */
export type AppToken = Credential<'app'>;

/** Acts as the App inside one installation. Says nothing about any person. */
export type InstallationToken = Credential<'installation'>;

/** Acts as one signed-in person. Never stored or logged. */
export type UserAccessToken = Credential<'user'>;

/** The steps of publishing that change something on GitHub. */
export type WriteStep = 'commit' | 'branch' | 'pull_request';

/**
 * An installation token that may be used for one kind of write, because
 * GitHub has just confirmed that the person who asked can write to the
 * repository. Each step has its own type, so one confirmation cannot be
 * carried over to a later step.
 */
export type WriteToken<Step extends WriteStep> = InstallationToken & {
  readonly [confirmedFor]: Step;
};
