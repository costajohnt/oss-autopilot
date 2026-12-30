# Contributing to OSS Autopilot

Thanks for your interest in contributing! This project helps developers manage their open source contributions, and we welcome contributions of all kinds.

## What to expect

- I aim to reply to every issue and pull request within two days. If you've waited a week, comment on it. A
  reminder is welcome.
- A review says what has to change before merging. I may fix small leftovers myself afterwards.
- If I can't take a change, I'll tell you why.
- AI tools are fine, and I use them too. Read and run the change yourself first, and say what you tested.
- Release notes credit the people whose changes are in them.

## Getting Started

### Prerequisites

- Node.js 22+
- [pnpm](https://pnpm.io/) (install: `corepack enable`, or `npm install -g pnpm@10.27.0` if your Node.js has no corepack)
- GitHub CLI (`gh`) authenticated: `gh auth login`

### Setup

```bash
# Fork the repository on GitHub, then clone your fork
git clone https://github.com/YOUR_USERNAME/oss-autopilot.git
cd oss-autopilot

# Install dependencies
pnpm install

# Build
pnpm run build

# Run tests
pnpm test
```

To try your checkout as the plugin, run `claude --plugin-dir .`. Marketplace installs get a prebuilt tree (the `directory` branch), but a checkout builds its own CLI bundle: `scripts/build-cli-if-stale.sh` rebuilds it when sources or `pnpm-lock.yaml` change, using `pnpm install --frozen-lockfile --ignore-scripts`. It needs pnpm on `PATH` and never falls back to `npm install`. If you change dependencies, run `pnpm install` yourself and commit the updated `pnpm-lock.yaml`.

### Project Structure

```
oss-autopilot/
├── packages/
│   ├── core/               # @oss-autopilot/core (TypeScript CLI + core library)
│   │   ├── src/
│   │   │   ├── core/       # Core logic (state, PR monitoring, types)
│   │   │   ├── commands/   # CLI commands (daily, search, track, etc.)
│   │   │   └── formatters/ # Output formatters (JSON)
│   │   └── dist/           # Built CLI bundle (generated)
│   ├── dashboard/          # @oss-autopilot/dashboard (Preact SPA dashboard)
│   └── mcp-server/         # @oss-autopilot/mcp (MCP server for IDE integrations)
├── commands/               # Plugin slash commands (.md files)
├── agents/                 # Plugin agent definitions (.md files)
├── .claude-plugin/         # Plugin manifest
└── pnpm-workspace.yaml     # Workspace definition
```

## Making Changes

### 1. Find an Issue

- Check [issues labeled "good first issue"](https://github.com/costajohnt/oss-autopilot/labels/good%20first%20issue)
- Or [issues labeled "help wanted"](https://github.com/costajohnt/oss-autopilot/labels/help%20wanted), which are larger or need some digging

Comment on the issue before you start, so two people don't do the same work. For something larger that has no issue yet, open one first.

### 2. Create a Branch

```bash
git checkout -b feature/your-feature-name
# or
git checkout -b fix/your-bug-fix
```

### 3. Make Your Changes

- Write code
- Add tests if applicable
- Run `pnpm test` to ensure tests pass
- Run `pnpm run build` to ensure it compiles
- Run `pnpm lint` and `pnpm format:check` to catch style issues (the pre-commit hook runs the format check; the pre-push hook runs lint). `pnpm lint` builds `packages/core` first, because the type-aware rules need its type declarations, and fails when the warning count goes above the cap in the root `package.json`, so new code must not add warnings
- **Do NOT manually bump versions or edit CHANGELOG.md** — versioning is automated via [release-please](https://github.com/googleapis/release-please)

### 4. Commit

Use conventional commit format:

```bash
git commit -m "feat: add new feature"
git commit -m "fix: resolve bug in X"
git commit -m "docs: update README"
git commit -m "test: add tests for Y"
git commit -m "refactor: simplify Z"
```

### 5. Push and Create PR

```bash
git push origin feature/your-feature-name
```

Then open a Pull Request on GitHub.

## Code Style

- TypeScript with strict mode
- Use existing patterns in the codebase
- Keep functions small and focused
- Add types for function parameters and return values

## Running Tests

Tests use **co-location** — test files live alongside their source files as `*.test.ts` (e.g. `packages/core/src/core/state.ts` → `packages/core/src/core/state.test.ts`). There is no separate `tests/` directory.

```bash
# Run all tests
pnpm test

# Run tests in watch mode
pnpm run test:watch

# Run specific test file (from packages/core/)
cd packages/core && npx vitest src/core/state.test.ts
```

## Release Process

Releases are automated via [release-please](https://github.com/googleapis/release-please). Contributors do NOT need to bump versions, edit CHANGELOG.md, or create tags.

1. Use [conventional commits](https://www.conventionalcommits.org/): `feat:` (minor bump), `fix:` (patch bump), `chore:` (no release)
2. On merge to main, release-please opens or updates a release PR that bumps versions and generates the changelog
3. A maintainer merges the release-please PR to create a GitHub release

Marketplace users receive changes only when a release publishes the prebuilt `directory` branch, so a fix that sits on main under a `chore:` commit never reaches them. For that reason Dependabot opens production dependency updates as `fix:` and development ones as `chore:`.

What existing installs see: Claude Code caches the plugin per version, so an install keeps its current tree until a release changes the plugin version, then `/plugin update` replaces it with the prebuilt tree. Nothing breaks in between.

## Maintainer Guide

This section documents infrastructure settings that are not codified in the repo and would be lost if the repo were forked or transferred.

### Branch Protection Rules

The `main` branch should have these protection rules enabled (Settings → Branches → Branch protection rules):

- **Require a pull request before merging** — at least 1 approval
- **Require status checks to pass before merging** — the `ci` matrix jobs must pass (`Node 22 / ubuntu-latest`, `Node 24 / ubuntu-latest`, `Node 22 / macos-latest`)
- **Require branches to be up to date before merging**
- **Do not allow bypassing the above settings** (optional, recommended for teams)

### RELEASE_TOKEN (Personal Access Token)

The release-please workflow (`.github/workflows/release-please.yml`) uses `secrets.RELEASE_TOKEN` instead of the default `GITHUB_TOKEN`. This is required because GitHub's security model prevents `GITHUB_TOKEN` events from triggering other workflows (to prevent infinite loops). A PAT's events do trigger downstream workflows like CI on the release branch.

**Required scopes:**
- `contents: write` — push commits and create releases
- `pull-requests: write` — create and update the release-please PR

**Creating the token:**
1. Go to GitHub → Settings → Developer Settings → Personal Access Tokens → Fine-grained tokens
2. Set repository access to "Only select repositories" → select `oss-autopilot`
3. Under "Repository permissions", grant: Contents (Read and write), Pull requests (Read and write)
4. Generate the token and add it as a repository secret: Settings → Secrets → Actions → `RELEASE_TOKEN`

**Rotation:** Recommended every 6-12 months. Fine-grained tokens have configurable expiration dates.

### Required Repository Settings

- **GitHub Discussions**: Enabled (Settings → General → Features → Discussions)
- **GitHub Actions**: Allow all actions and reusable workflows
- **Merge button**: "Allow squash merging" enabled (default merge strategy)

### If the Release Workflow Fails

Versions are bumped only by the release PR (see `release-please-config.json` and `.github/workflows/release-please.yml`), so never run `npm version` in the repo: the root package has no version, and the published packages would not be bumped. Instead:

```bash
# 1. Find the failed run of the release workflow
gh run list -R costajohnt/oss-autopilot --workflow release-please.yml --limit 5

# 2. If the cause was outside the repo (npm outage, expired token), re-run the failed jobs.
#    A re-run uses the original commit, so it does not pick up a fix made in the repo.
gh run rerun <run-id> --failed -R costajohnt/oss-autopilot
```

If the cause is in the repo, merge a fix PR to `main`; that merge runs release-please again. Use `fix:` or `feat:` when the fix itself must ship in a release.

## Questions?

Open an issue or start a discussion. We're happy to help!
