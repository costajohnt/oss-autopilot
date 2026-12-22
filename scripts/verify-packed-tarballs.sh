#!/usr/bin/env bash
# Install packed npm tarballs into a clean prefix outside the workspace and
# run each package's bin, the way `npx` does on a user's machine (#1943).
#
#   scripts/verify-packed-tarballs.sh [--full] <tarball.tgz>...
#
# Catches what a workspace build cannot: a `files` or `bin` mistake, a
# `workspace:` dependency that `pnpm pack` did not rewrite to something npm
# can resolve, or a bundle that only starts next to the workspace's
# node_modules. Tarballs given together are installed together.
#
# `--ignore-scripts`: release-please.yml runs this in the publish jobs, which
# can mint an npm publish credential. The dependencies come from the registry
# by semver range, not from the lockfile, so none of their install scripts may
# run there. The bins are self-contained esbuild bundles and load nothing from
# node_modules, so no registry code executes at all.
#
# `--full` (PR CI only, #2050) adds two checks for the core tarball: import
# every `exports` entry from the install prefix, which resolves core's runtime
# dependencies and so RUNS registry code, and smoke `dashboard serve` with a
# GET /. Never pass it in a job that can mint a publish credential.
set -euo pipefail

FULL=false
if [ "${1:-}" = "--full" ]; then
  FULL=true
  shift
fi

if [ "$#" -eq 0 ]; then
  echo "usage: $0 [--full] <tarball.tgz>..." >&2
  exit 2
fi

TARBALLS=()
for tarball in "$@"; do
  if [ ! -f "$tarball" ]; then
    echo "::error::No such tarball: $tarball" >&2
    exit 2
  fi
  TARBALLS+=("$(cd "$(dirname "$tarball")" && pwd)/$(basename "$tarball")")
done

PREFIX=$(mktemp -d)
trap 'rm -rf "$PREFIX"' EXIT
cd "$PREFIX"
# Own package.json so npm cannot pick a parent directory as the install root.
echo '{"private":true}' > package.json

# Retry: core's runtime dependencies come from the registry, which can flake.
for attempt in 1 2 3 4 5 6; do
  if npm install --ignore-scripts --no-audit --no-fund "${TARBALLS[@]}"; then
    break
  fi
  if [ "$attempt" -eq 6 ]; then
    echo "::error::npm install of ${TARBALLS[*]} failed 6 times" >&2
    exit 1
  fi
  echo "npm install attempt $attempt failed; retrying in 30s" >&2
  sleep 30
done

# No token and an empty home: startup must not depend on the caller's setup.
run_bin() {
  env -u GITHUB_TOKEN -u GH_TOKEN HOME="$PREFIX/home" "$PREFIX/node_modules/.bin/$1" "${@:2}"
}

INIT='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-packed-tarballs","version":"0"}}}'

# npm records each tarball given on the command line as a root dependency.
for name in $(node -p 'Object.keys(require("./package.json").dependencies).join(" ")'); do
  case "$name" in
    @oss-autopilot/core) bin=oss-autopilot ;;
    @oss-autopilot/mcp) bin=oss-autopilot-mcp ;;
    *)
      echo "::error::No bin check defined for $name" >&2
      exit 1
      ;;
  esac
  if [ "$name" = "@oss-autopilot/mcp" ]; then
    # The package declares no dependencies (#2007), so the bundle may require
    # only node builtins. The ajv paths are code strings for ajv's standalone
    # codegen, never executed. An `external` in scripts/bundle.mjs fails here.
    node -e '
      const { builtinModules } = require("node:module");
      const src = require("node:fs").readFileSync(process.argv[1], "utf8");
      const bad = [...new Set([...src.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]))].filter(
        (id) => !id.startsWith("node:") && !builtinModules.includes(id) && !/^ajv(-formats)?\/dist\//.test(id),
      );
      if (bad.length > 0) {
        console.error(`::error::mcp-server.bundle.cjs requires non-builtin modules: ${bad.join(", ")}`);
        process.exit(1);
      }
    ' "$PREFIX/node_modules/$name/dist/mcp-server.bundle.cjs"
  fi
  if [ "$name" = "@oss-autopilot/core" ]; then
    # Test fixtures stay out, and the bundled fonts ship with their licence (#2184).
    if [ -n "$(find "$PREFIX/node_modules/$name/dist" -name __fixtures__)" ]; then
      echo "::error::the $name tarball contains __fixtures__" >&2
      exit 1
    fi
    if [ ! -s "$PREFIX/node_modules/$name/dist/dashboard/LICENSE-FONTS" ]; then
      echo "::error::the $name tarball has no dist/dashboard/LICENSE-FONTS" >&2
      exit 1
    fi
  fi
  expected=$(node -p 'require(process.argv[1]).version' "$PREFIX/node_modules/$name/package.json")
  actual=$(run_bin "$bin" --version)
  if [ "$actual" != "$expected" ]; then
    echo "::error::$bin --version printed '$actual', the $name tarball is $expected" >&2
    exit 1
  fi
  run_bin "$bin" --help > /dev/null
  if [ "$name" = "@oss-autopilot/mcp" ]; then
    # What .mcp.json does for every plugin user: start the stdio transport and
    # answer `initialize`. Stdin closes after the request, so the server exits.
    # No `grep -q`: it would exit at the first match and SIGPIPE the server.
    printf '%s\n' "$INIT" | run_bin "$bin" | grep '"serverInfo"' > /dev/null
  fi
  echo "Tarball verified: $name@$expected ($bin --version, --help$([ "$name" = "@oss-autopilot/mcp" ] && echo ', stdio initialize'))"
done

if [ "$FULL" = false ] || [ ! -d "$PREFIX/node_modules/@oss-autopilot/core" ]; then
  exit 0
fi

# Each `exports` entry, resolved the way a consumer's `import` resolves it.
# A missing runtime dependency or a mistyped path fails here.
env -u GITHUB_TOKEN -u GH_TOKEN HOME="$PREFIX/home" node --input-type=module -e '
  import { readFileSync, existsSync } from "node:fs";
  import { join } from "node:path";
  const dir = join(process.cwd(), "node_modules/@oss-autopilot/core");
  const { name, exports } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const [key, target] of Object.entries(exports)) {
    const spec = key === "." ? name : name + key.slice(1);
    const mod = await import(spec);
    if (Object.keys(mod).length === 0) throw new Error(`${spec} exports nothing`);
    if (target.types && !existsSync(join(dir, target.types))) throw new Error(`${spec}: ${target.types} is not in the tarball`);
    console.log(`Export verified: ${spec} (${Object.keys(mod).length} names)`);
  }
'

# `dashboard serve` from the installed bundle on a free port, with the
# smallest state that has a digest to render. GET / must serve the SPA. The
# server is stopped by its own PID (child.kill), nothing else.
mkdir -p "$PREFIX/home/.oss-autopilot"
cat > "$PREFIX/home/.oss-autopilot/state.json" <<'STATE'
{"version":4,"lastDigest":{"generatedAt":"2026-01-01T00:00:00.000Z","openPRs":[],"needsAddressingPRs":[],"waitingOnMaintainerPRs":[],"recentlyClosedPRs":[],"recentlyMergedPRs":[],"shelvedPRs":[],"autoUnshelvedPRs":[],"summary":{"totalActivePRs":0,"totalNeedingAttention":0,"totalMergedAllTime":0,"mergeRate":0}}}
STATE
env -u GITHUB_TOKEN -u GH_TOKEN HOME="$PREFIX/home" node -e '
  const { spawn } = require("node:child_process");
  const http = require("node:http");
  const net = require("node:net");
  const bundle = process.argv[1];
  const probe = net.createServer().listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => {
      const child = spawn(process.execPath, [bundle, "dashboard", "serve", "--port", String(port), "--no-open"], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      let log = "";
      let done = false;
      let requested = false;
      const timer = setTimeout(() => finish("no server after 30s"), 30_000);
      function finish(problem) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill();
        if (problem) {
          console.error(`::error::dashboard serve: ${problem}\n${log}`);
          process.exitCode = 1;
        } else {
          console.log(`Dashboard verified: dashboard serve answered GET / on port ${port}`);
        }
      }
      child.on("exit", (code, signal) => finish(`exited early (code ${code}, signal ${signal})`));
      child.stderr.on("data", (chunk) => {
        log += chunk;
        const url = log.match(/Dashboard server running at (http:\/\/\S+)/)?.[1];
        if (!url || requested) return;
        requested = true;
        http
          .get(`${url}/`, (res) => {
            let body = "";
            res.on("data", (data) => (body += data));
            res.on("end", () =>
              finish(res.statusCode === 200 && /id="app"/.test(body) ? null : `GET / returned ${res.statusCode}`),
            );
          })
          .on("error", (err) => finish(err.message));
      });
    });
  });
' "$PREFIX/node_modules/@oss-autopilot/core/dist/cli.bundle.cjs"
