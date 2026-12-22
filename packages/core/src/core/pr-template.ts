/**
 * Fetch a repository's PR description templates from GitHub.
 *
 * Reads the GraphQL field `pullRequestTemplates` instead of probing paths
 * (#2133): templates also live in any casing, without an extension, in a
 * `PULL_REQUEST_TEMPLATE/` folder, or in the organisation's `.github` repo,
 * and a path list misses those without saying so.
 *
 * GitHub gives that field only to a token with the `repo` scope. For one with
 * less (`public_repo`), the community profile names the default template; when
 * it names none, that is an error, since a template folder would not show there.
 */

import type { Octokit } from '@octokit/rest';
import { debug, warn } from './logger.js';
import { errorMessage, getHttpStatusCode, isRateLimitOrAuthError } from './errors.js';
import { isGraphqlRateLimited } from './pr-graphql.js';

const MODULE = 'pr-template';

const TEMPLATES_QUERY = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequestTemplates { filename body }
  }
}`;

interface TemplatesResponse {
  repository: { pullRequestTemplates: Array<{ filename: string | null; body: string | null }> | null } | null;
}

export interface PRTemplate {
  /** The template's file name as GitHub reports it (e.g., "PULL_REQUEST_TEMPLATE.md"). */
  source: string;
  template: string;
}

export interface PRTemplateResult {
  /** The template a new PR starts from, or null when there is none or several to choose from. */
  template: string | null;
  /** The file name of `template`. */
  source: string | null;
  /** Every template with text. More than one with `template` null: the contributor picks one. */
  templates: PRTemplate[];
  /** Set when the read failed or saw only the default template: there may be others than those in `templates`. */
  error?: string;
}

/** UTF-8 text of a base64 `content` field from the contents API. */
export function decodeBase64(content: string): string {
  return Buffer.from(content, 'base64').toString('utf8');
}

/** GitHub refused a field because the token's scopes do not cover it. */
function isScopeRefusal(err: unknown): boolean {
  const errors = (err as { errors?: Array<{ type?: string } | null> } | null)?.errors ?? [];
  return errors.some((e) => e?.type === 'INSUFFICIENT_SCOPES') || /required scopes/i.test(errorMessage(err));
}

/** The default template the community profile names, in this repo or the organisation's `.github`; null when none. */
async function profileTemplate(octokit: Octokit, owner: string, repo: string): Promise<PRTemplate | null> {
  const { data: profile } = await octokit.repos.getCommunityProfileMetrics({ owner, repo });
  const url = profile.files.pull_request_template?.url ?? '';
  const [, fileOwner, fileRepo, encodedPath] = /\/repos\/([^/]+)\/([^/]+)\/contents\/([^?#]+)/.exec(url) ?? [];
  if (!encodedPath) return null;
  const path = decodeURIComponent(encodedPath);
  const { data } = await octokit.repos.getContent({ owner: fileOwner, repo: fileRepo, path });
  if (Array.isArray(data) || data.type !== 'file') return null;
  return { source: path, template: decodeBase64(data.content) };
}

/** The result for a token that may not read `pullRequestTemplates`. */
async function fetchWithoutRepoScope(octokit: Octokit, owner: string, repo: string): Promise<PRTemplateResult> {
  let found: PRTemplate | null;
  try {
    found = await profileTemplate(octokit, owner, repo);
  } catch (err: unknown) {
    if (isRateLimitOrAuthError(err)) throw err;
    if (getHttpStatusCode(err) !== 404) return unread(owner, repo, errorMessage(err));
    found = null;
  }
  const result = unread(
    owner,
    repo,
    'only the default template could be looked up: the GitHub token lacks the repo scope (gh auth refresh -s repo), so there may be others',
  );
  return found && found.template.trim() !== '' ? { ...result, ...found, templates: [found] } : result;
}

/** The file GitHub fills a new PR with: `pull_request_template`, any casing and extension. */
const DEFAULT_TEMPLATE = /(?:^|\/)pull_request_template(?:\.[^/.]+)?$/i;

/** The default template: the only one, else the one with the default name. */
function defaultTemplate(templates: readonly PRTemplate[]): PRTemplate | undefined {
  return templates.length === 1 ? templates[0] : templates.find((t) => DEFAULT_TEMPLATE.test(t.source));
}

/**
 * Fetch a repository's PR templates. Rate limit and auth errors propagate to
 * the caller (consistent with project error strategy); any other failure comes
 * back in `error`.
 */
export async function fetchPRTemplate(octokit: Octokit, owner: string, repo: string): Promise<PRTemplateResult> {
  let response: TemplatesResponse;
  try {
    response = await octokit.graphql<TemplatesResponse>(TEMPLATES_QUERY, { owner, repo });
  } catch (err: unknown) {
    if (isRateLimitOrAuthError(err) || isGraphqlRateLimited(err)) throw err;
    if (isScopeRefusal(err)) return fetchWithoutRepoScope(octokit, owner, repo);
    return unread(owner, repo, errorMessage(err));
  }
  const nodes = response.repository?.pullRequestTemplates;
  if (!nodes) return unread(owner, repo, 'GitHub returned no template list');
  const templates = nodes
    .map((t) => ({ source: t.filename ?? 'PULL_REQUEST_TEMPLATE', template: t.body ?? '' }))
    .filter((t) => t.template.trim() !== '');
  debug(MODULE, `${owner}/${repo} has ${templates.length} PR template(s)`);
  const found = defaultTemplate(templates);
  return { template: found?.template ?? null, source: found?.source ?? null, templates };
}

function unread(owner: string, repo: string, error: string): PRTemplateResult {
  warn(MODULE, `Error reading the PR templates of ${owner}/${repo}: ${error}`);
  return { template: null, source: null, templates: [], error };
}
