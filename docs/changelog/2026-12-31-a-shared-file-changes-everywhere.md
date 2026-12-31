# A Shared File Says So On Its Own Pull Request (2026-12-31)

Eleven files (the agent playbook, the shared-clone and commit guards, `agent-workspace.sh` and others) must be the same bytes in Club Arena, World Hub, Commander, commander-shared and workers. The audit that checks this reads main every four hours, so a copy left behind was reported only after the merge, as on December 30.

A pull request here that changes one of them is now compared with the other repositories inside the required check, using Club Arena's own list and script. A repository passes with its main or with an open pull request that carries the same bytes, so the five can merge in any order. The failure names the command that opens the missing pull requests. The rule and its test live in Club Arena: `scripts/ci/shared-files-match.mjs` and `tests/a-shared-file-changes-in-every-repository.law.test.ts`.
