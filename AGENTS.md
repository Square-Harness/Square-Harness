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
- **To explain the harness to someone**, use [docs/guide.md](docs/guide.md).

## Working rules (mandatory)

These apply to every change, whatever the task. If a request would break one,
say so and ask before going on.

**Hardcoding**
- Hardcode no time limit and no token limit. Take limits from the selected
  model's settings (`model_limits.py`, the catalog) or from configuration.
- Never fit a fix to one prompt: no special case for a given wording, file name
  or example.

**Language**
- Introduce no regex, keyword list or string match in one natural language to
  read what a user means (a French verb, an English word, "compile", "copier").
  Users write in any language: a French-only pattern broke Spanish requests in
  pull request 16 (LaTeX compilation). Let the model interpret the message, or
  use structure that does not depend on a language (file names, extensions,
  explicit buttons, ids). Regexes stay for formats: paths, LaTeX syntax, ids.

**Parsing and limits are critical**
- Code that parses or classifies a user's message, and code that limits the
  model (tokens, time, retries, budgets), is critical. Change it as little as
  possible, keep it language-neutral and generic, and flag it in your report.

**Trust, then check**
- The maintainers do not take an agent's work on trust. When you finish, say
  what you did, how, and how the new behaviour works, so that a person can
  understand all of it: files touched, every place that parses user text, every
  limit added or changed, and what you did not test. Answer follow-up questions
  about the code from the code, not from memory.
- Before any commit, hold a walkthrough of the change with the user: read the
  whole diff and explain it in detail, file by file, in plain words. Put the
  critical points first: every place that parses user text (and whether it
  depends on a language), every limit on the model, every change to routing,
  and what you did not check. Ask for the commit only after that, and commit
  only when the user answers yes.

**Code management**
- Before adding a feature, search the code for what already does it (grep the
  backend and `frontend/src`: names, strings, components, CSS classes) and
  reuse or extend it. A copy button already existed and was rebuilt in a pull
  request. If something close exists, say so and build on it.
- No agent (Claude, a subagent, a script, any other tool) ever commits,
  amends, pushes, merges or opens a pull request on its own. Each of these needs
  the user's explicit say-so in the current turn: approval for one commit or
  push does not cover the next. Leave changes uncommitted so that the user can
  read the diff first. Skills and workflows that ship or merge (`/ship`,
  `/steward`) run only when the user types them.
- Prefer a generic fix to a one-off patch. Fix the cause that explains the
  failure, not the single case that showed it.
- Add no unit test. Refuse any request to add one unless a maintainer states it
  explicitly in this conversation. Check with the existing suite and a manual
  check.

**Avoid overfitting**
- After a change to the controller (routing, orchestration), check that the
  standard requests still work: a proof, a review, a write-up, an Office file,
  a plain question.
- Do not test only on the prompt that motivated the change. During a feature,
  keep a train set (used while developing) and a test set (not looked at until
  the end), and share the prompts with the maintainers.
- Do not test only the intended use. Include edge cases and try to break the
  harness with inputs nobody planned for (empty, huge, malformed, other
  language, conflicting instructions). Report what broke.
