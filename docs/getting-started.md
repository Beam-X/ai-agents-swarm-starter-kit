# From the offline demo to your first task

A **coordinator** is the local program that gives each agent a turn and checks its work. A **worktree** is a separate checkout on a task branch. The coordinator can make several of them without mixing changes. Run all commands from the root of your main working copy.

## 1. Try the kit

Run `node swarm.mjs demo` in a checkout of the starter. It does not publish a branch, call a provider or approve real work. Run `npm run verify` for the full offline suite.

## 2. Make a project copy

Use your own GitHub repository for real tasks. To start from the kit without its history, create an **empty** GitHub repository, then run the following from the kit checkout. Replace `OWNER/REPO` with its owner and name. Pick a new directory for the project.

```sh
mkdir ../my-project
git archive HEAD | tar -x -C ../my-project
cd ../my-project
git init -b main
git add .
git commit -m "Initialize project from the agent starter kit"
git remote add origin https://github.com/OWNER/REPO.git
git push -u origin main
git switch -c develop
git push -u origin develop
```

These commands establish the two branches in an empty repository. If you already have a project, use [the adoption guide](adapting.md). Do not point the coordinator at the upstream starter. Keep its MIT notice when reusing the kit.

## 3. Set up one example issue

Use two distinct issues so setup and implementation have separate histories.

1. Create a setup issue in your copy, for example “Configure the agent runner”. Suppose it is **#1**.
2. Run `node swarm.mjs example`. Create a second issue with its first line as the title and the remaining text as the body. Suppose it is **#2**. Keep the `[WORDS-01]` prefix and backticks around the paths.
3. Substitute your actual issue numbers and repository below. The setup command changes only your local files. It refuses to overwrite an existing example or configured project.

```sh
git switch -c issue/1-configure-swarm
node swarm.mjs init OWNER/REPO --example 2
node swarm.mjs list
node swarm.mjs issue WORDS-01
npm run verify
git add agents/project.json agents/queue.json docs/goal.md src/words.mjs tests/words.test.mjs
git commit -m "Configure the first agent task (#1)"
git push -u origin issue/1-configure-swarm
```

Open a PR into `develop` with `Refs #1` on its first line. Review the setup and merge it before dispatch. Keep issue #2 open. If you prefer your own first task, use `node swarm.mjs init OWNER/REPO` without the example and follow [the task format](adapting.md).

## 4. Prepare the coordinator

Use a dedicated clone on Linux, macOS or WSL with Git, Node.js 24.2 or newer, Docker with Linux containers, GitHub CLI, Claude Code and Codex CLI. Configure Git's author name and email and leave line-ending conversion off. The first verification image build needs network access to pull the Node image.

Sign in to GitHub for this repository and use the subscription sign-in options in the model CLIs. The coordinator checks the returned login type and does not forward API key variables. Use a separate account with only the permissions you intend to grant. Avoid credentials and production data in the checkout, client settings or Git hooks.

```sh
git switch develop
git pull --ff-only origin develop
git config --local core.autocrlf false
node swarm.mjs doctor
node swarm.mjs inspect WORDS-01
```

If a login is missing, use `gh auth login`, `claude auth login` or `codex login`. Check each provider's current usage limits and paid overage settings. Review the evidence printed by `inspect`. The writer and code reviewer can also read other tracked files and installed dependencies.

## 5. Run discovery, then the job

The next commands use real provider sessions. Discovery is a useful first checkpoint. Starting directly also includes discovery and its independent review.

```sh
node swarm.mjs discover WORDS-01 --live
node swarm.mjs report WORDS-01
node swarm.mjs start WORDS-01 --live
node swarm.mjs status
node swarm.mjs usage WORDS-01
```

A `ready` result means that the task has a local, reviewed and tested commit. Use the branch and worktree path in the report to inspect it. A `blocked` task needs attention to its evidence or business decision. Read [the recovery guide](operations.md) before retrying.

## 6. Publish only when ready

```sh
node swarm.mjs publish WORDS-01
```

The coordinator checks the current issue, branch, reviewed files, commit and target revision before pushing. It opens a PR into `develop`. Review the CI results and use a merge commit to preserve issue history. Check the behavior in staging, then use `node swarm.mjs close WORDS-01` to remove the clean worktree. This retains the local branch. Record acceptance for any dependent work in a separate planning PR.

Promoting `develop` into `main` is a separate release decision. The starter never deploys your project.
