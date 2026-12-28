# Agent evals

These suites run the real agent with real models and check what it did. They
show whether a change to a prompt, a tool description, a model or the agent loop
made it better or worse.

They run on your machine. CI only checks that you ran them.

## When you change something

1. See what your change needs:

   ```sh
   pnpm --filter @tulipfarm/evals eval:status
   ```

2. If you added a behavior, add a case for it in `suites/regression/` first.
   Never change a case only to make it pass.

3. Run the suites and save the scores. You need a disposable Postgres and a
   GitHub login with a Copilot plan (`gh auth login`). Runs use that plan's
   quota.

   ```sh
   export TEST_ADMIN_DATABASE_URL=postgres://postgres:local-postgres@127.0.0.1:5432/postgres
   export TULIPFARM_ALLOW_PLAN_ONLY_MODELS=true
   pnpm exec turbo run build --filter=@tulipfarm/evals --filter=@tulipfarm/conversations
   pnpm --filter @tulipfarm/evals eval --affected --update-baselines
   ```

4. Commit the changed files in `baselines/` and add the line to your pull
   request:

   ```
   Evals: shared set 98% before, 100% after on GPT-6.1 Sol; 100% on both for Claude Sonnet 5.6
   ```

   If no model will behave differently, write `Evals: none, <reason>`.

Run the evals last. Each saved score carries a mark of the prompt, tool, model
and agent loop files it was measured on, and CI fails if they changed since.

## When a case gets worse

The run lists the cases and does not save that suite's scores. Run them on
`main` too: if they fail there as well, your change is not the cause. Otherwise
fix the change. If a maintainer agrees to the drop, save it with
`--accept-drop <case>` and name the case and the reason in the `Evals:` line.

A small dip within a suite's tolerance passes, but the higher score stays as the
bar, so small dips cannot add up.

## What runs

| Options                                   | Suites                                                          | When                                                                          |
| ----------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `--affected`                              | The 20-case shared set, plus the sets for the files you changed | Each change                                                                   |
| `--full`                                  | All six regression areas                                        | Before a release, if anything the evals cover changed since the last full run |
| `--full` with `EVALS_MODELS=<catalog ID>` | All six regression areas on that model                          | Adding or replacing a model                                                   |
| `EVALS_SUITES=<name>`                     | One suite, such as `piece-drafting`                             | A prompt section that has its own set                                         |

`suites/affected.ts` lists the files the evals cover, the suites each one needs,
and the models that are scored. Add a new prompt or tool file there. The holdout
suite, `regression-holdout`, is for a final check. Never tune a prompt on it.
