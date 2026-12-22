import * as fs from 'node:fs';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { getStatePath } from '@oss-autopilot/core';
import { createServer } from './server.js';

/** All registered tool names (untrack and read removed in v4 — #1133;
 * compliance-score added in #1245). */
const EXPECTED_TOOLS = [
  'daily',
  'status',
  'search',
  'features',
  'vet',
  'vet-list',
  'verify-issue',
  'issue-thread',
  'track',
  'compliance-score',
  'fork-prune',
  'repo-vet',
  'strategy',
  'eval',
  'comments',
  'post',
  'claim',
  'pr-create',
  'config',
  'init',
  'setup',
  'check-setup',
  'startup',
  'dismiss',
  'undismiss',
  'work-claim',
  'work-finish',
  'work-release',
  'work-list',
  'move',
  'state-show',
  'state-sync',
  'state-unlink',
  'guidelines-list',
  'guidelines-get',
  'guidelines-store',
  'guidelines-reset',
  'guidelines-fetch-corpus',
  'policy-get',
] as const;

// The full table (#1936): a new tool has to be classified here before the
// suite passes. `read` tools change nothing; `local` tools write only the
// user's own state (local file or state Gist); `removes` tools drop or
// overwrite stored data; `github` tools write to other people's repositories under the
// user's identity and must go through requireApproval (trust-boundary.ts).
const READ = { readOnlyHint: true };
const LOCAL = { readOnlyHint: false, destructiveHint: false };
const REMOVES = { readOnlyHint: false, destructiveHint: true };
const GITHUB = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
const EXPECTED_ANNOTATIONS: Record<(typeof EXPECTED_TOOLS)[number], Record<string, boolean>> = {
  daily: LOCAL,
  status: READ,
  // search records the issues it showed and the search rotation in state.
  search: LOCAL,
  features: READ,
  vet: LOCAL,
  // prune rewrites the issue list file.
  'vet-list': REMOVES,
  'verify-issue': READ,
  'issue-thread': READ,
  // track is read-only in v2: fetches metadata from GitHub, does not persist (#1001).
  track: READ,
  'compliance-score': READ,
  // fork-prune is the dry run only; it writes the cached count the digest shows.
  'fork-prune': LOCAL,
  'repo-vet': READ,
  strategy: READ,
  eval: READ,
  comments: READ,
  post: GITHUB,
  claim: GITHUB,
  'pr-create': GITHUB,
  config: { readOnlyHint: false, idempotentHint: true },
  init: LOCAL,
  setup: LOCAL,
  'check-setup': READ,
  startup: LOCAL,
  dismiss: LOCAL,
  undismiss: LOCAL,
  'work-claim': LOCAL,
  'work-finish': LOCAL,
  'work-release': REMOVES,
  'work-list': READ,
  move: LOCAL,
  'state-show': READ,
  'state-sync': LOCAL,
  'state-unlink': LOCAL,
  'guidelines-list': READ,
  'guidelines-get': READ,
  // Overwrites the repo's guidelines; asks the user through requireApproval.
  'guidelines-store': REMOVES,
  'guidelines-reset': REMOVES,
  'guidelines-fetch-corpus': LOCAL,
  // Read-only on purpose: `policy set` is CLI-only (#1953).
  'policy-get': READ,
};

describe('MCP tool registrations', () => {
  let client: Client;
  let tools: Array<{
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  }>;

  // Snapshot state.json bytes before any test runs so the regression guard
  // below can prove no test in this file mutated the user's real state file
  // (#1342). Stored as { exists, bytes } so we cover both "fresh install
  // (no state file yet)" and "existing user with config".
  let stateSnapshot: { exists: boolean; bytes: Buffer | null } = { exists: false, bytes: null };

  beforeAll(async () => {
    try {
      const statePath = getStatePath();
      stateSnapshot = fs.existsSync(statePath)
        ? { exists: true, bytes: fs.readFileSync(statePath) }
        : { exists: false, bytes: null };
    } catch {
      // getStatePath() can throw before setup; treat as absent.
      stateSnapshot = { exists: false, bytes: null };
    }

    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);

    client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);

    const result = await client.listTools();
    tools = result.tools;
  });

  afterAll(async () => {
    await client.close();
  });

  it('registers exactly 39 tools', () => {
    expect(tools).toHaveLength(39);
  });

  it('exposes fork-prune as a dry run with no arguments, so nothing over MCP reaches --apply (#1912)', () => {
    const schema = tools.find((t) => t.name === 'fork-prune')?.inputSchema as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual([]);
  });

  it('registers all expected tool names', () => {
    const names = tools.map((t) => t.name).sort();
    const expected = [...EXPECTED_TOOLS].sort();
    expect(names).toEqual(expected);
  });

  it.each(EXPECTED_TOOLS)('tool "%s" has a description', (name) => {
    const tool = tools.find((t) => t.name === name);
    expect(tool).toBeDefined();
    expect(tool!.description).toBeTruthy();
    expect(typeof tool!.description).toBe('string');
    expect(tool!.description!.length).toBeGreaterThan(10);
  });

  it.each(EXPECTED_TOOLS)('tool "%s" has an inputSchema', (name) => {
    const tool = tools.find((t) => t.name === name);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toBeDefined();
    expect(tool!.inputSchema!.type).toBe('object');
  });

  it.each(EXPECTED_TOOLS)('tool "%s" declares that it takes no other arguments (#2184)', (name) => {
    expect(tools.find((t) => t.name === name)?.inputSchema?.additionalProperties).toBe(false);
  });

  it('refuses an unknown argument name instead of dropping it (#2184)', async () => {
    const result = await client.callTool({
      name: 'work-claim',
      arguments: {
        url: 'https://github.com/o/r/issues/1',
        kind: 'implementation',
        session: 's',
        runId: 'r',
        ttl: -1,
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('ttl');
  });

  describe('input schema correctness', () => {
    it('daily has no required properties', () => {
      const tool = tools.find((t) => t.name === 'daily')!;
      const required = (tool.inputSchema as Record<string, unknown>).required;
      expect(required ?? []).toEqual([]);
    });

    it('search has optional maxResults and full (#2147)', () => {
      const tool = tools.find((t) => t.name === 'search')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required ?? []).toEqual([]);
      expect(schema.properties).toHaveProperty('maxResults');
      // The CLI's --full, which /oss-search depends on; without it an agent
      // told to prefer MCP tools gets one rotated strategy per call.
      expect(schema.properties).toHaveProperty('full');
      expect((schema.properties!.full as { type: string }).type).toBe('boolean');
    });

    it('vet requires issueUrl', () => {
      const tool = tools.find((t) => t.name === 'vet')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toContain('issueUrl');
    });

    it('track requires prUrl', () => {
      const tool = tools.find((t) => t.name === 'track')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toContain('prUrl');
    });

    it('move requires prUrl and target', () => {
      const tool = tools.find((t) => t.name === 'move')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toContain('prUrl');
      expect(schema.required).toContain('target');
    });

    it('post requires url and message', () => {
      const tool = tools.find((t) => t.name === 'post')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required).toContain('url');
      expect(schema.required).toContain('message');
    });

    it('status has optional offline flag', () => {
      const tool = tools.find((t) => t.name === 'status')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required ?? []).not.toContain('offline');
      expect(schema.properties).toHaveProperty('offline');
    });

    it('setup has optional reset and set', () => {
      const tool = tools.find((t) => t.name === 'setup')!;
      const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> };
      expect(schema.required ?? []).not.toContain('reset');
      expect(schema.required ?? []).not.toContain('set');
      expect(schema.properties).toHaveProperty('reset');
      expect(schema.properties).toHaveProperty('set');
    });
  });

  describe('annotations', () => {
    it.each(EXPECTED_TOOLS)('tool "%s" carries exactly its classified annotations', (name) => {
      expect(tools.find((t) => t.name === name)?.annotations).toEqual(EXPECTED_ANNOTATIONS[name]);
    });

    it('only the GitHub writers are marked destructive and open-world', () => {
      const writers = tools.filter((t) => t.annotations?.destructiveHint && t.annotations.openWorldHint);
      expect(new Set(writers.map((t) => t.name))).toEqual(new Set(['post', 'claim', 'pr-create']));
    });

    // #1053 — tools that post public content under the user's identity must
    // carry destructiveHint: true so MCP clients flag them for confirmation,
    // and the description must warn the LLM that the action is irreversible.
    it.each(['post', 'claim', 'pr-create'])('destructive tool "%s" has destructiveHint: true', (name) => {
      const tool = tools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect((tool!.annotations as Record<string, unknown>).destructiveHint).toBe(true);
    });

    it.each(['post', 'claim', 'pr-create'])('destructive tool "%s" description warns about irreversibility', (name) => {
      const tool = tools.find((t) => t.name === name);
      expect(tool!.description).toMatch(/irreversible/i);
    });
  });

  // ── #1053 input-schema validation at the tool boundary ────────────────

  describe('URL input validation', () => {
    it('rejects a non-GitHub URL on `post` at the schema layer', async () => {
      // Zod validation failures surface as isError:true results via the MCP
      // SDK's callTool path — not as thrown rejections.
      const result = await client.callTool({
        name: 'post',
        arguments: { url: 'https://example.com/comment', message: 'hi' },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toMatch(/github/i);
    });

    it('rejects a malformed PR URL on `track` at the schema layer', async () => {
      const result = await client.callTool({
        name: 'track',
        arguments: { prUrl: 'not-a-url' },
      });
      expect(result.isError).toBe(true);
    });

    it('rejects an issue URL where the tool expects a PR URL', async () => {
      // `move` requires a PR URL; passing an issue URL should fail schema
      // validation before the tool handler runs.
      const result = await client.callTool({
        name: 'move',
        arguments: { prUrl: 'https://github.com/owner/repo/issues/1', target: 'shelved' },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? '';
      expect(text).toMatch(/pr/i);
    });
  });

  describe('config key enum', () => {
    it('rejects an unknown config key at the schema layer', async () => {
      const result = await client.callTool({
        name: 'config',
        arguments: { key: 'totallyMadeUpKey', value: 'x' },
      });
      expect(result.isError).toBe(true);
    });

    it('accepts a known config key (via registry)', () => {
      // Inspect the registered schema rather than invoking the tool. The
      // earlier version of this test called `client.callTool` with
      // `key: 'username', value: 'alice-dev'` and a comment claiming the
      // runConfig was "mocked" — but it never was, so the call reached the
      // real `runConfig` and wrote `githubUsername: alice-dev` to the user's
      // actual `~/.oss-autopilot/state.json` every time the suite ran (#1342).
      // The intent — "the registry-derived enum admits a known key" — is
      // fully served by reading the published schema.
      const tool = tools.find((t) => t.name === 'config')!;
      const schema = tool.inputSchema as { properties?: { key?: { enum?: string[] } } };
      const allowedKeys = schema.properties?.key?.enum;
      expect(allowedKeys).toBeDefined();
      expect(allowedKeys).toContain('username');
    });
  });

  // Declared last so it runs after every other test in this file. Catches
  // future regressions where a test in this file invokes a tool that ends up
  // mutating the user's real state.json (#1342).
  describe('regression guard', () => {
    it("does not mutate the user's ~/.oss-autopilot/state.json", () => {
      const statePath = getStatePath();
      const stillExists = fs.existsSync(statePath);
      expect(stillExists).toBe(stateSnapshot.exists);
      if (stateSnapshot.exists && stillExists) {
        const after = fs.readFileSync(statePath);
        // eslint-disable-next-line vitest/no-conditional-expect -- byte comparison only applies when the state file existed before the call
        expect(after.equals(stateSnapshot.bytes!)).toBe(true);
      }
    });
  });
});
