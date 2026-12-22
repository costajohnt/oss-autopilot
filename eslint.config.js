import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';
import importX from 'eslint-plugin-import-x';
import nodePlugin from 'eslint-plugin-n';
import promise from 'eslint-plugin-promise';
import * as regexp from 'eslint-plugin-regexp';
import vitest from '@vitest/eslint-plugin';
import unicorn from 'eslint-plugin-unicorn';
import sonarjs from 'eslint-plugin-sonarjs';
import reactHooks from 'eslint-plugin-react-hooks';

// Helper: take a flat-config preset and downgrade every rule it sets to 'warn'.
// Used to onboard opinionated plugins (unicorn, sonarjs) without gating CI
// while we triage. Ratchet to 'error' as warning counts drop.
//
// The ratchet is `--max-warnings` in the root `lint` script, set to the exact
// count on main. The script builds core first (#1944): dashboard and
// mcp-server import `@oss-autopilot/core` through its package.json `exports`,
// which point at `packages/core/dist/**/*.d.ts`. Without that build the
// imports resolve to error types and the type-aware rules report ~540 extra
// no-unsafe-* warnings, so always count with `pnpm run lint`, never a bare
// `eslint packages/` on an unbuilt tree.
// Lower the cap when the count drops. Raise it only with a reason in the PR.
function downgradeToWarn(config) {
  return {
    ...config,
    rules: Object.fromEntries(
      Object.entries(config.rules ?? {}).map(([rule, value]) => [
        rule,
        Array.isArray(value) ? ['warn', ...value.slice(1)] : 'warn',
      ]),
    ),
  };
}

// Helper: keep only the rules of a preset that can run on JS/TS files.
// Since unicorn 77, `recommended` also enables rules written for other
// languages (JSON, Markdown, CSS, YAML, ...) that are meant to be paired with
// the per-language `recommended-*` presets. ESLint hard-errors when a rule is
// applied to a language it does not support ("does not support the language
// js/js"). Each rule declares its languages in meta.languages; rules without
// that field are JS rules.
function jsRulesOnly(config, plugin, prefix) {
  return {
    ...config,
    rules: Object.fromEntries(
      Object.entries(config.rules ?? {}).filter(([rule]) => {
        const languages = plugin.rules[rule.slice(prefix.length)]?.meta?.languages;
        return !languages || languages.includes('*') || languages.includes('js/js');
      }),
    ),
  };
}

export default tseslint.config(
  eslint.configs.recommended,
  // Type-aware preset for source files only (test files are excluded from
  // per-package tsconfig.json — see scoped block below).
  ...tseslint.configs.recommendedTypeChecked,
  importX.flatConfigs.recommended,
  // Skip importX.flatConfigs.typescript — typescript-eslint already handles
  // module resolution; the import-x typescript resolver fights it and emits
  // 220 spurious "invalid interface loaded as resolver" warnings.
  nodePlugin.configs['flat/recommended-module'],
  promise.configs['flat/recommended'],
  regexp.configs['flat/recommended'],
  // Unicorn + SonarJS as warnings — opinionated rule sets we want to surface
  // gradually rather than gate CI on. See downgradeToWarn comment.
  downgradeToWarn(jsRulesOnly(unicorn.configs.recommended, unicorn, 'unicorn/')),
  downgradeToWarn(sonarjs.configs.recommended),
  eslintConfigPrettier,
  {
    // This config file sits outside every package tsconfig, so the
    // type-aware projectService can't parse it and a repo-root `eslint .`
    // would fail. scripts/**/*.mjs is linted without types (block below).
    ignores: [
      'packages/*/dist/**',
      'packages/*/docs/**',
      'packages/*/coverage/**',
      'node_modules/**',
      '**/*.cjs',
      'eslint.config.js',
    ],
  },
  {
    languageOptions: {
      parserOptions: {
        // projectService discovers tsconfig.json per-package automatically.
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Allow unused vars prefixed with _ (common pattern)
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          destructuredArrayIgnorePattern: '^_',
        },
      ],
      // Warn on explicit any in production code; test files override this to off
      '@typescript-eslint/no-explicit-any': 'warn',
      // Allow non-null assertion (used in tests)
      '@typescript-eslint/no-non-null-assertion': 'off',

      // ── Type-aware rules — kept as ERROR (these catch real bugs) ─────
      // no-floating-promises catches the audit's silent-failure pattern;
      // no-misused-promises catches passing async fns where sync is expected.
      '@typescript-eslint/no-floating-promises': 'error',
      // Allow async functions as React event handlers and as Node http.createServer
      // callbacks — both APIs handle returned promises fine. Still catches
      // higher-signal cases like `if (asyncFn())` and conditional checks.
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { arguments: false, attributes: false, properties: false } },
      ],
      '@typescript-eslint/no-base-to-string': 'error',
      '@typescript-eslint/prefer-promise-reject-errors': 'error',
      // A `default:` branch counts as handling the rest of a union: the ones
      // in this codebase are deliberate fallbacks. Switches without one must
      // name every member, so a new union member can't fall through silently.
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
      '@typescript-eslint/require-await': 'error',
      '@typescript-eslint/no-unnecessary-type-assertion': 'error',

      // ── Defect-class unicorn/sonarjs rules promoted out of the warn bucket
      // (#1944): each one flags code that is wrong, not merely unidiomatic.
      'sonarjs/no-identical-conditions': 'error',
      'sonarjs/no-identical-expressions': 'error',
      'sonarjs/no-all-duplicated-branches': 'error',
      'sonarjs/no-element-overwrite': 'error',
      'unicorn/no-thenable': 'error',
      'unicorn/no-await-in-promise-methods': 'error',

      // ── Type-aware rules — downgraded to WARN ───────────────────────
      // The unsafe-* family fires heavily on JSON.parse, env vars, third-party
      // returns. Each one needs hand-review; warn level keeps them visible
      // without gating CI. Ratchet to error once the warning count is low.
      '@typescript-eslint/no-unsafe-assignment': 'warn',
      '@typescript-eslint/no-unsafe-member-access': 'warn',
      '@typescript-eslint/no-unsafe-call': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
      '@typescript-eslint/no-unsafe-return': 'warn',
      '@typescript-eslint/restrict-template-expressions': 'warn',
      '@typescript-eslint/no-redundant-type-constituents': 'warn',

      // import-x: dev dependencies are fine in tests + tooling
      'import-x/no-unresolved': 'off', // typescript-eslint handles resolution
      'import-x/named': 'off', // ditto
      'import-x/namespace': 'off', // ditto
      'import-x/default': 'off', // ditto

      // n: turn off rules covered by typescript-eslint or that conflict with bundling
      'n/no-missing-import': 'off', // typescript-eslint handles this
      'n/no-unpublished-import': 'off', // false positives in workspace
      'n/no-extraneous-import': 'off', // workspace deps confuse this
      'n/no-process-exit': 'off', // this is a CLI — exit codes are required
      // The hashbang rule wants `#!/usr/bin/env node` only when the file is
      // listed in package.json `bin`. Our bin field points at the bundled
      // dist/cli.bundle.cjs (built by esbuild from src/cli.ts), so the rule
      // can't see the source files as bin entries. Source files DO need the
      // shebang — esbuild copies it through to the bundle, and the CI verify
      // step grep's for it. Disable globally; entry points keep the shebang.
      'n/hashbang': 'off',

      // ── Opinionated unicorn/sonarjs rules disabled (signal:noise too low) ──
      // Variable naming — too subjective; we have established conventions
      'unicorn/prevent-abbreviations': 'off',
      // null vs undefined — codebase intentionally uses null for "absent"
      // (matches GitHub API, JSON, and our Zod schemas)
      'unicorn/no-null': 'off',
      // wants `(error)` not `(err)` — bikeshed; codebase uses both
      'unicorn/catch-error-name': 'off',
      // Same bikeshed as catch-error-name, wider net: flags every `err`, `e`,
      // `args`, `opts`. Was the single largest warning source (~1,200).
      'unicorn/name-replacements': 'off',
      // Comment layout only: leading ` * ` in JSDoc bodies, `/* x */` vs
      // `// x`, and hand-wrapped comment lines (unicorn 79's autofix joins each
      // paragraph into one 200+ column line). Prettier leaves comments alone
      // and so do we (~1,830 combined).
      'unicorn/no-asterisk-prefix-in-documentation-comments': 'off',
      'unicorn/single-line-block-comment-style': 'off',
      'unicorn/no-manually-wrapped-comments': 'off',
      // `() => x` vs `() => { return x; }` — style, no defect class behind it.
      'unicorn/consistent-arrow-return-style': 'off',
      // Temporal is not available in the Node versions we support (>=22).
      'unicorn/prefer-temporal': 'off',
      // Control-flow restyling rules that unicorn 76 added or widened (the
      // ternary/guard family alone went from 2 to ~120 warnings). Each one
      // rewrites working if/else, loop and guard shapes with no defect class
      // behind it, and together they pushed lint past --max-warnings.
      'unicorn/prefer-ternary': 'off',
      'unicorn/prefer-minimal-ternary': 'off',
      'unicorn/prefer-logical-operator-over-ternary': 'off',
      'unicorn/prefer-combined-guards': 'off',
      'unicorn/prefer-early-return': 'off',
      'unicorn/prefer-continue': 'off',
      // wants `(arg) => ...` over `arg => ...` — prettier already enforces
      'sonarjs/arrow-function-convention': 'off',
      // flags any string literal repeated 3+ times — false positive heaven
      // for CLI tools where flag/option strings recur intentionally
      'sonarjs/no-duplicate-string': 'off',
      // wants a copyright header in every file — we don't use them
      'sonarjs/file-header': 'off',
      // sonarjs 4.2.3 added this to recommended, but it reports every file
      // with no test call in it: all ~195 non-test source files.
      'sonarjs/no-empty-test-file': 'off',
      // wants explicit `=== undefined` over destructured defaults — noisy
      'sonarjs/no-undefined-assignment': 'off',
      // already covered by typescript-eslint's import resolution
      'sonarjs/no-wildcard-import': 'off',
      // false positive on ES modules — top-level declarations are module-
      // scoped, not global. Rule is designed for legacy script files.
      'sonarjs/declarations-in-global-scope': 'off',
      // false positive on Node globals (`process`, `Buffer`) — sonarjs
      // doesn't load @types/node
      'sonarjs/no-reference-error': 'off',
      // unicorn 80 duplicate of sonarjs/prefer-regexp-exec, which already
      // reports the same call sites.
      'unicorn/prefer-regexp-exec': 'off',
      // unicorn 80: wants trailing optional params folded into one options
      // object, which rewrites working signatures and every call site.
      'unicorn/prefer-options-parameter': 'off',
      // unicorn 81: wants every escaped emoji and invisible character in a
      // named constant. The escapes here are CLI symbols and test inputs.
      'unicorn/no-magic-escape-sequences': 'off',
    },
  },
  {
    // Release and build scripts sit outside every tsconfig: lint them
    // without type information (#1944).
    files: ['scripts/**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // GitHub's search can answer 200 with a partial list (`incomplete_results`),
    // and only searchAllPages checks for it (#2137).
    files: ['packages/*/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.property.name="issuesAndPullRequests"]:not(CallExpression[callee.name="searchAllPages"] CallExpression)',
          message:
            'Call search.issuesAndPullRequests through searchAllPages (core/pagination.ts), which reports partial results.',
        },
      ],
    },
  },
  {
    // The domain layer is clean of no-unsafe-*; keep it that way (#1944).
    files: ['packages/core/src/core/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
    },
  },
  {
    // Rules of Hooks for the Preact SPA (#1369). preact/hooks is positional
    // (slot-indexed by call order), so a hook placed below a conditional
    // return silently corrupts hook state on render paths that change the
    // call count — that exact bug shipped in app.tsx. The plugin detects
    // any `use*` call regardless of import source, so it works for
    // preact/hooks without React. `exhaustive-deps` is intentionally not
    // enabled: deps in this codebase are hand-tuned (see #1058 M37).
    files: ['packages/dashboard/src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      // Browser code: Node's experimental Web Storage is irrelevant here.
      'n/no-unsupported-features/node-builtins': 'off',
    },
  },
  {
    // Test files are excluded from the per-package tsconfig.json (they don't
    // ship in dist), so projectService can't type them. Point them at the
    // tsconfig that does include them (#2004): core and mcp-server have a
    // tsconfig.tests.json; the dashboard tsconfig already includes its tests.
    files: [
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.e2e.test.ts',
      // Test-support helpers shared between test files; excluded from the
      // package tsconfig like the tests they serve.
      '**/src/test-lib/**/*.ts',
    ],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: [
          './packages/core/tsconfig.tests.json',
          './packages/mcp-server/tsconfig.tests.json',
          './packages/dashboard/tsconfig.json',
        ],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Tests are type-checked for the defect-class rules (no-floating-promises,
      // no-misused-promises, switch-exhaustiveness-check, ...). The unsafe-*
      // family and the other warn-level type-aware rules stay off here: mocks,
      // `as unknown as` fixtures and parsed JSON output would add ~1,700
      // warnings with no defect class behind them. require-await is off
      // because async mocks often return a value without awaiting, to match
      // the signature they stand in for (~110 hits).
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/require-await': 'off',
      // Its autofix removes widening casts on mock fixtures (`{} as
      // Record<...>`, `undefined as unknown`) that tsc then rejects.
      '@typescript-eslint/no-unnecessary-type-assertion': 'off',
      // Preact's act() runs a sync callback synchronously; the returned
      // thenable carries nothing to await.
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', name: 'act', package: 'preact' }] },
      ],
    },
  },
  {
    // Build and test-runner configs sit outside every tsconfig `include`.
    files: ['**/vitest.config.ts', '**/vitest.setup.ts', '**/vite.config.ts'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    files: [
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.e2e.test.ts',
      '**/src/test-lib/**/*.ts',
      '**/vitest.config.ts',
      '**/vitest.setup.ts',
      '**/vite.config.ts',
    ],
    plugins: { vitest },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      ...vitest.configs.recommended.rules,
      // A skipped or conditionally-asserting test passes without checking
      // anything (#1944). Use `it.skipIf(cond)` for environment gates and
      // `it.todo` for stubs; inline-disable audited exceptions with a reason.
      // The lint script caps the number of such disables (#2056,
      // scripts/check-vitest-disables.mjs): fix the test rather than add one.
      'vitest/no-disabled-tests': 'error',
      'vitest/no-conditional-expect': 'error',
      'vitest/no-standalone-expect': 'error',
      // Vitest accepts a 2nd arg to expect() as a custom error message
      // (jest does not). The plugin's default of maxArgs=1 mismatches the
      // actual vitest API; bump to allow the documented form.
      'vitest/valid-expect': ['error', { maxArgs: 2 }],
    },
  },
);
