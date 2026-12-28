# Adapt the kit to your project

Keep the coordination code together until you need to update multiple independent projects. The sample is separate from the live queue so it cannot start by accident.

## Existing projects

Start on an issue branch in a clean clone. Bring over `swarm.mjs`, `tools/`, `agents/`, `checks/` and `examples/word-count/`. Merge the package scripts, ignore rules, agent guidance and CI into your existing files. Preserve your repository's own policies and license. Use Node.js 24.2 or newer to run the coordinator. Keep the two headings `## Feature tests` and `## Limits` in `AGENTS.md` because the coordinator includes those sections in the coding prompts. Keep the verification playbook and sample for the offline tests.

Leave a CommonJS project's package type in place. The coordinator and example use `.mjs`, and the offline demo writes a separate package manifest in its temporary checkout. Keep your existing application tests in CI. The starter can only verify the layouts and dependencies supported by its test runner and image.

Customize `tools/swarm/Dockerfile` for project builds. The Docker rehearsal uses [the example Dockerfile](../examples/word-count/Dockerfile) in its temporary checkout, so project dependencies and lockfiles stay separate. Run `node tools/demo.mjs --docker` to check that path. The rehearsal passes `DOCKER_HOST`, `DOCKER_CONTEXT` and `DOCKER_CONFIG` to the Docker client and defaults to your original `~/.docker` directory. The offline demo ignores those settings.

The default layout uses `src/` for application code, `tests/` for project tests and `checks/` for tests of the coordinator itself. Use dedicated writable directories. Keep agent configuration, CI, tests of the coordinator and business decisions outside those directories. The coordinator expects a GitHub origin and the branches `develop` and `main`.

When the target branch has no `tools/check-pr.mjs`, CI warns and loads the proposed rules for that first adoption PR. This also applies to the first release from `develop` into an existing `main`. Have a separate reviewer inspect the proposed workflow, rule loader, test adapter and permissions before merging. Once the target has a checker, CI loads it from the exact target revision, even if the PR modifies or removes it.

## Configuration

| File | Purpose |
| --- | --- |
| [project.json](../agents/project.json) | Set the exact GitHub repository, permitted top-level directories, client model overrides and optional rates. |
| [queue.json](../agents/queue.json) | One reviewed entry per task. The starter has none. |
| [state.json](../agents/state.json) | Record accepted prerequisites and blocked tasks. Each value is an evidence link or a concrete reason. |
| [mutations.json](../agents/mutations.json) | Optional named, deliberate defects for tasks that test existing behavior. |
| [verification.md](../agents/playbooks/verification.md) | Guidance for the writer and independent reviewer. Add other playbooks as needed. |

`node swarm.mjs init OWNER/REPO` sets the repository once. The live coordinator checks both fetch and push URLs against it. A CLI model value of `default` omits the model flag. To pin one, replace it with an ID that your signed-in CLI accepts. Model names and rates are separate choices.

## Describe a task

Start with the complete [word-count entry](../examples/word-count/task.json). Put the edited object inside the array in `agents/queue.json`. A planning agent can prepare this change. Review evidence, permissions and acceptance cases before merging it.

- Give the task a stable uppercase ID such as `TEXT-02` and the number of its own open issue. Keep the planning PR on a different issue.
- Describe the user, desired outcome, inputs and a testable result. Keep acceptance expectations independent of the proposed code.
- Pick `claude` or `codex` as `writer`. The other client reviews the code. Discovery always starts with Claude and gets a separate Codex audit.
- Use individual files or subdirectories such as `src/parser` for `scope`. Each automated path must be under a writable root. Keep unrelated tasks disjoint. Deleting files, changing permissions, editing hidden files or changing tool settings needs a separate maintenance change.
- Put tracked product rules and relevant code under `automation.required`. Both agents must cite every required file by line and exact excerpt. Put optional tests and callers under `automation.context`. Run `node swarm.mjs inspect TASK` before dispatch. Automated tasks reserve space for the coding handoff and allow 33,744 characters in the serialized packet. Investigations without `automation` allow 85,000. If the check names oversized files, select fewer sources or add a smaller, sanitized contract.
- Name every test file under `automation.tests`. Each must exercise the change. A protected test outside scope must already be in the evidence. Use the same test paths in the reviewed assignment.
- Set `automation.check` to the behavior to verify and `automation.commit` to a short imperative subject. The coordinator appends the issue reference.

Run `node swarm.mjs list` to validate the queue. Then use `node swarm.mjs issue TEXT-02` to print the title and body for the assigned issue. Copy the full objective, acceptance text and backtick-quoted paths. A task refuses a mismatched issue or an issue edited during the run.

For a read-only investigation, omit `automation`, set `scope` to `read-only` and supply `sources` as a list of committed files. Dispatch with `discover TASK --live`. For a business decision, use `role` of `human`, `writer` of `null`, `scope` of `read-only` and no automation. Other tasks can name its ID in `dependencies`. Record the decision under `accepted` before dispatching dependent tasks.

```json
{
  "accepted": { "POLICY-01": "Decision recorded in docs/product.md at the reviewed revision" },
  "blocked": { "TEXT-02": "Waiting for examples of quoted text" }
}
```

Only use IDs that exist in the queue. Keep each ID in one register at most. A dependency becomes available after acceptance is recorded. A successful local test alone does not establish product acceptance.

## Choose a negative control

**Feature or bug fix.** Use `"control": "base"`. The verifier first checks the candidate. A fresh container then runs the new tests, helpers and fixtures from `tests/` against the original implementation. Each required file needs a named test that fails on the base. Prefer an assertion on the result. Exceptions inside a test also count, including calls to missing methods and access to missing result fields.

When a changed module or export is missing at load time, the verifier retries with a throwing stub in the test process. It keeps existing exports and allows up to 16 missing modules or names per file. Exercise the API because importing a function or only checking its type can pass with the stub. Unrelated import errors, setup failures, empty test files, timeouts and skips do not count.

**Existing coverage.** Keep original test names and behavior. When a test file changes, the verifier also runs the original cases against the new code. A helper or fixture change triggers a comparison across the whole test directory. The verifier runs up to four files in parallel and records the candidate cases during the suite run.

The verifier ignores previously skipped and pending cases when comparing versions. Required test files must run without skips. Removing or disabling an active case, breaking an assertion or throwing in an original case requires a separate planning review and a reason on the issue. Put a list like this at the top level of the task and regenerate the issue text before dispatch.

```json
{
  "retiredTests": [
    { "path": "tests/prices.test.mjs", "name": "rounds each item", "reason": "The approved rule now rounds only the invoice total." }
  ]
}
```

The path must be assigned and named in `automation.tests`. The writer and reviewer see the exception, and the published PR includes the case and reason. Unused exceptions fail verification. Add a replacement test for the approved behavior.

If a function is renamed or removed, keep its original test name in `retiredTests`. When replaying that file, the verifier can supply a throwing stub for the missing export in a changed implementation file. It checks every original case against the approved names. Other failures and errors in setup still stop verification. The candidate tests run against the real implementation.

**Tests for existing behavior.** Describe one precise defect in `agents/mutations.json` and set `automation.control` to its key. This example applies to the sample counter before the whitespace change.

```json
{
  "extra-word": {
    "path": "src/words.mjs",
    "find": ".length",
    "replace": ".length + 1"
  }
}
```

The match must occur once. Only the disposable copy is changed. Each required test file must catch the deliberate error. Review the failing assertion to ensure it proves the intended behavior. `npm run mutations` is a separate self-test with two fixed examples.

## Use another language or test framework

The coordinator is JavaScript. The included project adapter supports Node tests named `tests/**/*.test.js`, `.test.mjs` or `.test.cjs`. The runner reports unsupported JavaScript and TypeScript `.test` and `.spec` files, including those outside `tests/`. It excludes dependencies, generated `dist/` and `coverage/` output, the bundled example and the coordinator checks run by `npm test`.

For legacy evidence or tests with a separate runner, review an `"otherTests": ["legacy/**", "web/login.spec.ts"]` entry in `agents/project.json`. Use an exact repository-relative path or a directory followed by `/**`. The runner reports how many unsupported files it skipped. It still runs supported tests under `tests/` and rejects undeclared layouts. Keep the active external suites in CI. Only tests run by this adapter can verify an automated task.

For another stack, change the following together in a reviewed tools PR.

1. Teach [the planner](../agents/plan.mjs) and [discovery validator](../agents/discovery.mjs) the test path conventions. Update the writable roots and the protected settings in [the candidate check](../tools/swarm/candidate.mjs).
2. Adapt [the test runner](../tools/testing.mjs) and [container checks](../tools/swarm/check-candidate.mjs). Keep the commands in trusted code. Require a real assertion failure for the negative run.
3. Install pinned dependencies during [image construction](../tools/swarm/Dockerfile). The live test containers have no network. Adapt [the sandbox](../tools/swarm/sandbox.mjs) and [workspace tool list](../tools/swarm/workspace.mjs) if you need additional checks.
4. Add success, defect, setup failure, skipped-test and scope tests. Keep the offline demo isolated from your live queue. Update CI and verify the first small task before increasing concurrency.
