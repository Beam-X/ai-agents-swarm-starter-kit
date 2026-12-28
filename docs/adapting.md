# Adapt the kit to your project

Keep the coordination code together until you need to update multiple independent projects. The sample is separate from the live queue so it cannot start by accident.

## Existing projects

Start on an issue branch in a clean clone. Bring over `swarm.mjs`, `tools/`, `agents/`, `checks/` and `examples/word-count/`. Merge the package scripts, ignore rules, agent guidance and CI into your existing files. Preserve your repository's own policies and license. Use Node.js 24.2 or newer to run the coordinator. Keep the two headings `## Feature tests` and `## Limits` in `AGENTS.md` because the coordinator includes those sections in the coding prompts. Keep the verification playbook and sample for the offline tests.

The default layout uses `src/` for application code, `tests/` for project tests and `checks/` for tests of the coordinator itself. Use dedicated writable directories. Keep agent configuration, CI, tests of the coordinator and business decisions outside those directories. The coordinator expects a GitHub origin and the branches `develop` and `main`.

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
- Put tracked product rules and relevant code under `automation.required`. Both agents must cite every required file by line and exact excerpt. Put optional tests and callers under `automation.context`. Keep evidence small and sanitized.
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

**Feature or bug fix.** Use `"control": "base"`. The verifier runs the candidate and then runs its tests on the original version of the application in a fresh container. Each named file must fail by assertion there. Use an existing entry point so a missing module cannot be mistaken for a useful regression.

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

The coordinator is JavaScript. The included project adapter supports Node tests named `tests/**/*.test.js`, `.test.mjs` or `.test.cjs`. For another stack, change the following together in a reviewed tools PR.

1. Teach [the planner](../agents/plan.mjs) and [discovery validator](../agents/discovery.mjs) the test path conventions. Update the writable roots.
2. Adapt [the test runner](../tools/testing.mjs) and [container checks](../tools/swarm/check-candidate.mjs). Keep the commands in trusted code. Require a real assertion failure for the negative run.
3. Install pinned dependencies during [image construction](../tools/swarm/Dockerfile). The live test containers have no network. Adapt [the sandbox](../tools/swarm/sandbox.mjs) and [workspace tool list](../tools/swarm/workspace.mjs) if you need additional checks.
4. Add success, defect, setup failure, skipped-test and scope tests. Keep the offline demo isolated from your live queue. Update CI and verify the first small task before increasing concurrency.
