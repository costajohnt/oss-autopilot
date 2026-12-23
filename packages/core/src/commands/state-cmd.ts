/**
 * State persistence management commands.
 * Provides --show, --sync, and --unlink subcommands for the Gist persistence layer.
 */

import * as fs from 'node:fs';
import { getStateManager, resetStateManager } from '../core/state.js';
import { atomicWriteFileSync } from '../core/state-persistence.js';
import { ConfigurationError, errorMessage } from '../core/errors.js';
import { mergeLocalChoices } from '../core/gist-adoption.js';
import { readUnsyncedState, setAsideUnsyncedState } from '../core/state-copies.js';
import { getStatePath, getGistIdPath, getStateCachePath } from '../core/paths.js';
import { parseGitHubUrl } from '../core/urls.js';
import { warn } from '../core/logger.js';

const MODULE = 'state-cmd';

export interface InvalidUrlEntry {
  kind: 'merged' | 'closed';
  url: string;
  title: string;
}

export interface StateShowOutput {
  persistence: 'local' | 'gist';
  /** The stored mode, present only when it is one a newer release added (#2005); `persistence` is then `local`. */
  storedPersistence?: string;
  gistId: string | null;
  gistDegraded: boolean;
  lastRunAt: string | undefined;
  /** Present only when validate=true. Existing entries with unparseable URLs. */
  invalidEntries?: InvalidUrlEntry[];
}

export interface StateSyncOutput {
  pushed: boolean;
  gistId: string | null;
}

export interface StateUnlinkOutput {
  unlinked: boolean;
  localStatePath: string;
  previousGistId: string | null;
  /** Set when the last sync did not complete (why, and which copy was exported) or something was left out of the export. */
  warning?: string;
}

// eslint-disable-next-line @typescript-eslint/require-await -- async keeps the Promise-returning contract callers rely on; the body has no await yet
export async function runStateShow(options: { validate?: boolean } = {}): Promise<StateShowOutput> {
  const sm = getStateManager();
  const state = sm.getState();
  const stored = state.config.persistence;
  const output: StateShowOutput = {
    // An unknown mode a newer release wrote runs as local (#2005).
    persistence: stored === 'gist' ? 'gist' : 'local',
    ...(stored && stored !== 'local' && stored !== 'gist' && { storedPersistence: stored }),
    gistId: state.gistId ?? null,
    gistDegraded: sm.isGistDegraded(),
    lastRunAt: state.lastRunAt,
  };
  if (options.validate) {
    output.invalidEntries = collectInvalidUrlEntries(sm);
  }
  return output;
}

function collectInvalidUrlEntries(sm: ReturnType<typeof getStateManager>): InvalidUrlEntry[] {
  const invalid: InvalidUrlEntry[] = [];
  for (const pr of sm.getMergedPRs()) {
    if (parseGitHubUrl(pr.url) === null) {
      invalid.push({ kind: 'merged', url: pr.url, title: pr.title });
    }
  }
  for (const pr of sm.getClosedPRs()) {
    if (parseGitHubUrl(pr.url) === null) {
      invalid.push({ kind: 'closed', url: pr.url, title: pr.title });
    }
  }
  return invalid;
}

export async function runStateSync(): Promise<StateSyncOutput> {
  const sm = getStateManager();
  if (!sm.isGistMode()) {
    // `state` runs without a token (#2157), so "nothing to sync" has to be told apart from "could not sync".
    if (sm.getState().config.persistence === 'gist') {
      throw new ConfigurationError(
        'Gist sync is on, but this run could not use the Gist, so nothing was pushed. ' +
          'Check that a GitHub token with the gist scope is available, then retry.',
      );
    }
    return { pushed: false, gistId: null };
  }
  // Always compared with the Gist: the user asked whether it can be reached.
  const pushed = await sm.checkpoint({ canSkip: false });
  if (!pushed) {
    throw new Error('Failed to push state to Gist after retry. Check network connectivity and token permissions.');
  }
  return { pushed: true, gistId: sm.getState().gistId ?? null };
}

/** Why the last sync did not complete; null when the state held is the Gist's. */
function staleReasonOf(sm: ReturnType<typeof getStateManager>): string | null {
  const staleness = sm.getStateStaleness();
  if (staleness !== null) return staleness.reason;
  return sm.isGistDegraded() ? 'the Gist could not be read' : null;
}

/** What the export may lack; empty when nothing. */
function exportWarning(staleReason: string | null, savedAt: string, keptPath: string | null): string {
  const parts: string[] = [];
  if (staleReason !== null) {
    parts.push(
      `The last Gist sync did not complete (${staleReason}). The exported copy was saved at ${savedAt}; changes ` +
        'other machines made since are only in the Gist, which this command does not delete.',
    );
  }
  if (keptPath !== null) {
    parts.push(
      'This machine had changes that were not synced. Its exclusions, bans, dismissals and shelves are in the export; ' +
        `anything else is only in the copy kept at ${keptPath}.`,
    );
  }
  return parts.join(' ');
}

export async function runStateUnlink(): Promise<StateUnlinkOutput> {
  const sm = getStateManager();
  const state = sm.getState();
  const previousGistId = state.gistId ?? null;
  const statePath = getStatePath();

  // Refresh from Gist to get the latest state before unlinking
  if (sm.isGistMode()) {
    await sm.refreshFromGist();
  }

  // The state held here is blank, so exporting it would end Gist mode with
  // empty settings and forget the Gist that still has the real ones (#2157).
  if (sm.isMissingLocalCopy() || (previousGistId !== null && sm.getLoadRecovery()?.source === 'fresh')) {
    throw new ConfigurationError(
      'Refusing to unlink: the Gist cannot be read right now and this machine has no readable copy of its state ' +
        '(state-cache.json), so there is nothing to switch to. Nothing was changed. Retry once the Gist is reachable. ' +
        'To start over with empty state instead, delete the gist-id and state-cache.json files in ~/.oss-autopilot.',
    );
  }

  const staleReason = staleReasonOf(sm);

  // What this machine saved offline and could not sync is not in the state held
  // here when the Gist's copy replaced it, e.g. on a conflict with another machine.
  const unsynced = readUnsyncedState();
  const exported = unsynced ? mergeLocalChoices(sm.getState(), unsynced).state : sm.getState();

  // Write current state to local state.json with persistence set to local
  const localState = JSON.parse(JSON.stringify(exported));
  delete localState.gistId;
  localState.config.persistence = 'local';
  atomicWriteFileSync(statePath, JSON.stringify(localState, null, 2), 0o600);

  // Remove the gist-id file so future startups don't try to use the Gist
  const gistIdPath = getGistIdPath();
  try {
    if (fs.existsSync(gistIdPath)) {
      fs.unlinkSync(gistIdPath);
    }
  } catch (err) {
    warn(MODULE, `Failed to remove gist-id file: ${err}`);
  }

  // The export has its choices; left in place, a later re-link would merge them again.
  const keptPath = setAsideUnsyncedState(unsynced?.lastRunAt);

  // Out of the way, not deleted: a cache left in place marks this as a Gist machine.
  const cachePath = getStateCachePath();
  try {
    if (fs.existsSync(cachePath)) fs.renameSync(cachePath, `${cachePath}.unlinked`);
  } catch (err) {
    warn(MODULE, `Failed to move the Gist state cache aside: ${errorMessage(err)}`);
  }

  // Do NOT delete the remote Gist — the user may want it as a backup

  // Reset the singleton so subsequent calls in this process use local mode
  resetStateManager();

  const warning = exportWarning(staleReason, exported.lastRunAt, keptPath);

  return {
    unlinked: true,
    localStatePath: statePath,
    previousGistId,
    ...(warning && { warning }),
  };
}
