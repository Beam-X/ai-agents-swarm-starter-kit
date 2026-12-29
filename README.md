# AI Agents Swarm Starter Kit

**Rebuild legacy software one verified change at a time.** The goal is to support rebuilds across languages and frameworks. Today the kit coordinates a team of agents on a scoped JavaScript task. One agent studies the evidence, another checks the plan, and a writer and reviewer work through a tested change. You decide what to preserve or change and when to publish.

[Try it offline](#try-it-offline) · [Set up a project](docs/getting-started.md) · [Run the swarm](docs/operations.md) · [Adapt the kit](docs/adapting.md)

## What works today

- The verifier runs Node’s built-in test runner on JavaScript under `tests/`. The image has no installed project dependencies.
- Live tasks use GitHub issues, `develop` for staging and `main` for releases. They require Docker, GitHub CLI and subscription sign-ins for both Claude Code and Codex.
- You select the tracked source files and approve a task queue. The kit checks changes against that repository. Mapping a separate legacy system, recording its behavior, comparing outputs and migrating data are future work.

## Try it offline

Use **Node.js 24.2+** and **Git** on macOS, Linux or WSL. There is no dependency install, model login or API key for this exercise. These commands use the release on `main`. If you're reviewing the first release, follow the [PR checkout instructions](https://github.com/Beam-X/ai-agents-swarm-starter-kit/pull/2) instead.

```sh
git clone https://github.com/Beam-X/ai-agents-swarm-starter-kit.git
cd ai-agents-swarm-starter-kit
node swarm.mjs demo
```

The example starts with a word counter that only recognizes spaces. Paste three words separated by a tab and a newline and it counts one. The assignment is to fix that without breaking existing behavior.

The demo uses scripted agent replies. It creates a real, temporary Git repository, edits the implementation and test in a separate worktree, and runs the new test twice. First it must pass with the fix. Then the same assertion must fail on the original code. Look for these lines near the end.

```text
✓ New and existing tests pass.
✓ The new assertion fails on the original code.
✓ Ready on issue/1-words-01 · Count words across tabs and line breaks (#1)
```

The temporary repository is removed automatically. Your checkout stays untouched. Open [the sample task](examples/word-count/task.json) to see how the goal, permitted files and success criteria fit together.

## How a task moves through the swarm

| Step | Who acts | What lets the task advance |
| --- | --- | --- |
| Discover | Claude Code | A proposed assignment with exact source citations, success and failure cases, and named tests |
| Challenge | Codex, in a fresh session | An independent trace through the evidence and a counterexample |
| Implement | Claude Code or Codex | Changes inside the approved paths in a dedicated Git worktree |
| Review | The other client | Approval of the exact change, including the test assertions |
| Verify | The local coordinator | Passing project tests and a failing control that proves the tests can catch the defect |
| Deliver | The local coordinator | A local issue-linked commit. Explicit publication opens a pull request into `develop`. |

A missing decision blocks that task. A failed review or check allows up to two repairs. Independent tasks can run in parallel. Tasks that touch the same files take turns.

## Use it for your own project

The live runner uses the Claude Code and Codex CLIs, GitHub CLI and Docker. It checks subscription sign-in and requires `--live` before requesting a model. Live requests consume your account allowances. The kit starts with an **empty queue** and **no target repository**.

1. [Create your own copy and configure the repository](docs/getting-started.md). Try one small issue first.
2. Describe the outcome in a GitHub issue. Add a reviewed task with its evidence and allowed paths to [the queue](agents/queue.json).
3. Inspect the inputs, start the task and check the report. The default run stops at a local commit. Publication is a separate choice.

The included verifier runs JavaScript tests with Node’s built-in test runner. For a different stack, keep the workflow and [replace the project checks and image](docs/adapting.md).

## Useful commands

| Command | Purpose |
| --- | --- |
| `node swarm.mjs help` | See the main commands |
| `node swarm.mjs example` | Print a sample issue title and body |
| `node swarm.mjs list` | See queued tasks and active worktrees |
| `node swarm.mjs status` | Check progress and blockers |
| `node swarm.mjs usage` | See recorded tokens and available estimates per task |
| `npm run mutations` | Introduce two deliberate defects in disposable copies of the example |
| `npm run verify` | Run the kit tests, project suite, mutations and offline demo |

## Before live use

Use a dedicated clone and a development account without production credentials. Review the sources before sharing them with model providers. Keep one writer per worktree. The coordinator handles Git and only publishes when authorized. There is no automated merge or deployment.

See the [operations guide](docs/operations.md) for permissions, usage estimates and recovery. See [CONTRIBUTING.md](CONTRIBUTING.md) to work on the kit itself.

## License

[MIT](LICENSE) © 2026 Beam-X and contributors.
