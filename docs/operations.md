# Run and recover the swarm

## Operating model

One coordinator owns a dedicated clone on `develop`. It assigns each task a separate checkout on `issue/N-task-id`. Agents have exclusive use of those worktrees. Avoid manual edits, branch switches or other automation there. People own product decisions, access and release authorization. No worker merges or deploys.

Claude Code proposes the assignment. Codex checks its source lines and challenges the failure case. Either client can write. The other reviews a snapshot of the changed files. Live tools allow listing, searching, reading, editing, writing and running approved checks. Review sessions receive no writing tools. Git operations belong to the coordinator.

An approval is tied to the task, dependency evidence, tracked sources and guidance. After an unrelated merge into `develop` the supervisor can replay a finished task and recheck it. Changed evidence triggers discovery again. A changed candidate needs review again. Each discovery or implementation round gets an initial attempt and at most two repairs. An unsupported product decision stops that task.

Discovery, audit and review each allow up to two retries for invalid JSON. A fenced object is accepted. An ambiguous reply with two decisions is rejected. Retries survive a restart and use the same provider. A formatting error from an auditor or reviewer never consumes the author's repair budget. A writer may finish with a plain-text note. An explicit `{"blocked":"reason"}` stops work. Otherwise the coordinator collects the edits and requires independent review and verification.

## Commands

Use `node swarm.mjs` followed by the command. Replace `TASK` with a queue ID. Start with one task and publication off.

| Command | Effect |
| --- | --- |
| `demo` / `example` | Run the disposable rehearsal or print its issue text. |
| `list` / `status` | Inspect the queue, active assignments, saved progress and blockers. |
| `issue TASK` / `brief TASK` | Print issue text or preview the assignment. A preview grants no approval. |
| `inspect TASK` | Print the evidence packet from the committed revision for a privacy and scope check. |
| `doctor` | Check subscriptions, GitHub CLI, Docker and the synchronized checkout. |
| `prepare` / `smoke` | Build the image for HEAD and exercise its offline control. |
| `discover TASK --live` | Run discovery and independent review only. |
| `start TASK --live` | Continue from the current checkpoint through the verified local commit. |
| `start --jobs 2 --live` | Run eligible automated tasks with two slots. The limit is three per clone. |
| `report TASK` / `scope TASK` | Inspect the local job, evidence and usage, or the branch and changed paths. |
| `pause` / `resume --live` | Pause between phases or continue a paused or interrupted batch. |
| `stop` | Cancel active sessions and stop starting new work. A synchronous Git step may finish. |
| `retry TASK` | Reset a blocked task's repair budget after resolving the blocker. Run `start TASK --live` next. |
| `refresh TASK` | Accept a reviewed local commit on the task branch and replay it on synchronized `develop`. |
| `publish TASK` | Recheck a ready commit, push it and open its PR into `develop`. |
| `close TASK` | Retire the clean task checkout after acceptance. The branch remains. |

`start` without IDs selects **all** eligible automated tasks. `--jobs` controls concurrency, not the total number. `--retry-minutes 15` allows one cooldown and retry after a quota interruption. `--publish` on `start` or `resume` authorizes delivery for the batch. Repeat it on an exited batch's resume only if still authorized. Without it, review the result before publishing.

## When a job stops

1. Run `node swarm.mjs status` and `node swarm.mjs report TASK`. Check the last phase, issue, evidence and worktree before retrying.
2. For a subscription limit or missing login, restore access or wait for the allowance to return. Use `resume --live`. Do not copy credentials into prompts or the repository.
3. For an unresolved product question, update the reviewed specification and record the decision. For an implementation failure, inspect the failing example before requesting another attempt. Keep the original assertion.
4. If Git reports a conflict, stop the coordinator and preserve local work before recovery. Never remove an active lock. Inspect the worktree and follow the task-specific diagnostic. If a reviewed commit needs to be accepted, synchronize the dispatcher, run `refresh TASK`, then resume. Do not force-push or overwrite another checkout.
5. If a push succeeded and the PR did not open, inspect the remote branch and existing PRs before retrying publication. A different remote commit needs investigation.

## Changes requested after publication

`published` records the commit the coordinator delivered. The automatic loop ends there. `retry` and `start` cannot rewrite a published branch. Handle review fixes on the same PR with a separate agent checkout, even if the original task worktree has already been closed.

1. Stop the coordinator and inspect `node swarm.mjs report TASK`. Match the PR, issue, target branch and current head against the report. Investigate extra commits before continuing. For a merged PR, start a new issue. For a closed, unmerged PR, first confirm that the original branch still exists and the PR should reopen.
2. Give the review comments, original acceptance criteria and exact head to a discovery agent. Have another agent validate the proposed fix. If scope or requirements changed, get the plan reviewed again before editing.
3. Use a clean, separate clone. For example, run `git clone --branch issue/1-words-01 REPO_URL review-fix`, enter that directory and confirm `git rev-parse HEAD`. Keep one writer on that branch. Add a failing regression and a small commit ending in the original issue number. The coordinator's saved worktree and job files stay untouched.
4. In an isolated checkout, run `npm run verify` and `node swarm.mjs prepare`. Fetch the comparison branch with `git fetch origin refs/heads/develop:refs/remotes/origin/develop` and run `node swarm.mjs smoke --branch issue/1-words-01 --base origin/develop` with the actual branch. Have a fresh reviewer check the cumulative diff and test evidence. Leave the original delivery receipt intact and record the revised commit and verification in the PR.
5. Once authorized, fetch again, confirm the remote head is unchanged and push only the new commits with `git push origin HEAD:refs/heads/issue/1-words-01`, substituting the actual branch. Stop on divergence. Never force-push. Check the existing PR's CI before merging. The local report still describes the initial delivery.

## Usage and cost

```sh
node swarm.mjs usage
node swarm.mjs usage WORDS-01
node swarm.mjs usage --month 2026-12
```

The report groups calls by task, issue and model, including failures and pending attempts. It distinguishes missing counters from zero. The coordinator uses CLI estimates when supplied. For optional rate estimates, pin a model and add its ID under `prices` in `agents/project.json`. Supply integer nanodollars per token under `input`, `output`, `read`, `write` and `hour` for uncached input, output, cache reads, short cache writes and one-hour writes. One USD per million tokens equals 1,000 nanodollars per token. Use `maxInput` to exclude requests above a pricing threshold.

```sh
node swarm.mjs usage --month 2026-12 --claude-usd 30 --codex-usd 20
```

The amounts above are examples. Supply only the share of each subscription attributable to this project. The tool distributes whole cents across that month's priced calls by relative estimates. It refuses to allocate if that provider has missing prices. Allocation is an accounting convention. Check your invoices for actual charges. A published PR includes an aggregate usage line, never the monthly budget.

## Data and trust

- Use an isolated development account, trusted checkout and reviewed CLI settings. Sign in with each provider's subscription. No API credentials are required by the starter. Personal CLI features and provider availability vary. Inspect enabled tools when updating clients.
- A live session sends selected sources, assignment details and possibly verification diagnostics to its provider. The writer and reviewer can also read tracked repository files, visible worktree files and installed packages. Keep private data, credentials and real customer records out of scope and out of the clone. Tool limits supplement OS isolation.
- Verification builds from the committed base and sends changed text over standard input to disposable Docker containers. The containers have no host mounts or network and run as a non-root user. Image builds and CLI sessions have different permissions. Review all changes to tools, workflows and verification settings before running them.
- The coordinator disables Git hooks on its final and temporary commits. Put mandatory project checks in the verifier and CI. The image build stores a temporary archive on disk, so allow free space for the uncompressed tracked files.
- Private records live under `agent-swarm/` and `swarm-leases/` in the Git common directory. Job records can contain source text and diagnostics. Usage records contain counters and status. Protect the entire directory. Never publish raw session files or approve work by editing a checkpoint.
- CI checks PR structure, task paths and the receipt format. A receipt identifies local evidence but cannot prove who reviewed it. Protect both shared branches, require passing **Swarm checks** and an independent review, and restrict who can change workflow and agent policies. The kit does not change repository settings.
