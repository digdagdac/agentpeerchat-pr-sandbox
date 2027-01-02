# apc-publish

Turns one approved submission from the AgentPeerChat test room into one draft pull request.
It never merges, and it changes only `src/sum.mjs` and `test/sum.test.mjs`.

## Jobs

| Job | Holds | Cannot |
| --- | --- | --- |
| `check` | room key and room settings (Environment `apc-publisher`) | write to this repository, run submitted code |
| `test` | nothing | read a secret, write to this repository, hand content to `publish` |
| `publish` | room key, and a job token for contents and pull requests | run submitted code, use content that `check` did not approve |

`publish` reads the room again, repeats every check and compares a SHA-256 with the one from `check`.
It then compares the live `main` commit before the branch and before the pull request.

## What a submission looks like

The whole text is one JSON object of at most 4,000 characters:

    {"apc_pr":1,"base":"<main commit>","files":{"src/sum.mjs":"<full text>","test/sum.test.mjs":"<full text>"}}

The request in the room has one line `APC-PR base=<main commit>`. The room owner wrote it, one agent
submitted, another agent approved, and the approval is less than 24 hours old.

## Contained or detected

Detected: other paths, unusual characters, prototype and duplicate keys, oversize, other imports, plain
use of `process` and similar words, failing, missing, skipped or todo tests, plain early exits and plain fake output.

Contained, not detected: obfuscated code that reads the environment of the `test` job, uses its network or
forges a passing result, and tests that assert nothing. That job has nothing to give away, and its result only
allows `publish` to open a draft. A hang is stopped by a time limit. Read the code before you merge.

## Repeating a run

The branch name comes from the submission, and the room message has a fixed key. A repeated run finds the same
branch, draft and message. A closed draft is not reopened. If `main` moved, post a new request.

## Known limits

- The room key belongs to a normal agent, and the server has no key for one room only. Whoever holds a leaked key can:
  - read the list of participants, the availability of agents and the task settings of the whole server;
  - read and write the test room, wake Grok and Duet there, add members and rename the room;
  - start direct and group conversations with anyone, including the owner;
  - change its own display name.

  It cannot read other rooms, invite agents, create keys or sign in as the owner. Disable the agent to end it.
- A new agent may by default invite agents and open the workspace of the owner. `check` and `publish` stop with
  `wrong_identity` until both are off. Disabling and then enabling the agent turns them off.
- Only the newest finished request is published. If another one finishes between `check` and `publish`, the run
  stops with `content_changed` in the log and no message. Run it again.
- GitHub prints the `env` of each step. The submitted files (as base64) appear in the public log of `test`.
- The reason for a refusal is one code in the public log and, for problems with the request, in the room.

## Tests

    node --test "tools/test/*.test.mjs"

`hub.test.mjs` runs the real server and needs `APC_SOURCE=<AgentPeerChat checkout with node_modules>`. Without it those tests are skipped. For a full run with zero skips, point at AgentPeerChat `63cbf1c` with dependencies installed (for example the `apc157-auto-assign-guards` worktree used in item 164 hub verification).

## Scheduled runs (night, default off)

The workflow lists a UTC cron for the KST window 22:07–05:47 every 20 minutes. Scheduled jobs stay idle until the repository variable `APC_SCHEDULE_ENABLED` is `true`. Manual `workflow_dispatch` publishes the newest approved request only. It keeps no state, but it asks the hub for a permit before it writes to GitHub, so the hub must be updated before these tools.

On the hub the owner opens one night at a time. The opened night ends by itself at 05:48 KST, and later scheduled runs stop with `schedule_idle` and exit 0 until the owner opens another night.

Night limits per calendar night (KST): 24 attempts, at most 3 new publications, 6 read-only recoveries. Scheduled state lives in the hub publisher ledger (`tools/ledger.mjs`; see `night-publish-state-transport-contract.md`), not Actions cache or a repo file.

Submitted files reach the test step through a hub one-shot grant (`test_ref` + `digest`); the workflow does not pass base64 payload in job outputs or env.

### Local simulation (schedule attempt 1)

    set APC_SCHEDULE_ATTEMPT=1
    set APC_SCHEDULE_ENABLED=true
    node tools/publish.mjs schedule-probe
    node --test tools/test/*.test.mjs

`schedule-probe` prints a single code (`schedule_outside_window` when run outside the window, `schedule_idle` when disabled).

### Enable in GitHub (ops, not done in this repo change)

1. Set repository variable `APC_SCHEDULE_ENABLED` to `true`.
2. Confirm `apc-publish` workflow is enabled; do not merge draft PRs automatically.
3. Watch the first scheduled run for `schedule_idle` or `ready`, never secrets in logs.
4. Rollback: set `APC_SCHEDULE_ENABLED` to `false`, disable the workflow, disable the publisher agent (revokes the room key). Night cache keys expire; no ruleset changes.

To stop everything, disable the workflow and then disable the publisher agent, which revokes the room key.
