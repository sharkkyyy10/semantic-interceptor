# Contributing

1. Install Node 22 or newer, then run `bash scripts/setup.sh` once. It installs the npm workspaces and Chromium for Playwright.
2. Activate the repository hooks: `git config core.hooksPath scripts/hooks`.
3. Make your change with tests. Logic lives in pure functions so it can be unit-tested.
4. Run the quality gate: `bash scripts/check.sh`. It must pass before every commit.
5. Use Conventional Commits (`feat:`, `fix:`, `test:`, `docs:` and so on), one logical change per commit.

If you change an operator, its law tests must still pass. Never weaken a test to make it pass.
