/**
 * Tests for formatter-detection module (#703)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  detectFormatters,
  diagnoseCIFormatterFailure,
  getPreferredFormatter,
  type FormatterDetectionResult,
} from './formatter-detection.js';
import * as fs from 'node:fs';

vi.mock('node:fs');

const mockedFs = vi.mocked(fs);

/** Helper: set up which files "exist" in the mock filesystem */
function mockFileSystem(files: Record<string, string | true>): void {
  mockedFs.existsSync.mockImplementation((filePath) => {
    const p = typeof filePath === 'string' ? filePath : filePath.toString();
    // The repo root directory always exists
    if (p === '/repo') return true;
    // Check if any mocked file matches this path
    for (const key of Object.keys(files)) {
      if (p.endsWith(key) || p === key) return true;
    }
    return false;
  });

  mockedFs.statSync.mockReturnValue({ isDirectory: () => true } as fs.Stats);

  mockedFs.readFileSync.mockImplementation((filePath, _encoding) => {
    const p = typeof filePath === 'string' ? filePath : filePath.toString();
    for (const [key, value] of Object.entries(files)) {
      if ((p.endsWith(key) || p === key) && typeof value === 'string') {
        return value;
      }
    }
    throw new Error(`ENOENT: no such file: ${p}`);
  });
}

const CI_WORKFLOW = '.github/workflows/ci.yml';

/** {@link mockFileSystem} plus one workflow file with these steps. */
function mockWorkflow(steps: string, files: Record<string, string> = {}): void {
  mockFileSystem({ ...files, '.github/workflows': true, [CI_WORKFLOW]: steps });
  mockedFs.readdirSync.mockReturnValue(['ci.yml', 'README.md'] as never);
}

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('detectFormatters', () => {
  it('should throw for nonexistent repoPath', () => {
    mockedFs.existsSync.mockReturnValue(false);

    expect(() => detectFormatters('/nonexistent')).toThrow('does not exist or is not a directory');
  });

  it('should return empty result for empty directory', () => {
    // First call (repoPath validation) returns true, rest return false
    mockedFs.existsSync.mockImplementation((p) => {
      return typeof p === 'string' && p === '/repo';
    });
    mockedFs.statSync.mockReturnValue({ isDirectory: () => true } as fs.Stats);
    mockedFs.readFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    const result = detectFormatters('/repo');
    expect(result.formatters).toEqual([]);
    expect(result.packageJsonScripts).toEqual([]);
    expect(result.repoPath).toBe('/repo');
  });

  it('should detect biome from biome.json', () => {
    mockFileSystem({ 'biome.json': '{}' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'biome',
      configPath: 'biome.json',
      supportsFileArgs: true,
    });
  });

  it('should detect biome from biome.jsonc', () => {
    mockFileSystem({ 'biome.jsonc': '{}' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0].name).toBe('biome');
    expect(result.formatters[0].configPath).toBe('biome.jsonc');
  });

  it('should detect prettier from .prettierrc', () => {
    mockFileSystem({ '.prettierrc': '{}' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'prettier',
      configPath: '.prettierrc',
      supportsFileArgs: true,
    });
  });

  it('should detect prettier from .prettierrc.yml', () => {
    mockFileSystem({ '.prettierrc.yml': 'semi: false' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0].name).toBe('prettier');
    expect(result.formatters[0].configPath).toBe('.prettierrc.yml');
  });

  it('should detect prettier via devDependencies when no config file exists', () => {
    mockFileSystem({
      'package.json': JSON.stringify({
        devDependencies: { prettier: '^3.0.0' },
      }),
    });

    const result = detectFormatters('/repo');
    const prettier = result.formatters.find((f) => f.name === 'prettier');
    expect(prettier).toBeDefined();
    expect(prettier!.configPath).toBe('package.json');
  });

  it('should detect eslint from eslint.config.js', () => {
    mockFileSystem({ 'eslint.config.js': 'export default {}' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'eslint',
      configPath: 'eslint.config.js',
    });
  });

  it('should detect eslint from .eslintrc.json', () => {
    mockFileSystem({ '.eslintrc.json': '{}' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0].name).toBe('eslint');
  });

  it('should detect rustfmt from Cargo.toml', () => {
    mockFileSystem({ 'Cargo.toml': '[package]\nname = "my-crate"' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'rustfmt',
      configPath: 'Cargo.toml',
      supportsFileArgs: false,
    });
  });
});

describe('detectFormatters: ruff, black and oxfmt', () => {
  describe('ruff format needs a sign that it is used (#2195)', () => {
    it.each([
      ['[tool.ruff] in pyproject.toml', { 'pyproject.toml': '[tool.ruff]\nline-length = 88' }],
      ['[tool.ruff.lint] in pyproject.toml', { 'pyproject.toml': '[tool.ruff.lint]\nselect = ["E"]' }],
      ['ruff.toml with lint settings', { 'ruff.toml': 'line-length = 88\n[lint]\nselect = ["E"]' }],
      ['a commented-out format table', { 'pyproject.toml': '[tool.ruff]\n# [tool.ruff.format]' }],
      ['the ruff lint hook', { '.pre-commit-config.yaml': 'hooks:\n  - id: ruff\n  # - id: ruff-format' }],
    ])('suggests nothing for %s', (_name, files) => {
      mockFileSystem(files);
      expect(detectFormatters('/repo').formatters).toEqual([]);
    });

    it.each([
      ['pyproject.toml', '[tool.ruff.format]\nquote-style = "single"'],
      ['ruff.toml', '[format]\nquote-style = "single"'],
      ['.ruff.toml', '[format]  # house style\nquote-style = "single"'],
      ['.pre-commit-config.yaml', 'repos:\n  - hooks:\n      - id: ruff\n      - id: ruff-format\n'],
    ])('detects it from %s', (configPath, content) => {
      mockFileSystem({ [configPath]: content });
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath }]);
    });

    it.each([
      ['a command', '- run: uvx ruff format --check .'],
      ['the action', '- uses: astral-sh/ruff-action@v3\n  with:\n    version: latest\n    args: "format --check"'],
    ])('detects it from %s in a CI step', (_name, steps) => {
      mockWorkflow(steps, { 'pyproject.toml': '[tool.ruff]\nline-length = 88' });
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath: CI_WORKFLOW }]);
    });

    it.each([
      ['a lint step', '- run: ruff check .'],
      ['a commented-out step', '# - run: ruff format --check .'],
      [
        'another step that takes args',
        '- uses: astral-sh/ruff-action@v3\n- uses: other/tool@v1\n  with:\n    args: format',
      ],
    ])('suggests nothing for %s', (_name, steps) => {
      mockWorkflow(steps);
      expect(detectFormatters('/repo').formatters).toEqual([]);
    });

    const BLACK_TABLE = { 'pyproject.toml': '[tool.black]\nline-length = 88' };
    const HOOKS = '.pre-commit-config.yaml';

    it.each([
      ['its hook', '- id: ruff\n- id: black'],
      ['its hook beside a ruff-format hook', '- id: ruff-format\n- id: black'],
      ['its hook, indented by sample-config', '-   repo: x\n    hooks:\n    -   id: black'],
      ['a local hook', '- id: our-style\n  entry: uv run black\n  language: system'],
    ])('prefers black when pre-commit runs it: %s', (_name, hooks) => {
      mockFileSystem({ [HOOKS]: hooks, 'pyproject.toml': '[tool.ruff.format]' });
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'black', configPath: HOOKS }]);
    });

    it.each([
      ['its table', { 'pyproject.toml': '[tool.ruff.format]\n[tool.black]' }, 'pyproject.toml'],
      ['its hook', { ...BLACK_TABLE, [HOOKS]: '- id: ruff-format' }, HOOKS],
      ['its hook, indented by sample-config', { ...BLACK_TABLE, [HOOKS]: '    -   id: ruff-format' }, HOOKS],
      [
        'a local hook',
        { ...BLACK_TABLE, [HOOKS]: '- id: local-ruff-format\n  entry: uv run ruff format\n  language: system' },
        HOOKS,
      ],
    ])('prefers ruff over a leftover [tool.black] table: %s (#2216)', (_name, files, configPath) => {
      mockFileSystem(files);
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath }]);
    });

    it('prefers a ruff format CI step over a leftover [tool.black] table (#2216)', () => {
      mockWorkflow('- run: ruff format --check .', BLACK_TABLE);
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath: CI_WORKFLOW }]);
    });

    it.each([
      'black mypkg tests',
      'black -l 100 .',
      'uv run --frozen black src',
      'pip install -e . && black --check .',
    ])('prefers black when CI runs "%s"', (command) => {
      mockWorkflow(`- run: ${command}`, { 'pyproject.toml': '[tool.black]\n[tool.ruff.format]' });
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'black', configPath: CI_WORKFLOW }]);
    });

    it.each([
      ['a hook that searches for the word', { [HOOKS]: '- id: x\n  entry: grep -r black' }],
      ['a script named after it', { [HOOKS]: '- id: x\n  entry: python tools/no-black' }],
      [
        'installing it',
        { '.github/workflows': true as const, [CI_WORKFLOW]: '- name: Install black\n  run: pip install black ruff' },
      ],
      ['asking its version', { '.github/workflows': true as const, [CI_WORKFLOW]: '- run: black --version' }],
    ])('does not read %s as running black', (_name, files) => {
      mockFileSystem({ ...files, 'pyproject.toml': '[tool.ruff.format]' });
      mockedFs.readdirSync.mockReturnValue(['ci.yml'] as never);
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath: 'pyproject.toml' }]);
    });

    it('keeps [tool.black] when ruff only lints', () => {
      mockFileSystem({ ...BLACK_TABLE, [HOOKS]: '- id: ruff\n- id: blacken-docs' });
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'black', configPath: 'pyproject.toml' }]);
    });

    it('finds ruff format in a format script (#2216)', () => {
      const script = 'scripts/format_backend.sh';
      mockFileSystem({ '/repo/scripts': true, [script]: 'python -m ruff format src' });
      mockedFs.readdirSync.mockReturnValue(['format_backend.sh', 'release.sh'] as never);
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath: script }]);
    });

    it.each([
      ['a shell command', 'exec ruff format "$@"'],
      ['a list of arguments', 'linter_config.external_linter("ruff format", ["ruff", "format", "--quiet"])'],
    ])(
      'finds ruff format in a lint script under tools/, over a leftover [tool.black] table: %s (#2216)',
      (_n, text) => {
        mockFileSystem({ ...BLACK_TABLE, '/repo/tools': true, 'tools/lint': text });
        mockedFs.readdirSync.mockReturnValue(['lint', 'release'] as never);
        expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath: 'tools/lint' }]);
      },
    );

    it.each(['darker --formatter=ruff .', 'darker -r HEAD~1 --formatter ruff src'])(
      'reads "%s" as ruff format, over a leftover [tool.black] table (#2216)',
      (command) => {
        mockWorkflow(`- run: ${command}`, BLACK_TABLE);
        expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'ruff', configPath: CI_WORKFLOW }]);
      },
    );

    it('keeps [tool.black] when darker runs its default formatter or tools/lint only lints with ruff', () => {
      mockWorkflow('- run: darker --check .', BLACK_TABLE);
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'black', configPath: 'pyproject.toml' }]);
      mockFileSystem({ ...BLACK_TABLE, '/repo/tools': true, 'tools/lint': '["ruff", "check"]' });
      mockedFs.readdirSync.mockReturnValue(['lint'] as never);
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'black', configPath: 'pyproject.toml' }]);
    });

    it('detects black from a CI step', () => {
      mockWorkflow('- run: black --check src', { 'pyproject.toml': '[tool.ruff]' });
      expect(detectFormatters('/repo').formatters).toMatchObject([{ name: 'black', configPath: CI_WORKFLOW }]);
    });

    it('carries on when the workflow directory cannot be listed', () => {
      mockWorkflow('- run: ruff format .');
      mockedFs.readdirSync.mockImplementation(() => {
        throw new Error('EACCES');
      });
      expect(detectFormatters('/repo').formatters).toEqual([]);
    });
  });

  it.each(['.oxfmtrc.json', '.oxfmtrc.jsonc', 'oxfmt.config.ts'])(
    'should detect oxfmt from %s (#2195)',
    (configPath) => {
      mockFileSystem({ [configPath]: '{}' });
      expect(detectFormatters('/repo').formatters).toMatchObject([
        { configPath, name: 'oxfmt', fixCommand: 'npx oxfmt .', checkCommand: 'npx oxfmt --check .' },
      ]);
    },
  );

  it('should put oxfmt from devDependencies ahead of a leftover prettier', () => {
    mockFileSystem({ 'package.json': JSON.stringify({ devDependencies: { oxfmt: '^0.20.0', prettier: '^3.0.0' } }) });
    expect(detectFormatters('/repo').formatters.map((f) => f.name)).toEqual(['oxfmt', 'prettier']);
  });

  it('should detect black from pyproject.toml with [tool.black]', () => {
    mockFileSystem({ 'pyproject.toml': '[tool.black]\nline-length = 88' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'black',
      configPath: 'pyproject.toml',
    });
  });
});

describe('detectFormatters: other tools', () => {
  it('should detect gofmt from go.mod', () => {
    mockFileSystem({ 'go.mod': 'module example.com/foo' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'gofmt',
      configPath: 'go.mod',
    });
  });

  it('should detect clang-format from .clang-format', () => {
    mockFileSystem({ '.clang-format': 'BasedOnStyle: Google' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'clang-format',
      configPath: '.clang-format',
    });
  });

  it('should detect rubocop from .rubocop.yml', () => {
    mockFileSystem({ '.rubocop.yml': 'AllCops:\n  TargetRubyVersion: 3.0' });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(1);
    expect(result.formatters[0]).toMatchObject({
      name: 'rubocop',
      configPath: '.rubocop.yml',
    });
  });

  it('should detect multiple formatters in priority order', () => {
    mockFileSystem({
      'biome.json': '{}',
      '.prettierrc': '{}',
      'eslint.config.js': 'export default {}',
    });

    const result = detectFormatters('/repo');
    expect(result.formatters).toHaveLength(3);
    expect(result.formatters[0].name).toBe('biome');
    expect(result.formatters[1].name).toBe('prettier');
    expect(result.formatters[2].name).toBe('eslint');
  });

  it('should extract package.json formatting scripts', () => {
    mockFileSystem({
      'package.json': JSON.stringify({
        scripts: {
          format: 'prettier --write .',
          lint: 'eslint .',
          'lint:fix': 'eslint --fix .',
          build: 'tsc',
          test: 'vitest',
        },
      }),
    });

    const result = detectFormatters('/repo');
    expect(result.packageJsonScripts).toContainEqual({ name: 'format', command: 'prettier --write .' });
    expect(result.packageJsonScripts).toContainEqual({ name: 'lint', command: 'eslint .' });
    expect(result.packageJsonScripts).toContainEqual({ name: 'lint:fix', command: 'eslint --fix .' });
    // build and test should NOT be included
    expect(result.packageJsonScripts.find((s) => s.name === 'build')).toBeUndefined();
    expect(result.packageJsonScripts.find((s) => s.name === 'test')).toBeUndefined();
  });

  it('should handle malformed package.json gracefully', () => {
    mockFileSystem({
      'package.json': '{ invalid json',
    });

    const result = detectFormatters('/repo');
    expect(result.packageJsonScripts).toEqual([]);
    // Should not throw
  });
});

describe('diagnoseCIFormatterFailure', () => {
  it('should return false for empty log', () => {
    const result = diagnoseCIFormatterFailure('');
    expect(result.isFormattingFailure).toBe(false);
    expect(result.evidence).toEqual([]);
  });

  it('should return false for non-formatting failure', () => {
    const result = diagnoseCIFormatterFailure('Error: Cannot find module "express"\nnpm ERR! test failed');
    expect(result.isFormattingFailure).toBe(false);
  });

  it('should detect prettier failure', () => {
    const result = diagnoseCIFormatterFailure('Code style issues found in the above file(s). Forgot to run Prettier?');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('prettier');
    expect(result.fixCommand).toBe('npx prettier --write .');
    expect(result.evidence.length).toBeGreaterThan(0);
  });

  it('should detect black failure', () => {
    const result = diagnoseCIFormatterFailure('Oh no! 3 files would be reformatted');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('black');
    expect(result.fixCommand).toBe('black .');
  });

  it('should detect ruff failure', () => {
    const result = diagnoseCIFormatterFailure('ruff format --check failed: would reformat 5 files');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('ruff');
  });

  it('should detect rustfmt failure', () => {
    const result = diagnoseCIFormatterFailure('Diff in /src/main.rs\ncargo fmt --check failed');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('rustfmt');
  });

  it('should detect biome failure', () => {
    const result = diagnoseCIFormatterFailure('biome ci failed\nFound 3 fixable diagnostics');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('biome');
  });

  it('should detect eslint failure', () => {
    const result = diagnoseCIFormatterFailure('eslint: 12 problems (5 errors, 7 warnings)');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('eslint');
  });

  // A CI log echoes the command before every run, so a passing check names its tool too (#2171).
  it.each([
    [
      'prettier',
      '##[group]Run npx prettier --check .\nChecking formatting...\nAll matched files use Prettier code style!',
    ],
    ['ruff', 'Run ruff format --check .\n42 files already formatted'],
    ['black', 'Run black --check .\nAll done!\n42 files would be left unchanged.'],
    ['rustfmt', 'Run cargo fmt --all -- --check'],
    ['biome', 'Run npx biome ci .\nChecked 120 files in 45ms. No fixes applied.'],
    ['biome check', 'Run npx @biomejs/biome check\nChecked 120 files in 45ms. No fixes applied.'],
    ['eslint', '> eslint . --fix\n\n✖ 3 problems (0 errors, 3 warnings)'],
    ['gofmt', 'Run gofmt -d .\nRun goimports -l .'],
    ['clang-format', 'Run clang-format --dry-run --Werror src/*.cc'],
    ['rubocop', 'Run bundle exec rubocop -a\n10 files inspected, no offenses detected'],
    ['oxfmt', 'Run npx oxfmt --check .\nChecking formatting...\n\nAll matched files use the correct format.'],
  ])('reads a passing %s check followed by a failing test as no formatting failure', (_name, log) => {
    const result = diagnoseCIFormatterFailure(`${log}\n\nFAIL src/app.test.ts\nAssertionError: expected 1 to be 2`);
    expect(result).toEqual({ isFormattingFailure: false, evidence: [] });
  });

  it.each([
    [
      'prettier',
      '[warn] src/a.ts\n[warn] Code style issues found in the above file. Run Prettier with --write to fix.',
    ],
    ['ruff', 'Would reformat: src/app.py\n1 file would be reformatted, 41 files already formatted'],
    [
      'black',
      'would reformat src/app.py\n\nOh no! 💥 💔 💥\n1 file would be reformatted, 2 files would be left unchanged.',
    ],
    ['black', '2026-12-22T01:02:03Z Oh no! 💥 💔 💥\n2026-12-22T01:02:03Z 3 files would be reformatted.'],
    ['rustfmt', 'Diff in /home/runner/work/app/src/main.rs:12:'],
    ['biome', 'src/a.ts format ━━━\n\n  × Formatter would have printed the following content:'],
    [
      'eslint',
      '✖ 2 problems (2 errors, 0 warnings)\n  2 errors and 0 warnings potentially fixable with the `--fix` option.',
    ],
    ['gofmt', 'diff -u cmd/main.go.orig cmd/main.go'],
    ['gofmt', 'main.go:3: File is not `gofmt`-ed with `-s` (gofmt)'],
    ['gofmt', 'main.go:3:1: File is not properly formatted (goimports)'],
    ['clang-format', 'src/a.cc:3:4: error: code should be clang-formatted [-Wclang-format-violations]'],
    ['rubocop', '10 files inspected, 3 offenses detected, 3 offenses autocorrectable'],
    [
      'oxfmt',
      'Checking formatting...\n\nsrc/a.ts (3ms)\n\nFormat issues found in above 1 files. Run without `--check` to fix.',
    ],
  ])('reads a real %s failure message: %j', (formatter, log) => {
    expect(diagnoseCIFormatterFailure(log)).toMatchObject({ isFormattingFailure: true, formatter });
  });

  it('stays linear on a long log', () => {
    const started = performance.now();
    for (const text of ['eslint ', 'oh no! ', 'diff in ', 'diff a', 'ruff format ', 'biome ci ']) {
      expect(diagnoseCIFormatterFailure(text.repeat(50_000)).isFormattingFailure).toBe(false);
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('should cross-reference with local detection when repoPath provided', () => {
    // Set up a repo with biome
    mockFileSystem({ 'biome.json': '{}' });

    const result = diagnoseCIFormatterFailure('biome ci failed', '/repo');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('biome');
    expect(result.fixCommand).toBe('npx @biomejs/biome check --write');
  });

  it('should provide fallback fix command when no local detection', () => {
    mockedFs.existsSync.mockReturnValue(false);
    mockedFs.readFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });

    const result = diagnoseCIFormatterFailure('Forgot to run Prettier?');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.fixCommand).toBe('npx prettier --write .');
  });

  it('should gracefully fall back when repoPath is invalid', () => {
    mockedFs.existsSync.mockReturnValue(false);

    const result = diagnoseCIFormatterFailure('Forgot to run Prettier?', '/nonexistent');
    expect(result.isFormattingFailure).toBe(true);
    expect(result.formatter).toBe('prettier');
    expect(result.fixCommand).toBe('npx prettier --write .');
  });
});

describe('getPreferredFormatter', () => {
  it('should return first formatter when multiple exist', () => {
    const result: FormatterDetectionResult = {
      formatters: [
        {
          name: 'biome',
          configPath: 'biome.json',
          fixCommand: 'npx biome check --write',
          checkCommand: 'npx biome check',
          supportsFileArgs: true,
        },
        {
          name: 'prettier',
          configPath: '.prettierrc',
          fixCommand: 'npx prettier --write .',
          checkCommand: 'npx prettier --check .',
          supportsFileArgs: true,
        },
      ],
      packageJsonScripts: [],
      repoPath: '/repo',
    };
    const preferred = getPreferredFormatter(result);
    expect(preferred).toBeDefined();
    expect(preferred!.name).toBe('biome');
  });

  it('should return undefined for empty result', () => {
    const result: FormatterDetectionResult = {
      formatters: [],
      packageJsonScripts: [],
      repoPath: '/repo',
    };
    expect(getPreferredFormatter(result)).toBeUndefined();
  });
});
