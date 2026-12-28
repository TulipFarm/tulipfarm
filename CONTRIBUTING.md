# Contributing

Thanks for helping improve TulipFarm. Bug fixes, tests, and documentation fixes
are welcome.

## Find something to work on

Browse open, unassigned
[good first issues](https://github.com/TulipFarm/tulipfarm/issues?q=is%3Aissue%20is%3Aopen%20no%3Aassignee%20label%3A%22good%20first%20issue%22)
and
[help wanted issues](https://github.com/TulipFarm/tulipfarm/issues?q=is%3Aissue%20is%3Aopen%20no%3Aassignee%20label%3A%22help%20wanted%22).
Good first issues are small and suited to newcomers, while help wanted issues
may need more familiarity with the codebase. Read an issue's comments before you
start, in case someone is already working on it.

## Before you start

- For small fixes, open a pull request directly.
- For new features or larger changes, open an issue first so we can agree on the
  approach.
- Report security issues privately; see [SECURITY.md](SECURITY.md).

## Contributor License Agreement

Contributions require a signed Contributor License Agreement (CLA). CLA Assistant
asks you to sign it on your first pull request. We cannot merge a pull request
until the CLA is signed.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Set up the repository as described in [DEVELOPMENT.md](DEVELOPMENT.md).
3. Keep each pull request focused on one change. Commit dependency changes with
   `pnpm-lock.yaml`.
4. Run the checks:

   ```sh
   pnpm lint
   pnpm typecheck
   pnpm test
   ```

5. Open a pull request that explains what changed and why. Add screenshots for
   visual changes.
6. If you changed product code, fill in the `Docs:` line in the description. Say
   what people will notice, or write `Docs: none, <reason>`. We use these lines to
   update the [docs](https://tulipfarm.ai/docs/) after each release.
7. If you changed a prompt, a tool description, the model catalog or the agent
   loop, run the evals and fill in the `Evals:` line.
   [packages/evals](packages/evals/README.md) says how. If you can't run them,
   write `Evals: none, a maintainer needs to run them`.
8. If your change makes a README or an `AGENTS.md` wrong, fix it in the same pull
   request.

## Focused checks while you work

These narrower checks are faster than the full suite, and apart from database
tests none of them need `pnpm dev` or Docker. They do not replace the checks in
step 4, which CI runs on every pull request. Setup for each prerequisite is in
[DEVELOPMENT.md](DEVELOPMENT.md#prerequisites).

| Change               | Command                                                      | Needs                   |
| -------------------- | ------------------------------------------------------------ | ----------------------- |
| README or other docs | `node tooling/check-doc-links.ts [file.md]`                  | Node.js                 |
| `AGENTS.md` files    | `node tooling/check-agent-guides.ts`                         | Node.js                 |
| README or other docs | `pnpm exec oxfmt --check README.md`                          | Node.js, `pnpm install` |
| CLI in `apps/cli`    | `cargo fmt -p tulipfarm-cli --check`                         | Rust                    |
| CLI in `apps/cli`    | `cargo clippy -p tulipfarm-cli --all-targets -- -D warnings` | Rust                    |
| CLI in `apps/cli`    | `cargo test -p tulipfarm-cli`                                | Rust; no Docker needed  |
| One TypeScript test  | `pnpm test:files path/to/file.test.ts`                       | Node.js, `pnpm install` |

Without a file, the link check covers the main guides. Tests that use the
database also need `pnpm infra:up`. For Rust changes, CI also runs
`cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`
and `cargo test --workspace`.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), for
example `fix(api): reject expired invitations` or `docs: clarify setup`.

## License

By contributing, you agree that your contributions are licensed under the
[MIT](LICENSE) and the terms of the CLA.
