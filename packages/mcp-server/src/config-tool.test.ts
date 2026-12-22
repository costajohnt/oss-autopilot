/**
 * The `config` tool against the real core and local state under the test's
 * temp HOME (#1913): every key in its enum is settable, none is "unknown".
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from './server.js';

type ToolCallResult = Awaited<ReturnType<Client['callTool']>>;

function text(result: ToolCallResult): string {
  return (result.content as Array<{ text: string }>)[0].text;
}

describe('config tool (#1913)', () => {
  let client: Client;

  beforeAll(async () => {
    const server = createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
  });

  it('accepts every key in its enum', async () => {
    const { tools } = await client.listTools();
    const keySchema = tools.find((t) => t.name === 'config')?.inputSchema.properties?.key as { enum?: string[] };
    const keys = keySchema.enum ?? [];
    expect(keys).toContain('preferredOrgs');

    for (const key of keys) {
      // persistence=gist would switch this run to Gist mode.
      const value = key === 'persistence' ? 'local' : '1';
      const result = await client.callTool({ name: 'config', arguments: { key, value } });
      expect(text(result), key).not.toContain('Unknown config key');
    }
  });

  it('reads one setting when only key is given, as the schema says (#2201)', async () => {
    await client.callTool({ name: 'config', arguments: { key: 'minStars', value: '42' } });

    const result = await client.callTool({ name: 'config', arguments: { key: 'minStars' } });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toMatchObject({ key: 'minStars', value: 42 });
  });

  it('persists preferredOrgs set as a,b', async () => {
    const set = await client.callTool({ name: 'config', arguments: { key: 'preferredOrgs', value: 'a,b' } });
    expect(set.isError).toBeFalsy();

    const stateFile = path.join(os.homedir(), '.oss-autopilot', 'state.json');
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).config.preferredOrgs).toEqual(['a', 'b']);
  });

  it('fails avoidRepos with only invalid entries and keeps the list (#1887)', async () => {
    await client.callTool({ name: 'config', arguments: { key: 'avoidRepos', value: 'o/r' } });

    const result = await client.callTool({ name: 'config', arguments: { key: 'avoidRepos', value: 'foo' } });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain('avoidRepos was not changed');
    const stateFile = path.join(os.homedir(), '.oss-autopilot', 'state.json');
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).config.avoidRepos).toEqual(['o/r']);
  });
});
