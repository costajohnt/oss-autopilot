/**
 * An in-memory Gist API and a throwaway data directory, for tests that follow
 * a machine's state files across several "processes" (resetStateManager
 * between them) and across a Gist other machines write to.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { GIST_DESCRIPTION, STATE_FILE_NAME } from '../core/gist-state-store.js';
import { createFreshState } from '../core/state-persistence.js';
import type { AgentState } from '../core/types.js';

type Files = Record<string, { content: string }>;

export class FakeGists {
  private created = 0;
  readonly gists = new Map<string, Record<string, string>>();
  /** Every call as `<method>`, in order. */
  readonly calls: string[] = [];
  /** Throw this from every call (e.g. a 403), or from the methods named in `failOnly`. */
  failure: Error | null = null;
  failOnly: string[] | null = null;
  /** Runs once right before the next `get`: what another machine does in the meantime. */
  beforeNextGet: (() => void) | null = null;
  /** Runs once right before the next `update` is stored: another machine's write between our read and our write. */
  beforeNextUpdate: (() => void) | null = null;
  /** Store the next `update`, then lose its reply. `afterwards` runs once it is stored. */
  loseNextReply: { afterwards?: () => void } | null = null;
  /** Every version of a Gist, oldest first. */
  private readonly versions = new Map<string, Array<{ version: string; files: Record<string, string> }>>();

  readonly octokit = {
    gists: {
      get: ({ gist_id: id }: { gist_id: string }) => {
        const hook = this.beforeNextGet;
        this.beforeNextGet = null;
        hook?.();
        return this.answer('get', () => this.response(id));
      },
      list: () =>
        this.answer('list', () => ({
          data: Array.from(this.gists.keys(), (id) => ({
            id,
            description: GIST_DESCRIPTION,
            public: false,
            created_at: '2026-01-01T00:00:00Z',
          })),
        })),
      create: ({ files }: { files: Files }) =>
        this.answer('create', () => {
          this.created++;
          const id = `created-${this.created}`;
          this.gists.set(id, {});
          this.write(id, files);
          return this.response(id);
        }),
      update: ({ files, gist_id: id }: { files: Files; gist_id: string }) =>
        this.answer('update', () => {
          const hook = this.beforeNextUpdate;
          this.beforeNextUpdate = null;
          hook?.();
          this.write(id, files);
          const reply = this.response(id);
          if (this.loseNextReply === null) return reply;
          const { afterwards } = this.loseNextReply;
          this.loseNextReply = null;
          afterwards?.();
          throw Object.assign(new Error('Bad Gateway'), { status: 502 });
        }),
      getRevision: ({ sha, gist_id: id }: { gist_id: string; sha: string }) =>
        this.answer('getRevision', () => {
          const found = this.versions.get(id)?.find((entry) => entry.version === sha);
          if (!found) throw Object.assign(new Error('Not Found'), { status: 404 });
          return this.response(id, found.files);
        }),
    },
  };

  /** Put `state` in Gist `id`, as another machine's push would. */
  setState(id: string, state: AgentState): void {
    this.write(id, { [STATE_FILE_NAME]: { content: JSON.stringify(state) } });
  }

  state(id: string): AgentState {
    return JSON.parse(this.gists.get(id)?.[STATE_FILE_NAME] ?? 'null') as AgentState;
  }

  private write(id: string, files: Files): void {
    const current = { ...this.gists.get(id) };
    for (const [name, { content }] of Object.entries(files)) current[name] = content;
    const versions = this.versions.get(id) ?? [];
    // GitHub makes no new version when nothing changed.
    if (JSON.stringify(versions.at(-1)?.files) !== JSON.stringify(current)) {
      versions.push({ version: `${id}-v${versions.length + 1}`, files: current });
    }
    this.versions.set(id, versions);
    this.gists.set(id, current);
  }

  private response(id: string, files = this.gists.get(id)) {
    if (!files) throw Object.assign(new Error('Not Found'), { status: 404 });
    const entries = Object.entries(files).map(([filename, content]) => [filename, { filename, content }]);
    const history = (this.versions.get(id) ?? []).map(({ version }) => ({ version })).toReversed();
    return { data: { id, history, description: GIST_DESCRIPTION, files: Object.fromEntries(entries) } };
  }

  private async answer<T>(method: string, respond: () => T): Promise<T> {
    this.calls.push(method);
    await Promise.resolve();
    if (this.failure && (this.failOnly === null || this.failOnly.includes(method))) throw this.failure;
    return respond();
  }
}

/** A temp HOME with an empty `~/.oss-autopilot`. Point `$HOME` at `home`; call `remove` afterwards. */
export class TempMachine {
  readonly home = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-machine-'));
  readonly dataDir = path.join(this.home, '.oss-autopilot');

  constructor() {
    fs.mkdirSync(this.dataDir);
  }

  file(name: string): string {
    return path.join(this.dataDir, name);
  }

  has(name: string): boolean {
    return fs.existsSync(this.file(name));
  }

  write(name: string, content: unknown): void {
    fs.writeFileSync(this.file(name), typeof content === 'string' ? content : JSON.stringify(content));
  }

  read(name: string): string {
    return fs.readFileSync(this.file(name), 'utf8');
  }

  readState(name: string): AgentState {
    return JSON.parse(this.read(name)) as AgentState;
  }

  remove(): void {
    fs.rmSync(this.home, { recursive: true, force: true });
  }
}

/** A set-up user's state, saved at `lastRunAt`. */
export function userState(lastRunAt: string, config: Partial<AgentState['config']> = {}): AgentState {
  const state = createFreshState();
  return {
    ...state,
    lastRunAt,
    config: { ...state.config, githubUsername: 'me', setupComplete: true, persistence: 'gist', ...config },
  };
}
