/**
 * Loading state must never touch files in the working directory (#2156).
 *
 * A removed migration treated `./data/state.json` as an old autopilot state
 * and deleted it together with everything in `./data/backups`, whatever
 * project they belonged to.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { StateManager } from './state.js';

const t = { root: '' };

beforeEach(() => {
  t.root = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-cwd-data-'));
  vi.stubEnv('HOME', path.join(t.root, 'home'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(t.root, { recursive: true, force: true });
});

it("leaves another project's data/state.json and data/backups alone on a first run", () => {
  const project = path.join(t.root, 'project');
  const stateFile = path.join(project, 'data', 'state.json');
  const dump = path.join(project, 'data', 'backups', 'db-dump.sql');
  fs.mkdirSync(path.dirname(dump), { recursive: true });
  // A valid autopilot state too: the location alone proves nothing.
  const content = JSON.stringify({ version: 4, config: { githubUsername: 'someone-else' } });
  fs.writeFileSync(stateFile, content);
  fs.writeFileSync(dump, 'dump');
  vi.spyOn(process, 'cwd').mockReturnValue(project);

  const manager = new StateManager();

  expect(manager.getState().config.githubUsername).toBe('');
  expect(fs.readFileSync(stateFile, 'utf8')).toBe(content);
  expect(fs.readFileSync(dump, 'utf8')).toBe('dump');
});
