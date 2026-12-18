#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> Running full verification check..."

# 0. Strict-CSP browser test lint guard (no active string-eval wait_for_function)
echo "--> Checking browser test scripts for strict-CSP safety..."
if python3 -c "
import pathlib, sys, tokenize
bad = []
for p in sorted(pathlib.Path('scripts').glob('*.py')):
    with p.open('rb') as f:
        tokens = list(tokenize.tokenize(f.readline))
    for i in range(len(tokens) - 1):
        if tokens[i].type == tokenize.NAME and tokens[i].string == 'wait_for_function' and tokens[i + 1].string == '(':
            bad.append(f'{p}:{tokens[i].start[0]}: active wait_for_function(')
if bad:
    print('Strict-CSP violation: active wait_for_function() found (use browser_test_helpers.poll_until):')
    print('\n'.join(bad))
    sys.exit(1)
"; then
    echo "Strict-CSP browser script check passed."
else
    exit 1
fi

# 1. Shell script syntax
echo "--> Checking Shell script syntax..."
for script in scripts/*.sh; do
    bash -n "$script"
done

# 2. Frontend tests, typecheck, and build (populates embedded assets for prebase-server)
echo "--> Running Frontend unit tests..."
cd "$ROOT_DIR/frontend"
npm test

echo "--> Verifying Frontend TypeScript types..."
npm run typecheck

echo "--> Building Frontend bundle..."
cd "$ROOT_DIR"
./scripts/build.sh --force-frontend --frontend-only

# 3. Rust formatting, lints, and tests
echo "--> Checking Rust code format..."
cargo fmt --all -- --check

echo "--> Checking Clippy lints across workspace..."
cargo clippy --workspace --all-targets --locked -- -D warnings

echo "--> Running Rust test suite..."
cargo test --workspace --locked

echo "==> All verification checks PASSED!"

