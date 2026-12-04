#!/usr/bin/env bash
# Test harness for scripts/check-vitest-disables.mjs (#2056).
#
# Builds a small fake repo with two vitest disables (one in a rule list), a
# disable of another rule, prose naming both, a rule-less disable outside the
# test files, and copies in skipped places. Then checks the count, the exact
# baseline (above and below both fail), multi-line and same-line directives,
# rule-less disables in test files, the default root and the usage errors.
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
TREE=""
trap 'rm -rf "${TREE:-}"' EXIT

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
    echo "/* ${D} */" >>"${TREE}/scripts/two.mjs"
    echo "// ${D}-next-line vitest/no-conditional-expect" >"${TREE}/packages/a/node_modules/x/skip.js"
    echo "// ${D}-next-line vitest/no-conditional-expect" >"${TREE}/packages/a/dist/skip.js"
    echo "// ${D}-next-line vitest/no-conditional-expect" >"${TREE}/packages/a/src/notes.md"
}

teardown() {
    rm -rf "$TREE"
    TREE=""
}

run() {
    CURRENT_CASE="$1"
    shift
    setup
    "$@"
    teardown
}

# check <max> <expected rc> <expected text>: runs the checker on the tree.
check() {
    out=$(node "$SUBJECT" --max "$1" "$TREE" 2>&1)
    rc=$?
    [ "$rc" = "$2" ] || { fail "expected exit $2, got $rc ($out)"; return; }
    echo "$out" | grep -qF -- "$3" && pass || fail "expected '$3' in the output, got '$out'"
}

# --- Cases -----------------------------------------------------------------

case_at_baseline_passes() {
    check 2 0 "comments: 2, baseline 2."
}

case_below_baseline_fails_and_names_the_new_max() {
    check 5 1 'Set `--max 2`'
}

case_above_baseline_fails_and_lists_files() {
    out=$(node "$SUBJECT" --max 1 "$TREE" 2>&1)
    rc=$?
    [ "$rc" = 1 ] || { fail "expected exit 1, got $rc ($out)"; return; }
    echo "$out" | grep -qF "comments: 2, baseline 1." &&
        echo "$out" | grep -qF "1  packages/a/src/one.test.ts" &&
        echo "$out" | grep -qF "1  scripts/two.mjs" && pass || fail "unexpected output: $out"
}

case_multi_line_directives_count() {
    printf '/* %s\n   vitest/no-conditional-expect */\n/* %s no-console,\n   vitest/x */\n' "$D" "$D" \
        >"${TREE}/packages/a/src/multi.test.ts"
    check 4 0 "comments: 4, baseline 4."
}

case_two_directives_on_one_line_count_twice() {
    echo "/* ${D} vitest/a */ foo(); /* ${D} vitest/b */" >"${TREE}/packages/a/src/same.ts"
    check 4 0 "comments: 4, baseline 4."
}

case_rule_less_disable_in_test_file_fails() {
    printf '/* %s */\n// %s-next-line\n// %s-line -- reason\n' "$D" "$D" "$D" >"${TREE}/packages/a/src/bare.test.ts"
    mkdir -p "${TREE}/packages/a/src/test-lib"
    echo "/* ${D} -- reason */" >"${TREE}/packages/a/src/test-lib/helper.ts"
    out=$(node "$SUBJECT" --max 2 "$TREE" 2>&1)
    rc=$?
    [ "$rc" = 1 ] || { fail "expected exit 1, got $rc ($out)"; return; }
    echo "$out" | grep -qF "Name the rule" &&
        echo "$out" | grep -qF "3  packages/a/src/bare.test.ts" &&
        echo "$out" | grep -qF "1  packages/a/src/test-lib/helper.ts" &&
        ! echo "$out" | grep -qF "scripts/two.mjs" && pass || fail "unexpected output: $out"
}

case_default_root_is_the_scripts_repo() {
    cp "$SUBJECT" "${TREE}/scripts/"
    out=$(cd "${TREE}/packages/a" && node ../../scripts/check-vitest-disables.mjs --max 2 2>&1)
    rc=$?
    [ "$rc" = 0 ] || { fail "expected exit 0, got $rc ($out)"; return; }
    echo "$out" | grep -qF "comments: 2, baseline 2." && pass || fail "unexpected output: $out"
}

case_root_without_scan_dirs_is_usage_error() {
    node "$SUBJECT" --max 0 "${TREE}/nope" >/dev/null 2>&1
    rc=$?
    [ "$rc" = 2 ] && pass || fail "expected exit 2 for a root with no packages/ or scripts/, got $rc"
}

case_missing_max_is_usage_error() {
    node "$SUBJECT" "$TREE" >/dev/null 2>&1
    rc=$?
    [ "$rc" = 2 ] && pass || fail "expected exit 2 without --max, got $rc"
}

echo "Running check-vitest-disables.mjs tests..."
run case_at_baseline_passes                         case_at_baseline_passes
run case_below_baseline_fails_and_names_the_new_max case_below_baseline_fails_and_names_the_new_max
run case_above_baseline_fails_and_lists_files       case_above_baseline_fails_and_lists_files
run case_multi_line_directives_count                case_multi_line_directives_count
run case_two_directives_on_one_line_count_twice     case_two_directives_on_one_line_count_twice
run case_rule_less_disable_in_test_file_fails       case_rule_less_disable_in_test_file_fails
run case_default_root_is_the_scripts_repo           case_default_root_is_the_scripts_repo
run case_root_without_scan_dirs_is_usage_error      case_root_without_scan_dirs_is_usage_error
run case_missing_max_is_usage_error                 case_missing_max_is_usage_error

echo
echo "Results: ${PASS} passed, ${FAIL} failed."
if [ "$FAIL" -gt 0 ]; then
    exit 1
fi
exit 0
