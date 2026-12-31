// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

// What is new in this version, shown on the start page under the skills (StartPage.tsx). Update it at each release:
// one entry per full version reported by the backend, at most three items, each true of that version.
// A version without an entry shows only its number. An item's action only opens a part of the interface; it never
// calls a skill (the assistant chooses the skills).
export type NewsAction = 'personalization' | 'new-project'
export type NewsItem = { title: string; text: string; action?: { label: string; opens: NewsAction } }

export const WHATS_NEW: Record<string, NewsItem[]> = {
  '1.6.1': [
    { title: 'Kimi K3.2 Flash', text: 'Open the OpenRouter model menu to choose Flash or Kimi K3.1 Pro.' },
    { title: 'Reasoning in Safari', text: 'Click Low, High or Max to set the level without closing the model menu.' },
  ],
  '1.6.0': [
    { title: 'Find a starting point', text: 'Open Tips to try an example. You can edit the request before sending it.' },
    { title: 'Follow the work', text: 'Open a worker to see what it has done, what comes next and which checks remain open.' },
    { title: 'Review a TeX project', text: 'Attach a ZIP, follow comments back to the source and download the review as LaTeX or PDF.' },
  ],
  '1.5.0': [
    { title: 'Change course', text: 'Send a correction while work is running. You can change the method or ask the Assistant to wait for a result before saving a file.' },
    { title: 'From proofs to papers', text: 'Ask for a LaTeX paper and bibliography using the proofs and sources already in the conversation.' },
    { title: 'Files beside the conversation', text: 'Follow a link in an answer or notebook to open the file in the viewer.' },
  ],
  '1.4.0': [
    { title: 'Question cards', text: 'Choose an answer or write your own. The Assistant can ask about the audience and length before starting a talk or a write-up.' },
    { title: 'Notebooks and source files', text: 'Open a Jupyter notebook to see its cells, equations and saved outputs. Attach and revise UTF-8 source files in more languages.' },
    { title: 'Research on selected pages', text: 'Give the Assistant the pages you want it to use. See which findings they support and which questions remain open.' },
  ],
  '1.3.2': [
    { title: 'Literature Check', text: 'Verify a quotation or check pasted references and attached bibliographies together. See the evidence for each finding.' },
    { title: 'Research posters', text: 'Attach a paper and ask for a poster. Review the plan before Write-Up creates the PDF.' },
    { title: 'LaTeX previews', text: 'The viewer checks which source produced a PDF. Choose Compile a copy to keep the original.' },
  ],
  '1.3.1': [
    { title: 'Long reviews', text: 'Reading more sources no longer triggers a hidden token limit.' },
    { title: 'Resume saved work', text: 'If a research job reaches an input limit, open the job to adjust it and continue.' },
  ],
  '1.3.0': [
    { title: 'Literature Review', text: 'In unrestricted online reviews, an author and an independent researcher work in parallel. The researcher looks for missing papers and checks the draft.' },
    { title: 'Check the evidence', text: 'Open Sources to read the passages behind a review. Download the review as Markdown and the matched references as BibTeX.' },
    { title: 'Revise a Write-Up', text: 'Ask for changes in the same conversation. The writer starts from the saved source and figures.' },
  ],
  '1.2.1': [
    { title: 'Markdown notes', text: 'Ask about a passage or double-click a block to edit it in place.' },
    { title: 'Reply to a passage', text: 'Select text in a reply or file to quote it and add a comment. You can quote several passages in one message.' },
    { title: 'Long conversations', text: 'A reply in progress can still be saved when a conversation crosses 16 MiB. Start a new chat for your next message.' },
  ],
  '1.2.0': [
    { title: 'Memory', text: 'The Assistant can remember your preferences and project decisions across conversations. You can edit, delete or turn off notes in Memory.' },
    { title: 'Keep chatting', text: 'Ask another question while a proof or review runs. If the Assistant is still writing, it reads your message as soon as that reply ends.' },
  ],
  '1.1.0': [
    { title: 'New look', text: 'A new interface: four themes, eight inks, a choice of backgrounds behind the text or off its edge, and a start page that shows what the skills do.',
      action: { label: 'Personalization', opens: 'personalization' } },
    { title: 'No more windows', text: 'Everything now opens in the notebook beside the conversation: each skill\u2019s page, the proofs, the PDFs and the .tex files, as tabs.' },
    { title: 'Slides', text: 'Square Harness can now write the slides of a talk: ask for slides from a paper and Write-Up shows the plan of the talk, then writes a Beamer presentation.' },
  ],
}
