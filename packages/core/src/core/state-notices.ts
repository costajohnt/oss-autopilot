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

function appendNotice(message: string): void {
  const file = noticesPath();
  if (readNotices(file).some((n) => eventOf(n.message) === eventOf(message))) return;
  fs.mkdirSync(resolveDataDir(), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify({ message, at: Date.now() })}\n`, { mode: 0o600 });
}

/** Log `message` and keep it for the user. Never throws: it runs while state loads. */
export function recordStateNotice(message: string): void {
  warn(MODULE, message);
  try {
    appendNotice(message);
  } catch (err) {
    warn(MODULE, `Could not keep the notice for the next command: ${errorMessage(err)}`);
  }
}

function messagesOf(notices: Notice[]): string[] {
  const recent = notices.filter((n) => n.at > Date.now() - MAX_AGE_MS).map((n) => n.message);
  const omitted = recent.length - MAX_NOTICES;
  const shown = recent.slice(-MAX_NOTICES);
  return omitted > 0 ? [`${omitted} earlier notice(s) omitted; they are in the log output.`, ...shown] : shown;
}

/** The waiting notices, oldest first, left in place. Never throws: output must not fail over a notice. */
export function peekStateNotices(): string[] {
  try {
    return messagesOf(readNotices(noticesPath()));
  } catch (err) {
    warn(MODULE, `Could not read the waiting state notices: ${errorMessage(err)}`);
    return [];
  }
}

/** {@link peekStateNotices}, and remove them: only for output that is shown to the user. */
export function takeStateNotices(): string[] {
  const messages = peekStateNotices();
  if (messages.length === 0) return [];
  try {
    fs.rmSync(noticesPath());
  } catch (err) {
    warn(MODULE, `Could not clear the state notices; they are shown again: ${errorMessage(err)}`);
  }
  return messages;
}
