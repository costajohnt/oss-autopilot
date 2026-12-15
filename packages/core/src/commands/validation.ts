/**
 * Shared validation patterns and helpers for CLI commands.
 */

import { ValidationError } from '../core/errors.js';
import { isPlaceholderUsername } from '../core/placeholder-usernames.js';

/** Matches GitHub PR URLs: https://github.com/owner/repo/pull/123 */
export const PR_URL_PATTERN = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/;

/** Matches GitHub issue URLs: https://github.com/owner/repo/issues/123 */
export const ISSUE_URL_PATTERN = /^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/;

/** Matches GitHub issue or PR URLs: /issues/123 or /pull/123 */
export const ISSUE_OR_PR_URL_PATTERN = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(issues|pull)\/\d+$/;

/**
 * Matches a full 40-hex commit SHA, as GitHub reports PR heads (#1857). A
 * short SHA is rejected: the daily run compares the recorded head with the
 * PR's full head SHA by equality, so an abbreviated one would never match.
 */
export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/**
 * A branch name to hand Git as an argument: it cannot start with `-`, so Git
 * never reads it as an option (`--output=<file>`, #2047).
 */
export const BRANCH_NAME_PATTERN = /^[\w.][\w./-]*$/;

/** Maximum allowed URL length */
const MAX_URL_LENGTH = 2048;
/** Maximum allowed PR/issue number */
const MAX_PR_NUMBER = 999_999;
/** Maximum allowed message string length (comment, title) */
const MAX_MESSAGE_LENGTH = 1000;
/** GitHub's maximum allowed PR body length */
const MAX_PR_BODY_LENGTH = 65_536;
/** Pattern for valid GitHub repository identifiers */
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

/**
 * Validate a GitHub URL against a pattern. Throws if invalid.
 */
export function validateGitHubUrl(url: string, pattern: RegExp, entityType: 'PR' | 'issue' | 'issue or PR'): void {
  if (pattern.test(url)) return;

  const examples: Record<string, string> = {
    PR: 'https://github.com/owner/repo/pull/123',
    issue: 'https://github.com/owner/repo/issues/123',
    'issue or PR': 'https://github.com/owner/repo/issues/123 or https://github.com/owner/repo/pull/123',
  };
  throw new ValidationError(`Invalid ${entityType} URL: ${url}. Expected format: ${examples[entityType]}`);
}

/**
 * Validate that a URL does not exceed the maximum allowed length.
 * Returns the URL if valid, throws if too long.
 */
export function validateUrl(url: string): string {
  if (url.length > MAX_URL_LENGTH) {
    throw new ValidationError(`URL exceeds maximum length of ${MAX_URL_LENGTH} characters`);
  }
  return url;
}

/**
 * Validate a full commit SHA (40 hex digits). Returns it lowercased, throws
 * if abbreviated or malformed.
 */
export function validateCommitSha(sha: string): string {
  if (!COMMIT_SHA_PATTERN.test(sha)) {
    throw new ValidationError(`Invalid commit SHA: ${sha}. Expected the full 40-character hex SHA`);
  }
  return sha.toLowerCase();
}

/**
 * Validate that a PR/issue number is a positive integer within bounds.
 * Returns the number if valid, throws if invalid.
 */
export function validatePRNumber(num: number): number {
  if (!Number.isInteger(num) || num < 1 || num > MAX_PR_NUMBER) {
    throw new ValidationError(`PR number must be a positive integer up to ${MAX_PR_NUMBER}`);
  }
  return num;
}

/**
 * Validate a PR body: GitHub allows up to 65,536 characters, separate from
 * the 1,000-character comment limit that validateMessage enforces (#2119).
 * Also checks for AI attribution, same as validateMessage.
 */
export function validatePrBody(body: string): string {
  if (body.length > MAX_PR_BODY_LENGTH) {
    throw new ValidationError(`PR body exceeds maximum length of ${MAX_PR_BODY_LENGTH} characters`);
  }
  const cleaned = body.replace(/\p{Cf}/gu, '').replace(/```[\s\S]*?```/g, '');
  if (AI_ATTRIBUTION_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    throw new ValidationError(
      'Message contains AI attribution (a Co-Authored-By / Claude-Session trailer or "Generated with Claude Code"); remove it',
    );
  }
  return body;
}

/**
 * Validate that a message string does not exceed the maximum allowed length.
 * Returns the message if valid, throws if too long.
 */
export function validateMessage(message: string): string {
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new ValidationError(`Message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters`);
  }
  // The no-AI-attribution rule (CLAUDE.md, skills/contribution-ethics) was
  // prompt-level only; this is the one write boundary every post/claim
  // crosses, so enforce it here (audit 2026-10-30 L1).
  // Best-effort guard, not enforcement: the prompt-level rule stays the
  // contract; this catches the common pasted shapes. Format characters are
  // stripped so "C\u200Blaude" is seen, and fenced code blocks are ignored
  // so a reply quoting the trailer it removed is not rejected.
  const cleaned = message.replace(/\p{Cf}/gu, '').replace(/```[\s\S]*?```/g, '');
  if (AI_ATTRIBUTION_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    throw new ValidationError(
      'Message contains AI attribution (a Co-Authored-By / Claude-Session trailer or "Generated with Claude Code"); remove it',
    );
  }
  return message;
}

/**
 * Markers the contribution-ethics skill forbids in anything posted to GitHub:
 * trailer lines and the "Generated/Made/Built with|by Claude Code" footer,
 * both anchored to line start (leading indent allowed, so a pasted Git log
 * still matches) so quoting or negating one mid-sentence is fine.
 */
const AI_ATTRIBUTION_PATTERNS = [
  /^[ \t]*co-authored-by:.*\b(?:claude|anthropic)\b/im,
  /^[ \t]*claude-session:/im,
  /^[ \t]*(?:\u{1F916} ?)?(?:generated|made|built) (?:with|by) [[*]*claude code\b/imu,
];

/**
 * Validate that a repository identifier matches the "owner/repo" format.
 * Returns the identifier if valid, throws if invalid.
 */
export function validateRepoIdentifier(repo: string): string {
  if (!REPO_PATTERN.test(repo)) {
    throw new ValidationError(`Invalid repository format: "${repo}". Expected "owner/repo".`);
  }
  return repo;
}

/** Maximum allowed GitHub username length */
const MAX_USERNAME_LENGTH = 39;
/** Pattern for valid GitHub username characters (alphanumeric and hyphens) */
const USERNAME_CHARS_PATTERN = /^[\da-z-]+$/i;
/** Pattern for consecutive hyphens */
const CONSECUTIVE_HYPHENS_PATTERN = /--/;

/**
 * Validate a GitHub username against GitHub's username rules.
 * Throws a ValidationError if the username is invalid.
 *
 * Rules:
 * - Must not be empty
 * - Maximum 39 characters
 * - Only alphanumeric characters and hyphens
 * - Cannot start or end with a hyphen
 * - Cannot contain consecutive hyphens
 */
export function validateGitHubUsername(username: string): string {
  if (!username || username.trim().length === 0) {
    throw new ValidationError('GitHub username cannot be empty.');
  }

  const trimmed = username.trim();

  if (trimmed.length > MAX_USERNAME_LENGTH) {
    throw new ValidationError(
      `GitHub username must be at most ${MAX_USERNAME_LENGTH} characters (got ${trimmed.length}).`,
    );
  }

  if (!USERNAME_CHARS_PATTERN.test(trimmed)) {
    throw new ValidationError('GitHub username can only contain alphanumeric characters and hyphens.');
  }

  if (trimmed.startsWith('-')) {
    throw new ValidationError('GitHub username cannot start with a hyphen.');
  }

  if (trimmed.endsWith('-')) {
    throw new ValidationError('GitHub username cannot end with a hyphen.');
  }

  if (CONSECUTIVE_HYPHENS_PATTERN.test(trimmed)) {
    throw new ValidationError('GitHub username cannot contain consecutive hyphens.');
  }

  // Reject the same placeholder strings that pr-monitor's runtime auto-repair
  // catches. Without this guard `init`, `setup --set username=`, and the MCP
  // `config` tool happily persist values like "example-user" copied from
  // documentation, leaving auto-repair to clean up after the next fetch and
  // surfacing a "showing partial data" banner on the dashboard in the meantime.
  if (isPlaceholderUsername(trimmed)) {
    throw new ValidationError(
      `"${trimmed}" looks like a placeholder from documentation, not a real GitHub username. Use your actual GitHub login.`,
    );
  }

  return trimmed;
}
