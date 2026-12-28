# Instructions for coding agents

- **To install or start Square Harness**, follow
  [docs/llm-install.md](docs/llm-install.md) from the top. It says what to ask
  the user, how to choose between a local model and a cluster GPU, and how to
  check each step.
- **To change code, tests or documentation**, read
  [docs/llm-development.md](docs/llm-development.md) first: the rules (no push
  without approval), the invariants that protect saved work, and the checks to
  run before you finish.
- Keep the Python suite small. Add a test case only when a maintainer explicitly
  requests one. Verify routine fixes with the existing suite and a focused manual check.
- **Before opening any substantial pull request, test it live.** Anything beyond
  wording or documentation counts, whether or not it touches a prompt. Run the
  real app with a real model, and compare the base with your branch. Cover every
  worker and older path that the change can reach, one neighbouring workflow that
  must stay the same, and a stop then Resume when saved state is involved. Open
  the delivered answers and files: a completed status proves nothing. Say in the
  pull request what you tested live and what you did not.
- **To explain the harness to someone**, use [docs/guide.md](docs/guide.md).
