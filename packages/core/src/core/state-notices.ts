/**
 * Things that happened to the user's state that they must hear about (#2183,
 * #2158, #2157): settings recovered from a backup or reset, a deleted Gist
 * created again, local choices merged into a Gist.
 *
 * The command where it happens is often one whose output nobody reads, and by
 * the next command the file is fine again. So notices wait in
 * `state-notices.jsonl`: every JSON or MCP result carries them, and `startup`,
 * whose reader shows them to the user, clears them.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from './errors.js';
import { debug, warn } from './logger.js';
import { resolveDataDir } from './paths.js';

const MODULE = 'state-notices';

/** Notices returned at once; the rest are counted. */
const MAX_NOTICES = 5;
/** Nobody ran `startup` for this long: stop repeating the notice in every result. */
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

interface Notice {
  at: number;
  message: string;
  /** The user's settings were lost: a state that looks new belongs to an existing user. */
  isReset?: boolean;
}

function noticesPath(): string {
  return path.join(resolveDataDir(), 'state-notices.jsonl');
}

function isNotice(value: Partial<Notice> | null): value is Notice {
  return typeof value?.at === 'number' && typeof value.message === 'string';
}

function parseNotice(line: string): Notice[] {
  try {
    const parsed = JSON.parse(line) as Partial<Notice> | null;
    return [parsed].filter((value) => isNotice(value));
  } catch (err) {
    debug(MODULE, 'Skipping an unreadable notice line', err);
    return [];
  }
}

function readNotices(file: string): Notice[] {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  return lines.filter(Boolean).flatMap((line) => parseNotice(line));
}

/** The message without the time stamp of a kept copy: a file damaged on every run is one event, not many. */
function eventOf(message: string): string {
  return message.replaceAll(/\.rejected-\d+/g, '');
}

function isRecent(notice: Notice): boolean {
  return notice.at > Date.now() - MAX_AGE_MS;
}

function append(notices: Notice[]): void {
  if (notices.length === 0) return;
  fs.mkdirSync(resolveDataDir(), { recursive: true, mode: 0o700 });
  const lines = notices.map((notice) => `${JSON.stringify(notice)}\n`);
  fs.appendFileSync(noticesPath(), lines.join(''), { mode: 0o600 });
}

/**
 * Take the recent notices out of the file and put back those `keep` returns.
 * The file is moved away before it is read, so a notice another process adds
 * meanwhile starts a new file instead of being deleted unread.
 */
function takeOut(keep: (recent: Notice[]) => Notice[]): Notice[] {
  const taken = `${noticesPath()}.${process.pid}.taken`;
  fs.renameSync(noticesPath(), taken);
  let recent: Notice[];
  try {
    recent = readNotices(taken).filter((notice) => isRecent(notice));
    append(keep(recent));
  } catch (err) {
    fs.renameSync(taken, noticesPath());
    throw err;
  }
  fs.rmSync(taken);
  return recent;
}

function addNotice(notice: Notice): void {
  const stored = readNotices(noticesPath());
  const recent = stored.filter((n) => isRecent(n));
  if (recent.some((n) => eventOf(n.message) === eventOf(notice.message))) return;
  append([notice]);
  // Last: a failure to drop the expired ones must not cost the new one.
  if (recent.length < stored.length) takeOut((kept) => kept);
}

/**
 * Log `message` and keep it for the user. `isReset` marks the loss of the
 * user's settings, see {@link hasResetNotice}. Never throws: it runs while
 * state loads.
 */
export function recordStateNotice(message: string, options: { isReset?: boolean } = {}): void {
  warn(MODULE, message);
  const notice: Notice = { message, at: Date.now(), ...(options.isReset && { isReset: true }) };
  try {
    addNotice(notice);
  } catch (err) {
    warn(MODULE, `Could not keep the notice for the next command: ${errorMessage(err)}`);
  }
}

function messagesOf(recent: Notice[]): string[] {
  const omitted = recent.length - MAX_NOTICES;
  const shown = recent.slice(-MAX_NOTICES).map((n) => n.message);
  return omitted > 0 ? [`${omitted} earlier notice(s) omitted; a later \`startup\` shows them.`, ...shown] : shown;
}

/** The waiting notices. Never throws: output must not fail over a notice. */
function waitingNotices(): Notice[] {
  try {
    return readNotices(noticesPath()).filter((notice) => isRecent(notice));
  } catch (err) {
    warn(MODULE, `Could not read the waiting state notices: ${errorMessage(err)}`);
    return [];
  }
}

/** The waiting notices, oldest first, left in place. */
export function peekStateNotices(): string[] {
  return messagesOf(waitingNotices());
}

/** Whether the user has yet to be told that their settings were lost. */
export function hasResetNotice(): boolean {
  return waitingNotices().some((notice) => notice.isReset === true);
}

/** {@link peekStateNotices}, and remove those returned: only for output that is shown to the user. */
export function takeStateNotices(): string[] {
  if (waitingNotices().length === 0) return [];
  try {
    return messagesOf(takeOut((recent) => recent.slice(0, -MAX_NOTICES)));
  } catch (err) {
    warn(MODULE, `Could not clear the state notices; they are shown again: ${errorMessage(err)}`);
    return peekStateNotices();
  }
}
