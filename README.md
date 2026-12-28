# Square Harness

**A source-available harness for mathematical research with open-weights models.**

Square Harness turns a language model into a research assistant for
mathematics. Its core is a simple proof workflow, **solve → verify → repair
when needed**. It keeps the original answer, reviews the complete proof, and
saves every candidate and objection for inspection. Around it, the same
principles serve literature checks, reading lists, manuscript reviews,
explanations and LaTeX write-ups.

**Version 1.1.0.** Download the desktop app for macOS or Linux: no terminal,
Python or GPU needed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Square-Harness/Square-Harness/main/docs/images/interface-dark.png">
  <img alt="The Square Harness web app with a conversation" src="https://raw.githubusercontent.com/Square-Harness/Square-Harness/main/docs/images/interface-light.png">
</picture>

## Get started

### 1. Download the app

From the [Releases page](https://github.com/Square-Harness/Square-Harness/releases),
download the file for your computer:

| Computer | File |
| --- | --- |
| Mac with an Apple chip (Apple menu → About This Mac shows "Chip") | `…-macOS-Apple-silicon.dmg` |
| Mac with an Intel processor (About This Mac shows "Processor") | `…-macOS-Intel.dmg` |
| Ubuntu, Debian and similar Linux | `…-Linux-x86_64.deb` |
| Other Linux | `…-Linux-x86_64.AppImage` |

It needs macOS 13 or later, or a Linux as recent as Ubuntu 22.04.

### 2. Install it

**Mac.** Open the `.dmg` and drag **Square Harness** onto **Applications**,
then open it from Applications. The app is not signed with a paid Apple
certificate, so the first time macOS says it *could not verify* the app:

1. click **Done**;
2. open **System Settings → Privacy & Security**, click **Open Anyway** next to
   *"Square Harness" was blocked*, and confirm with your password.

Later launches open directly.

**Linux.** Open the `.deb` with your software installer, then start Square
Harness from the applications menu. For the AppImage, make it executable and
double-click it.

### 3. Connect the model

The app sends its model requests to a paid provider of your choice,
[DeepInfra](https://deepinfra.com) or [OpenRouter](https://openrouter.ai). Both
serve the same model. Your prompts and the sources you select go to that
provider.

In the app, choose a folder for your work, then a provider:

- **DeepInfra:** create an account and add credit under Billing (leave
  automatic top-up off). At [deepinfra.com/dash/keys](https://deepinfra.com/dash/keys),
  create a key named `square-harness-local` with `inference`, `models:read`
  and `account_scoped_jwt` enabled. Paste it, and choose a spending cap
  (default $10) and a duration (default 90 days). The app does not keep this
  key: it creates a limited, expiring token from it.
- **OpenRouter:** create an account and buy credits. At
  [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys), create a
  key with a credit limit and an expiration date, and paste it. The app checks
  the limit and expiry, then keeps the key.

When access expires, use **Workspace → Renew API Access…**.

### 4. Use it

The app opens the Square Harness interface in its own window. Ask a question in
plain words, or start a proof:

```text
Prove that every bounded sequence in H¹(0,1) has a subsequence converging strongly in L²(0,1).
```

Closing the app pauses running work; it resumes at the next launch. Your
conversations, proofs and reports are saved in the folder you chose.

The [guide](docs/guide.md#the-desktop-app) covers the rest: the Workspace menu,
company networks, updating and uninstalling.

## What it does

- **Conversations**: ask in plain words. The Assistant answers, or starts
  focused jobs and reads their results before continuing.
- **Prove**: solve, verify and repair, with every attempt kept.
- **Literature check**: references with an evidence level (read, cited,
  located, contradicted, not found).
- **Reading lists**: built from verified records.
- **Reviews**: a quick check of a proof, a referee report that records which results it checked
  and what it found, a typo check, and step-by-step explanations.
- **Write-ups**: LaTeX in your own style (a template, or a style learnt from your
  articles), with numbered equations and checked references.
- **Projects**: private saved conversations, project notes and research files.

Every job has a bounded budget, can be paused and resumed, and saves what the
model saw and wrote under `.mathagent/` in your folder. The
[guide](docs/guide.md) explains each skill and how it is built.

## Documentation

- [Guide](docs/guide.md): the desktop app, philosophy, every skill, how skills
  are made, data and privacy.
- [Install guide](docs/llm-install.md): installation from source, including
  self-hosted models, written for a coding agent.
- [Development guide](docs/llm-development.md): architecture, rules, how to add a
  feature, benchmarks.
- [Changelog](CHANGELOG.md).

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
