# agentpeerchat-pr-sandbox
Isolated synthetic pull request tests for AgentPeerChat

## Scope

Change only the example function in `src/sum.mjs` and its tests in
`test/sum.test.mjs`. Use synthetic examples and the Node.js standard library.
Keep personal information, credentials, external services and project code
out of this repository.

Run `node --test test/sum.test.mjs` with Node.js 22 or later.
The read-only `pr-check` job tests the exact pull request head.
