// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What each worker does, in a sentence under its name on its notebook page (`does`), what its result is worth once it
// has ended (`limit`), and, in Details, what it gives and how it works. Each sentence is true of the worker as the code
// runs it in this version: change it with the worker.
type WorkerGuide = { does: string; limit?: string; get: string; how: string }

const GUIDES: Record<string, WorkerGuide> = {
  prove: {
    does: 'Writes a proof; a second reader checks it.',
    limit: 'The second reader is the same model, reading the proof afresh. This is not a formal proof.',
    get: 'A proof, or a counterexample, with what the second reader says of it. Every attempt is kept.',
    how: 'The model writes a proof. A second reader, who sees the statement, the proof and the evidence but not how the proof was found, checks it. If it finds a gap, the proof is written again and checked again, as long as an attempt is left. If it cannot decide, the work stops and the attempt is kept.',
  },
  referee: {
    does: 'Reads your paper as a referee: what holds, what fails, what to fix.',
    limit: 'A model’s reading: check each point yourself before you rely on it.',
    get: 'A pre-submission report on the statements and proofs: the points it finds, located in the paper where it can, with what could fix them.',
    how: 'Two readers go through the paper at the same time, neither seeing the other’s work. A final reading then checks both against the paper and writes the report. The first reading to finish is shown meanwhile as a preliminary answer.',
  },
  literature: {
    does: 'Surveys what is known on a topic, with the sources it read.',
    get: 'A survey of what is known: the main results in their settings, and the methods, with the sources it read, the passages it saved, a .bib from the records it found, and the gaps it could not close.',
    how: 'An author searches, reads and drafts the survey. At the same time, a second reader searches on its own without seeing the draft. The reader’s findings are then compared with the draft, and the author decides what to change. With given sources only, or without the web, it works from those sources.',
  },
  writeup: {
    does: 'Writes your results as a LaTeX document and compiles it.',
    limit: 'The mathematics was not checked again.',
    get: 'LaTeX source, and the PDF when it compiles, marked Ready or Draft, with the points still open for you.',
    how: 'It takes a style (the one learnt from your papers if you have one, otherwise the usual style of your field), makes an outline, writes each part, compiles and repairs, then checks the result.',
  },
  python_lab: {
    does: 'Writes Python and runs it in a sandbox, where the program has no network and cannot touch your files.',
    limit: 'It says nothing beyond the cases it computed.',
    get: 'The code it ran, its output and its figures, kept with the conversation. It needs the Python sandbox. It runs when you ask for a calculation, or when the Assistant needs one for your request.',
    how: 'One model writes Python, runs it in the sandbox, reads the output and a description of each figure (its axes, labels and ranges), and runs again until it has the answer, or says why a run failed.',
  },
  explore: {
    does: 'Looks for ways into a question, and says where each one needs care.',
    limit: 'Ideas to work from: nobody has checked them.',
    get: 'An answer in the conversation: the promising approaches, each with its first useful step and its main obstacle, with facts, heuristic steps and conjectures kept apart. It asks you when a missing detail would change the answer.',
    how: 'One model works on the question with tools, in the order it chooses: it reads the earlier results, searches and reads papers when the web is allowed, can have a reference checked by a separate checker, and runs a quick Python test when the sandbox is on. Files you attach are given to it first, page by page when they are long. It has no fixed stages: Result lists what it has done so far.',
  },
  quick_review: {
    does: 'Checks a proof you give it, without rewriting it.',
    limit: 'A careful reading by a model, not a certificate.',
    get: 'A verdict on one proof (no issue found, issues found, issues alleged or uncertain), each issue tied to the lines of the proof, with the objections it rejected. It does not rewrite the proof, and names the other proofs of the file it did not check.',
    how: 'It finds the proof in your file. Three separate readings check it: line by line, as an adversary, and through the results it uses. Each alleged error then gets a reading of its own that keeps it, rejects it or leaves it undecided, and the report is put together from these.',
  },
  typo_check: {
    does: 'Finds typos and wording slips. It does not check the mathematics.',
    limit: 'The proofs were not checked. A Review does that.',
    get: 'The typos and presentation problems, with their corrections. A model looks at each correction a second time, except for faults a fixed rule is sure of, such as a label defined twice. Doubtful places in the mathematics are listed for you to check, not corrected.',
    how: 'Fixed rules look for common slips in the source. If the paper is short enough, one reading then goes through the language and another through the formulas; a longer paper is read part by part. A PDF is read part by part, without the fixed rules.',
  },
  explain: {
    does: 'Explains a result or a proof at the level you ask for.',
    limit: 'A model’s explanation: nobody has checked it.',
    get: 'The explanation, in the conversation: a result and its proof, a passage or a whole paper, explained from its source.',
    how: 'An Exploration with its own instructions: one model reads the source with the same tools and writes the explanation for your request.',
  },
  check: {
    does: 'Finds a reference, or checks a claim against the literature.',
    get: 'For a question, where the result is stated, with the source and the place, each quotation checked against lines it really read; a ⚠ says when no passage could be checked. For a .bib, a verdict for each entry with the record found for it.',
    how: 'It first sees whether you asked a question or for a .bib to be checked. A reader then searches and reads without changing your files; for a .bib, each entry is looked up, and only the registries’ replies fill its fields.',
  },
  investigate: {
    does: 'Plans the work a question needs, runs it, and reports.',
    limit: 'A model’s work, not a certificate.',
    get: 'A report: an answer to the research question, the statement it worked on, what each task found with its evidence, and where the target stands.',
    how: 'A first call fixes the target and a plan of tasks (explorations, literature, proofs and proof checks), which starts at once. Tasks run side by side when they do not depend on each other; later calls can skip work already covered or add tasks, and the answer is rewritten as results come in.',
  },
  document: {
    does: 'Writes a file you ask for: a plan, a report, a table.',
    limit: 'Nothing checks the mathematics in it.',
    get: 'A new file in the conversation’s folder, under a new name if the name is taken, with its PDF for a .tex.',
    how: 'One model writes the whole file, reading your files but without searching or computing. A table, script, JSON file or notebook gets a format check (it is never run) and one correction; a .tex is compiled and repaired.',
  },
  revise: {
    does: 'Changes your file as you ask, and shows each change.',
    limit: 'Open View changes to compare both versions. You can put yours back until you send your next message.',
    get: 'Your file changed in place, its PDF compiled again when it compiles, and the list of changes. Until your next message, you can undo all of them or one block.',
    how: 'One model edits a working copy. The copy is checked (LaTeX compiles, Python and JSON parse) and breakage the changes caused is repaired; if it still breaks, nothing is saved. Edits made to the file meanwhile are merged, with a warning.',
  },
  tikz: {
    does: 'Draws a figure in TikZ and compiles it.',
    limit: 'The model does not see the drawn figure: look at it.',
    get: 'One figure as a standalone .tex and its PDF in the conversation’s folder.',
    how: 'The Document worker with drawing instructions: it writes the TikZ code, compiles it and repairs errors.',
  },
  summarize: {
    does: 'Sums up the conversation’s results in a LaTeX document.',
    limit: 'It reports the results as the conversation left them. Nothing was proved again.',
    get: 'A LaTeX summary of the conversation’s results: each statement, its recorded status, the idea of its proof and what was verified, marked Ready or Draft.',
    how: 'The Write-Up in summary form: no outline, one writing pass, then it compiles, repairs and checks the result.',
  },
  web_research: {
    does: 'Searches the web and answers with links to the pages it opened.',
    limit: 'Each cited page was opened. Whether it says what the answer claims is the model’s reading.',
    get: 'A short answer with links to its sources.',
    how: 'One model searches the web and opens and reads pages. An answer that cites a page it did not open is sent back once; after that, only the paragraphs backed by opened pages are kept.',
  },
  sanity_check: {
    does: 'Tests a claim on examples before another worker relies on it.',
    limit: 'A test on examples, not a proof.',
    get: 'Short Python runs that look for a counterexample to a claim, with their figures and files.',
    how: 'Exploration and Proof run it themselves in the sandbox, and give its finding in their answer.',
  },
}
GUIDES.detailed_review = GUIDES.referee  // the former detailed review is the review
GUIDES.numerics = GUIDES.sanity_check  // the former name of the numerical check

/** What a write-up whose mathematics a review read is worth. */
export const REVIEWED = 'A model reviewed it. That is not a certificate.'

/** A worker's guide, or none for a worker that has no tab of its own to say it. */
export const guideOf = (mode: string): WorkerGuide | undefined => GUIDES[mode]
