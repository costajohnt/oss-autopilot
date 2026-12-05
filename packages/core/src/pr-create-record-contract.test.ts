/**
 * CI gate (#1911): every `pr-create` (#2085) a prompt file runs is followed, in
 * the same section (before the next markdown heading), by `work release ...
 * --pr`, which records the new PR so the pacing caps count it before the next
 * `daily` run. Creates in one section are alternatives (ready or draft) and
 * share the recording call after them; a create in another section needs its
 * own.
 *
 * Limit: a text scan. It sees a command line that starts with
 * `node .../cli.bundle.cjs pr-create` or `gh pr create` (as in a fenced block). It does not see `gh pr new`, an API
 * call that opens a PR, or a command built in a variable.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROMPT_DIRS = ['commands', 'workflows', 'agents', 'skills'];

const PR_CREATE = /^\s*(?:gh pr create|node \S*cli\.bundle\.cjs"? pr-create)\b/;
const RECORD = /\bwork release\b[^\n]*--pr\b/;
const HEADING = /^#{1,6} /;

function listMarkdown(dir: string): string[] {
  return fs
    .readdirSync(path.join(REPO_ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.md'))
    .map((name) => path.posix.join(dir, name.split(path.sep).join('/')));
}

/** The `gh pr create` command lines in `text` with no recording call after them. */
function unrecordedCreates(text: string): string[] {
  const lines = text.split('\n');
  return lines.filter((line, i) => {
    if (!PR_CREATE.test(line)) return false;
    const rest = lines.slice(i + 1);
    const sectionEnd = rest.findIndex((later) => HEADING.test(later));
    const section = sectionEnd === -1 ? rest : rest.slice(0, sectionEnd);
    return section.every((later) => !RECORD.test(later));
  });
}

const PROMPT_FILES = PROMPT_DIRS.flatMap((dir) => listMarkdown(dir));

describe('a PR the prompt layer opens is recorded for the pacing caps (#1911)', () => {
  it('finds the create commands it guards', () => {
    const creating = PROMPT_FILES.filter((file) =>
      fs
        .readFileSync(path.join(REPO_ROOT, file), 'utf8')
        .split('\n')
        .some((line) => PR_CREATE.test(line)),
    );
    expect(creating).toContain('workflows/draft-first-workflow.md');
  });

  it('flags a create with no recording call after it', () => {
    const old = [
      'gh pr create --title "$(cat x)" --body-file y',
      'node cli.bundle.cjs work release "{issueContext.url}" --json',
    ].join('\n');
    expect(unrecordedCreates(old)).toHaveLength(1);
    const fixed = 'node cli.bundle.cjs work release "<issue-url>" --pr "<pr-url>" --json';
    expect(unrecordedCreates(`${old}\n${fixed}`)).toEqual([]);
    // A second create in an earlier section is not covered by the record in a later one.
    const twoSections = `### 5. Other\ngh pr create --fill\n### 6. Create\n${old}\n${fixed}`;
    expect(unrecordedCreates(twoSections)).toEqual(['gh pr create --fill']);
  });

  it('every prompt file that creates a PR records it afterwards', () => {
    const missing = PROMPT_FILES.flatMap((file) =>
      unrecordedCreates(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')).map((line) => `${file}: ${line.trim()}`),
    );
    expect(missing).toEqual([]);
  });
});
