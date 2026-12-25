/**
 * MCP resource registrations for OSS Autopilot.
 *
 * Registers static resources and dynamic resource templates that expose
 * oss-autopilot state data (status, config, PRs) via the MCP resource protocol.
 */
import { ResourceTemplate } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { runStatus, runConfig, runGuidelinesView } from '@oss-autopilot/core/commands';
import {
  getStateManager,
  splitRepo,
  fenceFetchedPR,
  fenceTitlesDeep,
  NewerStateVersionError,
} from '@oss-autopilot/core';
import { ensureGistInit, reloadExternalState } from './tools.js';

/**
 * Build a standard MCP resource response with a single JSON content entry.
 *
 * Every JSON resource payload goes through here, and this is where titles,
 * branch-ref names and issue labels written by strangers get their
 * `<github-content>` fence (#2144): the same `fenceTitlesDeep` walk that
 * `wrapTool` runs on every tool result (#1931), so a resource cannot miss it
 * by forgetting a per-field helper (the shelved-PRs resource did).
 */
function resourceContent(uri: URL, data: unknown) {
  return {
    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(fenceTitlesDeep(data), null, 2) }],
  };
}

/**
 * Wrap an async data-fetching function for use as an MCP resource callback.
 *
 * Logs failures and rethrows so the MCP SDK produces a proper JSON-RPC error
 * response. Previously this swallowed errors and returned them as a 200 OK
 * resource payload with `{ error: "..." }` in the body — clients that did not
 * introspect the JSON saw a successful read and treated the error string as
 * resource data (#957).
 */
function wrapResource(fn: () => Promise<unknown>): (uri: URL) => Promise<ReturnType<typeof resourceContent>> {
  return async (uri: URL) => {
    try {
      await resourceGistInit();
      return resourceContent(uri, await fn());
    } catch (e) {
      console.error('[MCP] Resource error:', e);
      throw e;
    }
  };
}

/**
 * Gist init for resource READS (#1431): before the first tool call in a
 * gist-configured process the lazily created LOCAL manager would silently
 * serve stale local state. Reads are non-destructive, so degraded init
 * proceeds, and — unlike the tool path — HARD init errors also proceed on
 * local state (stderr-logged): a broken Gist setup must not make the
 * status/config resources unreadable, they are diagnostic surfaces.
 */
async function resourceGistInit(): Promise<void> {
  try {
    await ensureGistInit();
  } catch (e) {
    console.error('[MCP] Resource read proceeding on local state; gist init failed:', e);
  }
  // #1439: reads have the same staleness problem as tool calls — a long-lived
  // process otherwise serves boot-time state forever after any external CLI
  // write (local mode) or remote push (gist mode). A resource read changes
  // nothing, so a failed reload serves cached state. The one exception is
  // state from a newer release (#1951): that must reach the user. So must
  // state that cannot be loaded at all, hence the call outside the guard.
  getStateManager();
  try {
    await reloadExternalState();
  } catch (e) {
    if (e instanceof NewerStateVersionError) throw e;
    console.error('[MCP] Resource read proceeding on cached state; reload failed:', e);
  }
}

/**
 * Registers all OSS Autopilot MCP resources on the given server.
 *
 * Static resources:
 *   - oss://status   — Totals from local state: PR counts, merge rate, pacing
 *   - oss://config   — Current configuration
 *   - oss://prs      — Active (open) PRs from last daily digest
 *   - oss://prs/shelved — Shelved PRs from last daily digest
 *
 * Every JSON payload is fenced by `resourceContent` (#2144); see there.
 *
 * Dynamic resource templates:
 *   - oss://pr/{owner}/{repo}/{number} — Detail for a specific PR
 */
export function registerResources(server: McpServer): void {
  // 1. status — Totals from local state (no GitHub fetch)
  server.registerResource(
    'status',
    'oss://status',
    {
      title: 'Contribution Totals',
      description:
        'Totals from local state: merged and closed PR counts, merge rate, claimed issues, trusted projects, when the last digest was saved, pacing caps, and warnings. No list of PRs and nothing per repo (see oss://prs and oss://prs/shelved for those). No GitHub fetch.',
      mimeType: 'application/json',
    },
    wrapResource(() => runStatus({ offline: true })),
  );

  // 2. config — Current configuration
  server.registerResource(
    'config',
    'oss://config',
    {
      title: 'Configuration',
      description:
        'Current OSS Autopilot configuration including languages, interests, contribution goals, and preferences.',
      mimeType: 'application/json',
    },
    wrapResource(() => runConfig({})),
  );

  // 3. active-prs — Open PRs from the last daily digest
  server.registerResource(
    'active-prs',
    'oss://prs',
    {
      title: 'Active PRs',
      description:
        'All open pull requests from the last daily digest, including CI status, review state, and priority information.',
      mimeType: 'application/json',
    },
    // lastMaintainerComment.body is attacker-controllable; fence it at this
    // agent-facing boundary (#1420) — the persisted digest keeps raw bodies.
    // Titles and branch-ref names are fenced by `resourceContent` (#1455,
    // #2144): the MCP host LLM never sees the agents' injection-awareness
    // blocks that cover the raw titles in the CLI --json envelope.
    // eslint-disable-next-line @typescript-eslint/require-await -- async keeps the Promise-returning contract callers rely on; the body has no await yet
    wrapResource(async () => (getStateManager().getState().lastDigest?.openPRs ?? []).map((pr) => fenceFetchedPR(pr))),
  );

  // 4. shelved-prs — Shelved PRs from the last daily digest
  server.registerResource(
    'shelved-prs',
    'oss://prs/shelved',
    {
      title: 'Shelved PRs',
      description:
        'Pull requests that have been manually shelved, temporarily hidden from daily checks and status reports.',
      mimeType: 'application/json',
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- async keeps the Promise-returning contract callers rely on; the body has no await yet
    wrapResource(async () => getStateManager().getState().lastDigest?.shelvedPRs ?? []),
  );

  // 5. pr-detail — Dynamic template for a specific PR by owner/repo/number
  server.registerResource(
    'pr-detail',
    new ResourceTemplate('oss://pr/{owner}/{repo}/{number}', {
      list: async () => {
        try {
          await resourceGistInit();
          const openPRs = getStateManager().getState().lastDigest?.openPRs ?? [];
          return {
            resources: openPRs.map((pr) => {
              const { owner, repo } = splitRepo(pr.repo);
              return {
                uri: `oss://pr/${owner}/${repo}/${pr.number}`,
                name: `${pr.repo}#${pr.number}`,
                // The listing description reaches the host LLM as metadata —
                // same untrusted-title surface as the resource body (#1455).
                description: fenceTitlesDeep(pr).title,
                mimeType: 'application/json' as const,
              };
            }),
          };
        } catch (e) {
          console.error('[MCP] Failed to list PR resources:', e);
          // Rethrow so the MCP client sees a failed list request rather than
          // an empty list that hides the API / state error (#957).
          throw e;
        }
      },
    }),
    {
      title: 'PR Detail',
      description:
        'Detailed information for a specific pull request, including CI status, review decisions, merge conflicts, and maintainer comments.',
      mimeType: 'application/json',
    },
    async (uri, { owner, repo, number }) => {
      // Validate input before touching state. Any of these throws produces a
      // proper JSON-RPC error response to the MCP client, rather than a 200
      // OK payload with an `{ error: "..." }` body that clients could mistake
      // for valid resource content (#957).
      const prNumber = parseInt(String(number), 10);
      if (Number.isNaN(prNumber)) {
        throw new Error(`Invalid PR number: ${String(number)}`);
      }
      try {
        await resourceGistInit();
        const openPRs = getStateManager().getState().lastDigest?.openPRs ?? [];
        const fullRepo = `${String(owner)}/${String(repo)}`;
        const pr = openPRs.find((p) => p.repo === fullRepo && p.number === prNumber);
        if (!pr) {
          throw new Error(`PR ${fullRepo}#${prNumber} not found in last daily digest`);
        }
        // Same fencing as oss://prs (#1420); title/refs via resourceContent (#1455).
        return resourceContent(uri, fenceFetchedPR(pr));
      } catch (e) {
        console.error('[MCP] PR detail error:', e);
        throw e;
      }
    },
  );

  // 6. repo-guidelines — Per-repo learning guidelines extracted from past
  // PR feedback (#867). Returned as text/markdown so MCP clients can inject
  // the content directly into a context window without re-parsing JSON.
  server.registerResource(
    'repo-guidelines',
    new ResourceTemplate('oss://repo/{owner}/{repo}/guidelines', {
      list: async () => {
        try {
          await resourceGistInit();
          const repos = getStateManager().listGuidelinesRepos();
          return {
            resources: repos.map((fullRepo) => {
              const { owner, repo } = splitRepo(fullRepo);
              return {
                uri: `oss://repo/${owner}/${repo}/guidelines`,
                name: `${fullRepo} guidelines`,
                description: `Per-repo learning guidelines for ${fullRepo}`,
                mimeType: 'text/markdown' as const,
              };
            }),
          };
        } catch (e) {
          console.error('[MCP] Failed to list repo-guidelines resources:', e);
          throw e;
        }
      },
    }),
    {
      title: 'Repo Guidelines',
      description: 'Per-repo learning guidelines extracted from past PR feedback (#867).',
      mimeType: 'text/markdown',
    },
    async (uri, { owner, repo }) => {
      try {
        const fullRepo = `${String(owner)}/${String(repo)}`;
        await resourceGistInit();
        // Same labeled text as the `guidelines-get` tool: provenance note,
        // review status and the stored text inside the untrusted-content
        // fence (#1455, #1929). Stored content stays raw.
        const { agentContent } = await runGuidelinesView({ repo: fullRepo });
        if (!agentContent) {
          throw new Error(`No guidelines stored for ${fullRepo}`);
        }
        return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: agentContent }] };
      } catch (e) {
        console.error('[MCP] repo-guidelines resource error:', e);
        throw e;
      }
    },
  );
}
