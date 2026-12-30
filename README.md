# Square Harness

**A source-available harness for mathematical research with open-weights models.**

Square Harness turns a language model running on your computer, or on a GPU in
your lab, into a research assistant for mathematics. Its core is a simple proof
workflow, **solve → verify → repair when needed**. It keeps the original answer,
reviews the complete proof, and saves every candidate and objection for
inspection. Around it, the same principles serve literature checks, literature
reviews, manuscript reviews, explanations, LaTeX write-ups, the slides of a
talk, figures and numerical experiments.

**Version 1.6.1. Self-host first.** Run the model, harness and workspace on your own
computer or research server. This setup needs no model-provider API key.

<img alt="A request typed on the start page of the Square Harness web app, the proof at work in the notebook, then the reviewed proof in the conversation" src="https://raw.githubusercontent.com/Square-Harness/Square-Harness/main/docs/images/demo.gif">

*A real session with version 1.1, sped up: a request in plain words, the proof
written and then reviewed in the notebook (about three minutes of work), and
the reviewed proof in the conversation. The model here is DeepSeek V4.1 Flash,
through the API trial route.* More at
[squareharness.org](https://squareharness.org/).

## What’s new in 1.6.1

- **Kimi K3.2 Flash.** Choose Flash or Kimi K3.1 Pro from the OpenRouter model menu.
- **Reasoning in Safari.** Click Low, High or Max to set the level without
  closing the model menu.

## Highlights from 1.6.0

- **Follow the work.** Try an example from Tips, then open a worker to see
  its progress, results and any checks still missing.
- **Review a project.** Attach a ZIP of your TeX project. Follow a review
  comment back to the source and export the review as LaTeX or PDF.
- **Work in a local folder.** The [desktop beta](https://squareharness.org/download.html)
  brings Square Code to Mac and Linux. Inspect commands, review edits and
  undo changes from the conversation.

Back up the entire workspace before upgrading. Keep the chat and run files
together. Version 1.5.0 cannot open unfinished work saved by 1.6.0 or later.
Version 1.6.0 cannot resume work started with Kimi K3.2 Flash. Before
downgrading, finish or cancel that work and keep a copy of the updated workspace.

See the [changelog](CHANGELOG.md) for all changes and compatibility notes.

## Quick start

Choose where your model runs:

| Route | Setup | Guide |
| --- | --- | --- |
| **1. Local self-hosting** | Run the model on your computer with Ollama, or another local model server. | [Plan A](docs/llm-install.md#plan-a-local-model) |
| **2. Remote GPU or cluster** | Self-host the model on a lab/remote GPU and connect SH through SSH. | [Plan B](docs/llm-install.md#plan-b-model-on-a-cluster-gpu-reached-by-ssh) |
| **3. API trial only** | Test SH without a GPU using OpenRouter or DeepInfra and a provider API key; selected inputs are sent to the provider. | [Plan C](docs/llm-install.md#plan-c-hosted-ds4-with-a-local-interface) |
| **4. Desktop preview (in development)** | Test the packaged interface for Linux or macOS with a hosted model. | [Desktop guide](docs/guide.md#the-desktop-app) |

**The API route is an optional testing setup.** Local and remote self-hosting
remain the intended ways to run SH with control over the model and research data.

Ask a coding agent (Claude Code, Codex, …) in a terminal:

```text
Install Square Harness following https://github.com/Square-Harness/Square-Harness/blob/main/docs/llm-install.md
```

For local self-hosting by hand, use Python 3.10+ on Linux or macOS with
[Ollama](https://ollama.com) running:

```bash
git clone https://github.com/Square-Harness/Square-Harness.git
cd Square-Harness
python3 -m venv .venv
.venv/bin/python -m pip install -e '.[research]'
ollama pull qwen3.8:27b
mkdir -p ~/research/square-workspace
.venv/bin/square-harness --gui --workspace ~/research/square-workspace
```

PDFs are read with Poppler's command-line programs: install `poppler-utils`
(`brew install poppler` on macOS). The [optional parts](docs/llm-install.md#4-optional-parts)
list what each external program adds.

Your browser opens on the web app. Without `--gui`, the same harness runs in the
terminal:

```text
/prove Prove that every bounded sequence in H¹(0,1) has a subsequence converging strongly in L²(0,1).
/proofs
/proof-report
```

`qwen3.8:27b` (18 GB) with the default 40,960-token context needs a large GPU or
Mac. For smaller machines and other model servers, see the
[install guide](docs/llm-install.md).

## What it does

- **Conversations.** Ask in plain words. The Assistant can answer directly
  or start jobs in the background. Type `@` to choose a skill yourself.
- **Proof**: solve, verify and repair, with every attempt kept.
- **Proof Check**: is this proof correct? A verdict and located issues.
- **Review** and **Typo Check**: a pre-submission report on the statements and proofs
  of a manuscript, and a list of its typos, each correction checked.
- **Literature Check** verifies a citation, locates a result or recommends
  further reading. The report lists the sources consulted. It can also
  compare a reference list with registry records.
- **Literature Review**: a survey of a question through its main results, methods and
  sources, built from verified records.
- **Explanation**: a result, a passage or a whole paper explained from its source.
- **Write-Up**: LaTeX in your own style (a template, or a style learnt from your
  articles), with numbered equations and checked references; from a paper, the
  plan of a talk and then its Beamer slides.
- **Revision** and **TikZ Figure**: a change to a file of your folder, shown line by
  line and reversible, and a figure drawn as a standalone TikZ file.
- **Investigation**: a research plan, several lines of work, and a report linked
  to its evidence.
- **Python Lab**: your computations and plots, run in a Docker sandbox (in the
  desktop app, its own sandbox, no Docker needed). Exploration, Proof and Review use
  the same sandbox for short numerical checks of their own.
- **Projects**: private saved conversations, project notes and research files.

Every job has a bounded budget, can be paused and resumed, and saves what the
model saw and wrote under `.mathagent/` in your folder. The
[guide](docs/guide.md) explains each skill and how it is built.

## The web app

A conversation opens on a start page that shows what the skills do.
Each skill at work has a card in the conversation and
a tab in the **notebook** beside it, where its steps, its reviews, the prompts
the model was sent, and the PDFs and `.tex` files it writes open. Personalization
offers four themes (Blue, Black, Paper, White), eight inks and a choice of
backgrounds. The web app runs locally, also works on a phone, and shares its
jobs with the terminal.

<img alt="The same conversation, with the proof's review open in the notebook, in the Blue, Black, Paper and White themes" src="https://raw.githubusercontent.com/Square-Harness/Square-Harness/main/docs/images/themes.png">

## Documentation

- [Guide](docs/guide.md): philosophy, every skill, how skills are made, High workflow defaults and numeric budgets,
  data and privacy.
- [Install guide](docs/llm-install.md): local self-hosting, remote GPU/cluster,
  and the optional API trial, written for a coding agent.
- [Development guide](docs/llm-development.md): architecture, rules, how to add a
  feature, benchmarks.
- [Changelog](CHANGELOG.md).

Ollama, llama.cpp, vLLM and MLX servers are supported. Solver and verifier calls
use separate contexts, keeping the original statement, candidate and review.

## Contributing and license

Created by **Vincent Boulard**, with **Louis Carillo**. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [CITATION.cff](CITATION.cff). Maintainers
decide which contributions are merged.

[PolyForm Noncommercial License 1.0.0](LICENSE.md): free use, modification and
redistribution for noncommercial purposes, including personal research and use
by universities and public research organisations. Commercial use requires a
separate license from the relevant copyright holders.
Model weights, dependencies and retrieved papers retain their own licenses.
See [NOTICE](NOTICE) for attribution.
