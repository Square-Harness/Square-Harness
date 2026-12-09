# Code languages: rules for scientific code

Not a mode and not offered by name: `mathagent/code_rules.py` appends the rules of a language to the first result of
`read_file`, `write_file` or `replace_text` on a file of that language in a task, chosen by the file's extension.

One file per language in `references/` (`julia.md`, `c-cpp.md`, `freefem.md`, `r.md`). Each file has two parts:

- the rules, up to the `## Sources` heading: what the model sees. Short, imperative, one line per rule, only the
  pitfalls that change a result (silent errors, library conventions) and what cannot be checked in this harness;
  nothing the model already does well (syntax, style);
- `## Sources`: for each rule, where it comes from (repository @ commit, path, lines; or documentation URL and
  section) and the licence, or the words "no existing source" when the rule was written here. Copy lines only from
  MIT sources (with the notice); rewrite the others.

Two more conventions:

- a rule whose truth depends on a version starts with `[since <package> v<N>]` (or carries it next to the part
  that depends on it);
- a run is a valid source when it can be reproduced: write `Executed:` with the code, the tool and its version, and
  the output. Scientific papers are cited with authors, year, title, venue and DOI, only once their metadata (and
  the claim, when the abstract states it) has been checked.
