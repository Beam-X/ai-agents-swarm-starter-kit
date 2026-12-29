# Contributing to the starter kit

1. Open a focused issue with an observable outcome, exclusions, evidence, allowed paths and a test plan. Inspect existing behavior and have a separate reviewer challenge the plan. For kit maintenance use the issue and review process directly. The live task queue is for the adopting project's work.
2. Start from an up-to-date `develop`. Use one branch named `issue/N-short-description`. Keep commits small and end every subject with `(#N)`. Never commit provider logs, credentials or private data.
3. Add a test for each new behavior and a regression for each fix. Verify a meaningful failure before the fix and a pass afterward. Keep the demo runnable without a login. Run `npm run verify` with Node.js 24.2 or newer and Git. For verifier changes, also run `node swarm.mjs prepare`, `node swarm.mjs smoke` and `node tools/demo.mjs --docker`. The Docker rehearsal uses a configured sample, runs both verification modes and requires rejection of a deliberately broken candidate.
4. Open a PR into `develop` starting with `Refs #N` on its own line. Include the tested revision, results, limitations and a recovery plan. Review the actual diff independently. Keep review fixes on the same branch. Prioritize user-visible defects and supported scenarios.
5. Merge after review and passing checks. Verify staging and record the result on the issue. Release via a separate PR from this repository's `develop` into `main`, referencing an open release issue. Keep task commits by using merge commits.

When changing agent permissions, workflow files or the test runner, explain the new trust boundary. The first PR into any branch that lacks the checker uses the proposed rules and needs close review. Subsequent task checks load the rules from the target revision.
