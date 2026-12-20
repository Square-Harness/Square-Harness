// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What each worker gives and how it works, as its notebook tab says it (WorkerAbout in components/SkillTab.tsx):
// while it works, at the top of its Result; once it has ended, folded under the result. Each sentence is true of the
// worker as the code runs it in this version: change it with the worker.
export type WorkerGuide = { get: string; how?: string }

const GUIDES: Record<string, WorkerGuide> = {
  prove: {
    get: 'A proof attempt, or a counterexample, with the verifier’s assessment. “No issue found” is the model verifier’s verdict, not a certificate. Every attempt is kept.',
    how: 'A solver writes a proof. A fresh verifier, who sees the statement, the proof and the evidence but not the solver’s reasoning, checks it. A concrete objection sends it back to the solver for another attempt; if the verifier is uncertain, the job stops and keeps the attempt.',
  },
  referee: {
    get: 'A pre-submission report on the statements and proofs: the points it finds, located in the paper where it can, with what could fix them.',
    how: 'Two readers go through the paper at the same time, neither seeing the other’s work. A final reading then checks both against the paper and writes the report. The first reading to finish is shown meanwhile as a preliminary answer.',
  },
  literature: {
    get: 'A survey of what is known: the main results in their settings, and the methods, with the sources it read, the passages it saved, a .bib from the records it found, and the gaps it could not close.',
    how: 'An author searches, reads and drafts the survey. At the same time, a second reader searches on its own without seeing the draft. The reader’s findings are then compared with the draft, and the author decides what to change. With given sources only, or without the web, it works from those sources.',
  },
  writeup: {
    get: 'LaTeX source, and the PDF when it compiles, marked Ready or Draft, with the points still open for you.',
    how: 'It takes a style (the one learnt from your papers if you have one, otherwise the usual style of your field), makes an outline, writes each part, compiles and repairs, then checks the result.',
  },
  python_lab: {
    get: 'Code run in an isolated sandbox, its output and figures, kept in the experiment record. Needs the Python sandbox; a computation the Assistant proposes waits for your Start.',
    how: 'One model writes Python, runs it in the sandbox, reads the output and a description of each figure (its axes, labels and ranges), and runs again until it has the answer, or says why a run failed. It has no fixed stages: Steps lists each run.',
  },
  explore: {
    get: 'An answer in the conversation: the promising approaches, each with its first useful step and its main obstacle, with facts, heuristic steps and conjectures kept apart. It asks you when a missing detail would change the answer.',
    how: 'One model works on the question with tools, in the order it chooses: it reads the earlier results, searches and reads papers when the web is allowed, can have a reference checked by a separate checker, and runs a quick Python test when the sandbox is on. Files you attach are given to it first, page by page when they are long. It has no fixed stages: Steps lists what it has done.',
  },
  quick_review: {
    get: 'A verdict on one proof (no issue found, issues found, issues alleged or uncertain), each issue tied to the lines of the proof, with the objections it rejected. It does not rewrite the proof, and names the other proofs of the file it did not check. A model check, not a certificate.',
    how: 'It finds the proof in your file. Three separate readings check it: line by line, as an adversary, and through the results it uses. Each alleged error then gets a reading of its own that keeps it, rejects it or leaves it undecided, and the report is put together from these.',
  },
  typo_check: {
    get: 'The typos and presentation problems, with their corrections, each correction given a second look by a model. Doubtful places in the mathematics are shown as places to check, not corrected. The proofs are not checked.',
    how: 'When the paper fits in one reading and is not a PDF, three readings run: one by rules, one for the language, whose edits a second look sorts, and one for the mathematics. A longer paper is read part by part, with the rules.',
  },
  explain: {
    get: 'The explanation, in the conversation: a result and its proof, a passage or a whole paper, explained from its source.',
    how: 'An Exploration with its own instructions: one model reads the source with the same tools and writes the explanation for your request.',
  },
  check: {
    get: 'For a question, where the result is stated, with the source and the place, each quotation checked against lines it really read; a ⚠ says when no passage could be checked. For a .bib, a verdict for each entry with the record found for it.',
    how: 'It first sees whether you asked a question or for a .bib to be checked. A reader then searches and reads without changing your files; for a .bib, each entry is looked up, and only the registries’ replies fill its fields.',
  },
  investigate: {
    get: 'A report: an answer to the research question, the statement it worked on, what each task found with its evidence, and where the target stands. A model investigation, not a certificate.',
    how: 'A first call fixes the target and a plan of tasks (explorations, literature, proofs and proof checks), which starts at once. Tasks run side by side when they do not depend on each other; later calls can skip work already covered or add tasks, and the answer is rewritten as results come in.',
  },
  document: {
    get: 'A new file in the conversation’s folder, under a new name if the name is taken, with its PDF for a .tex. Nothing checks the mathematics in it.',
    how: 'One model writes the whole file, reading your files but without searching or computing. A table, script, JSON file or notebook gets a format check (it is never run) and one correction; a .tex is compiled and repaired.',
  },
  revise: {
    get: 'Your file changed in place, its PDF compiled again when it compiles, and the list of changes. Until your next message, you can undo all of them or one block.',
    how: 'One model edits a working copy. The copy is checked (LaTeX compiles, Python and JSON parse) and breakage the changes caused is repaired; if it still breaks, nothing is saved. Edits made to the file meanwhile are merged, with a warning.',
  },
  tikz: {
    get: 'One figure as a standalone .tex and its PDF in the conversation’s folder. The model never sees the drawn figure: look at it.',
    how: 'The Document worker with drawing instructions: it writes the TikZ code, compiles it and repairs errors.',
  },
  summarize: {
    get: 'A LaTeX summary of the conversation’s results: each statement, its recorded status, the idea of its proof and what was verified, marked Ready or Draft.',
    how: 'The Write-Up in summary form: no outline, one writing pass, then it compiles, repairs and checks the result.',
  },
  web_research: {
    get: 'A short answer with links to its sources. Every cited page was opened; whether the page says what the answer claims is the model’s reading, not a check.',
    how: 'One model searches the web and opens and reads pages. An answer that cites a page it did not open is sent back once; after that, only the paragraphs backed by opened pages are kept.',
  },
  sanity_check: {
    get: 'Short Python runs that look for a counterexample to a claim, with their figures and files. A run that passes proves nothing.',
    how: 'Exploration and Proof run it themselves in the sandbox, and give its finding in their answer.',
  },
}
GUIDES.detailed_review = GUIDES.referee  // the former detailed review is the review
GUIDES.numerics = GUIDES.sanity_check  // the former name of the numerical check

/** A worker's guide, or none for a worker that has no tab of its own to say it. */
export const guideOf = (mode: string): WorkerGuide | undefined => GUIDES[mode]
