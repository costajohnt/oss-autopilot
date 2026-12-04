#!/usr/bin/env bash
# Test harness for scripts/check-vitest-disables.mjs (#2056).
#
# Builds a small fake repo with two vitest disables (one in a rule list), a
# disable of another rule, prose naming both, and copies in skipped places,
# then checks the count, the pass at the baseline, the failure above it, and
# the usage error.
#
# Run with:
#   bash scripts/check-vitest-disables.test.sh

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
SUBJECT="${SCRIPT_DIR}/check-vitest-disables.mjs"
D="eslint-disable"

PASS=0
FAIL=0
CURRENT_CASE=""

fail() {
    echo "  FAIL: ${CURRENT_CASE}: $*"
    FAIL=$((FAIL + 1))
}

pass() {
    echo "  PASS: ${CURRENT_CASE}"
    PASS=$((PASS + 1))
}

setup() {
    TREE=$(mktemp -d)
    mkdir -p "${TREE}/packages/a/src" "${TREE}/packages/a/node_modules/x" "${TREE}/packages/a/dist" "${TREE}/scripts"
    cat >"${TREE}/packages/a/src/one.test.ts" <<EOF
// ${D}-next-line vitest/no-conditional-expect -- reason
expect(1).toBe(1);
// ${D}-next-line @typescript-eslint/require-await -- not a vitest rule
EOF
    echo "/* ${D} no-console, vitest/no-standalone-expect */" >"${TREE}/scripts/two.mjs"
    echo "// prose: a new ${D} comment naming a vitest/ rule fails CI" >>"${TREE}/scripts/two.mjs"
    echo "// ${D}-next-line vitest/no-conditional-expect" >"${TREE}/packages/a/node_modules/x/skip.js"
    echo "// ${D}-next-line vitest/no-conditional-expect" >"${TREE}/packages/a/dist/skip.js"
    echo "// ${D}-next-line vitest/no-conditional-expect" >"${TREE}/packages/a/src/notes.md"
}

teardown() {
    rm -rf "$TREE"
}

run() {
    CURRENT_CASE="$1"
    shift
    setup
    "$@"
    teardown
}

# --- Cases -----------------------------------------------------------------

case_at_baseline_passes() {
    out=$(node "$SUBJECT" --max 2 "$TREE" 2>&1)
    rc=$?
    [ "$rc" = 0 ] || { fail "expected exit 0, got $rc ($out)"; return; }
    echo "$out" | grep -qF "comments: 2, baseline 2." && pass || fail "unexpected output: $out"
}

case_below_baseline_passes_and_says_lower() {
    out=$(node "$SUBJECT" --max 5 "$TREE" 2>&1)
    rc=$?
    [ "$rc" = 0 ] || { fail "expected exit 0, got $rc ($out)"; return; }
    echo "$out" | grep -qF "Lower the baseline to 2" && pass || fail "unexpected output: $out"
}

case_above_baseline_fails_and_lists_files() {
    out=$(node "$SUBJECT" --max 1 "$TREE" 2>&1)
    rc=$?
    [ "$rc" = 1 ] || { fail "expected exit 1, got $rc ($out)"; return; }
    echo "$out" | grep -qF "comments: 2, baseline 1." &&
        echo "$out" | grep -qF "1  packages/a/src/one.test.ts" &&
        echo "$out" | grep -qF "1  scripts/two.mjs" && pass || fail "unexpected output: $out"
}

case_missing_max_is_usage_error() {
    node "$SUBJECT" "$TREE" >/dev/null 2>&1
    rc=$?
    [ "$rc" = 2 ] && pass || fail "expected exit 2 without --max, got $rc"
}

echo "Running check-vitest-disables.mjs tests..."
run case_at_baseline_passes                   case_at_baseline_passes
run case_below_baseline_passes_and_says_lower case_below_baseline_passes_and_says_lower
run case_above_baseline_fails_and_lists_files case_above_baseline_fails_and_lists_files
run case_missing_max_is_usage_error           case_missing_max_is_usage_error

echo
echo "Results: ${PASS} passed, ${FAIL} failed."
if [ "$FAIL" -gt 0 ]; then
    exit 1
fi
exit 0
