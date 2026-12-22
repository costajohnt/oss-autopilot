/**
 * The repo-language gate (#1909) through the MCP `post` tool: core is real,
 * the user approves the form, and only the network is replaced, so the test
 * sees whether a comment request ever left the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from './server.js';

const ISSUE = 'https://github.com/lang-owner/lang-repo/issues/1';
const README =
  '# Parser\n\nA small parser for configuration files. It reads YAML and TOML and reports errors with line numbers.\n';

const commentPosts: string[] = [];

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

async function fakeGitHub(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method === 'GET' && url.endsWith('/repos/lang-owner/lang-repo/readme')) {
    // eslint-disable-next-line unicorn/prefer-uint8array-base64 -- Uint8Array#toBase64 is not in Node 22, which CI runs
    return json(200, { content: Buffer.from(README).toString('base64') });
  }
  if (method === 'POST' && url.endsWith('/repos/lang-owner/lang-repo/issues/1/comments')) {
    commentPosts.push(typeof init?.body === 'string' ? init.body : '');
    return json(201, { html_url: `${ISSUE}#issuecomment-1` });
  }
  return json(404, { message: 'Not Found' });
}

async function connect(): Promise<Client> {
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'lang-client', version: '0.0.0' }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(
    'elicitation/create',
    async () => ({ action: 'accept', content: { approve: true } }) as never,
  );
  await client.connect(clientTransport);
  open.push(client);
  return client;
}

const open: Client[] = [];

beforeEach(() => {
  commentPosts.length = 0;
  vi.stubEnv('GITHUB_TOKEN', 'ghp_language_gate_test');
  vi.stubGlobal('fetch', vi.fn(fakeGitHub));
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ text: string }>)[0]?.text ?? '';
}

describe('MCP post and the repo-language gate (#1909)', () => {
  it('refuses a Chinese comment to an English repo without sending it', async () => {
    const message = '感谢维护者的耐心审查。我已经按照建议修改了解析器，现在空输入会返回一个空列表。';
    const client = await connect();
    const result = await client.callTool({ name: 'post', arguments: { url: ISSUE, message } });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('language mismatch: lang-owner/lang-repo writes in Latin script');
    expect(commentPosts).toEqual([]);
  });

  it('has no way to waive the check: no such parameter, and a smuggled one is refused', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    for (const name of ['post', 'claim']) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as { properties?: Record<string, unknown> };
      expect(Object.keys(schema.properties ?? {})).not.toContain('allowScriptMismatch');
    }
    const message = '感谢维护者的耐心审查。我已经按照建议修改了解析器，现在空输入会返回一个空列表。';
    const result = await client.callTool({
      name: 'post',
      arguments: { message, url: ISSUE, allowScriptMismatch: true },
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Unrecognized key: "allowScriptMismatch"');
    expect(commentPosts).toEqual([]);
  });

  it('claim refuses a smuggled allowScriptMismatch too', async () => {
    const client = await connect();
    const message = '我想处理这个问题，请把它分配给我。我已经找到了解析器崩溃的原因。';
    const result = await client.callTool({
      name: 'claim',
      arguments: { message, issueUrl: ISSUE, allowScriptMismatch: true },
    });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Unrecognized key: "allowScriptMismatch"');
    expect(commentPosts).toEqual([]);
  });

  it('sends an English comment to the same repo', async () => {
    const message = 'Thanks for the review, the parser now returns an empty list.';
    const client = await connect();
    const result = await client.callTool({ name: 'post', arguments: { url: ISSUE, message } });

    expect(result.isError).toBeFalsy();
    expect(commentPosts).toHaveLength(1);
    expect(commentPosts[0]).toContain('empty list');
  });
});
