# Square Harness guide

What Square Harness is for, the ideas behind it, and every skill: what it does,
how to call it and how it works inside.

- To install it, see [llm-install.md](llm-install.md). It is written for a coding
  agent, so you can ask one to do the installation (see [Install](#install)).
- To change the code, see [llm-development.md](llm-development.md).

## What it is

Square Harness is source-available software, free for noncommercial use, that
turns an open-weights language model into a research assistant for mathematics.
The model runs on your computer or on a GPU in your lab. The assistant proves
statements and checks the proofs, finds and verifies references, builds reading
lists, referees manuscripts, explains results, writes up notes in LaTeX and runs
numerical experiments. You use it in a web app (on a computer or a phone) or in
the terminal. The current release is version 1.6.0.

Self-hosting on your own computer or research GPU is the primary setup. For a
temporary hosted-model test, `--backend openai --api-profile deepinfra`
uses DeepSeek V4.1 Flash 1017. With `--api-profile openrouter`, choose
**DeepSeek V4.1 Flash 1214**, **Mistral 5 Flash**, **Amazon Ergo 1.0** or
**Kimi K3.1 Pro** from the model menu in the sidebar. A turn keeps the model
you selected when you sent or queued it, including its routing and worker
calls. You can choose a different model for the next turn. Mistral 5 Flash
always reasons and offers Low, High and Max. A turn or job started with
Mistral Large 4 still uses that model when resumed. Each model has its
own list of eligible endpoints and input/output price caps. For DeepSeek and Kimi,
OpenRouter chooses automatically among compatible endpoints. A Proof started with the
previous Kimi settings keeps them when you resume it. The setup commands
are `scripts/setup-deepinfra.py` and `scripts/setup-openrouter.py`.
The harness and
saved jobs run on the computer or server hosting SH; model prompts, selected source
text and tool context are sent to the provider. Its retention policy applies to that
processing: with OpenRouter, every request asks for zero data retention and no
data collection; also turn on Zero Data Retention for all models and keep prompt
logging off in your OpenRouter privacy settings. You can give the key a credit limit
for hosted use. New Assistant turns remember the provider and endpoint that
started them. If you switch providers, select the original one again to resume
a paused turn. An older Assistant turn without a recorded endpoint asks you to
confirm the destination before sending its saved conversation. The provider
credential stays on the backend.
Use `--allow-remote-model` to authorize a non-loopback model endpoint. See the hosted-API setup in [llm-install.md](llm-install.md).

OpenRouter defaults to `deepseek/deepseek-v4.1-flash-1214`. DeepInfra defaults
to `deepseek-ai/DeepSeek-V4.1-Flash-1017`. Paused OpenRouter 1017 jobs and
DeepInfra 0731 jobs keep their saved model and allowances. Resuming them
requires access to the original checkpoint.

A hosted pilot can use Cloudflare Access email codes before opening the same
interface. The verified email selects the private workspace on the server;
the browser never receives the model key or the workspace pairing credential.
Conversations and files remain saved there when the browser closes. Separate
service accounts and sandbox runtimes are required for isolation between testers;
the Access login alone does not provide that isolation.

In a hosted pilot, the account button at the bottom of the sidebar shows the
verified email and opens the user's allowance details and Sign out action.
Signing out ends the browser's Access session; saved files, conversations and
running work remain on the server. A local installation without the hosted
gateway keeps its existing interface.

If your session expires while you are working, choose **Sign in again**.
Sign in with the same account in the new tab, then return to the original tab.
Your conversation and any unfinished feedback stay open there. Choose
**Check again** if the prompt is still visible. Check the conversation before
sending a message again. Square Harness never resends it automatically.

On a hosted installation with sharing enabled, open a saved conversation and
choose **Share**, then **Create link**. Anyone with the link can read the
conversation and its files without an account. **Conversation** labels the two
speakers **User** and **Square Harness**. In **Notebook**, select a result to read
it, or open a numerical experiment to see its figures, output and Python code.
Open **Files** to preview text and TeX, view figures, open a PDF or download
a copy. Files include explicit attachments and saved outputs such as reports,
write-ups, generated Office files, documents and TikZ figures. A quotation
includes the selected passage and your comment. Quoting a file by itself
does not publish the rest of that file. Starting a suggested or scheduled job leaves its workspace inputs
private unless you also attached them. Check the visible messages and results
for quotations from those files before sharing. Ordinary attachments reflect their contents when the owner
creates or updates the link. Generated documents and figures come from the
saved delivery. If that version is gone or cannot be verified, the file
list reports the omission. The conversation marks revisions you reverted
in whole or in part and keeps the original reply for context.
Other conversations and project-wide findings stay private. New copies group
answers with the questions they belong to, even when several questions arrived
before the first answer. Discarded messages, tool calls, raw tool results
and server notices stay out of new copies.

**Update shared copy** replaces the published snapshot at the same link.
Until then, readers see the messages and files from the last publication,
even after a software update. Review the attachments and generated files
before updating an older link.
**Revoke link** withdraws the page and its downloads. Sharing again creates a
new link. Deleting the conversation also revokes its link. Copies a reader
has already downloaded remain on their device.

Hosted testers may have a separate allowance shared across their conversations.
The account menu shows spending in dollars and expresses the same amount
in output-equivalent tokens using the installation’s reference output price.
For example, at $0.60 per million output tokens, $2 corresponds to 3.333M
output-equivalent tokens. OpenRouter charges the price it reports for each call,
including reasoning. The cost of the same number of tokens can vary with the
selected model, endpoint and cache hits. On DeepInfra the ledger uses reported
token counts at the configured input and output rates. Nothing is set aside before a call: any number
of calls can run at once while the allowance is not spent, and a new call is refused
only once it is. Calls already running at that moment finish and are charged.
The overshoot depends on their combined cost. A request the provider refuses before
streaming (HTTP 429 or 5xx) costs nothing. A stream that fails without reporting its
usage (a silent, stalled or broken stream) is charged an estimate: its whole input
and every streamed character plus a margin. When OpenRouter omits the price, the
estimate uses the selected model’s configured price caps. This pilot limit is separate from each
Proof job's existing solve/review budgets.
The account menu shows used and remaining amounts, with actual input/output counts
and the same output-equivalent token meter.

If DeepInfra accepts a request and takes time to produce its first output, the
interface shows that it is waiting. If DeepInfra then reports a temporary
internal error before producing any output, Square Harness can try the call
once more within the remaining time and allowance. A call with unknown usage is
charged its estimate toward that allowance.

The DS4 launcher uses Standard service by default. Add
`--service-tier priority` to request DeepInfra's Priority service for all model
calls, at a 50% per-token premium. Priority can improve response time during
busy periods, but does not guarantee a particular generation speed. This choice
does not change Proof budgets; it applies to subsequent calls after restarting
the local server. The option is only available with `--profile ds4`.

Across all profiles, the GUI has ten slots for jobs and conversations running
workers. All conversations and workers share up to 200 simultaneous model
requests. Within one Assistant turn, the DS4 launcher allows up to five
independent workers and the Qwen launcher allows one. Within one Proof run,
solving and review remain sequential.

The DS4 profile uses a 1,048,576-token context with separate generation and
workflow allowances. New DS4 jobs allow up to 384,000 output tokens per substantive model call.
This includes Assistant replies, Exploration, Review and Explanation, Literature Review,
Literature Check, Write-Up, Summary, Writing Style and the Python modes. Short
control operations such as routing and generating a conversation title have smaller
limits. Research workers fit each request to its available context, explicit limits and
remaining budget. Proof fits each solve and independent verification to the available
context and remaining output. New jobs use the High workflow profile.

| Proof effort | Solver passes | Solve / repair | Review |
| --- | ---: | ---: | ---: |
| High | 5 | 384,000 | 384,000 |

The token counts apply to each call. A review may be retried once if its response format is
invalid or it is truncated. A repair or output-limit continuation consumes another solver
pass. Resuming an interrupted call keeps the same solver pass; interrupted
reviews do not consume the one format retry. A call you pause (or that a
shutdown or crash cuts off) has no usage report, so it is charged an estimate:
every character it streamed, reasoning included, counts as a token, plus a margin
of 1,024 tokens, never more than its reservation. A call cut off by a provider
failure keeps its whole reservation. A confirmed HTTP refusal before generation
releases that attempt’s reservation. Jobs saved by an earlier version, whose paused
calls were charged in full, are re-charged from their saved streams when resumed;
the report lists each change. A successful review ends the run early; an uncertain review preserves
the uncertainty. Reasoning tokens count toward generated-token usage.

DS4 enables thinking for the solver and verifier. Its provider reasoning effort
defaults to High and is separate from workflow limits. In the interface, the
“Reasoning” setting at the foot of the model menu chooses Low, High or Max; the
model's button names the level when it is not High. Sending
or queueing a message records the displayed level for the turn. Its workers use that level whenever
they reason, including after you resume. Changing the picker sets a new
default for later turns. Each Proof call can use up
to three hours by default, configurable with `--proof-call-seconds`.
New jobs, including investigations, have no default cumulative input, output
or working-time ceiling. You and the server operator can set limits. The
account spending allowance also applies. With limited output,
Proof gives both the solver and verifier a share.
The verifier must receive the exact task and the entire candidate. If they cannot
fit, Proof retains the candidate and reports that verification was unavailable.
A paused job keeps its saved allowances.

Pause interrupts an active model-response stream even if the provider stops
sending data. Most hosted streams end after three minutes without new output.
While choosing a workflow, the Assistant can retry an interrupted decision
up to twice within the remaining budget. Once output begins, 30 seconds of
silence triggers recovery. No worker starts from an unfinished decision.
If a temporary failure interrupts a private reading or its combined Review
report, Square Harness can retry that response up to twice within the
remaining time and token limits. The allowance includes required reasoning.
It discards the partial response and keeps completed tool results. It never
automatically restarts an answer you have already seen streaming.
Literature Review saves the evidence collected so far. If work
pauses, **Resume** continues from the saved state.
When final usage is missing, the harness counts a streamed estimate (see above)
or the full reservation after a provider failure. This conservative allowance
can exceed the actual API bill.
Waiting for an inference slot does not reserve Proof output or consume its
active working time. After a crash, resume charges saved active time, plus the
time an interrupted call kept writing its saved stream, never the hours the
program was stopped. SIGTERM and terminal hangup request the
same saved shutdown as Ctrl+C.

In an Assistant conversation the selected model decides which jobs your request
needs. If the model supports it, a text-only classification and a simple check
of a proof target skip the separate reasoning step. Kimi uses low reasoning
for these two decisions. When the model checks
whether independent jobs share a prerequisite, asks to inspect a file,
receives images or corrects a plan, it uses the
selected reasoning level. The Assistant also uses that setting when answering
and deciding how to continue after a result. Higher levels can take longer.
You can still select a skill explicitly or ask for a direct reply.

Each file can use different results. For example, when you request two notes with
separate proofs, each note can start as soon as its own proof passes review.
A note that needs both proofs waits for both. You can also supply the argument
yourself or refer to a saved result. Selecting `@revise` or `@document` fixes
the writing skill while leaving room for the jobs that must run first.

The Assistant can change its approach as findings arrive. If you ask it
to wait for a result before saving a file, that condition stays with the
file when the plan changes. You can change or withdraw it in a follow-up.
A condition on saving a file also delays its writer. If a check needs the
finished file, Square may ask whether it can save a draft for the check.
When revising a saved Write-up, Square works on a copy. If you requested
a PDF and Square cannot verify it against the revised source, it reports
what is missing.

You can limit research to the supplied sources, rule out online lookup for
one answer, or keep that restriction for the conversation. A worker can have
a narrower scope. Asking to use more files or to lift a standing restriction
needs a current instruction from you. A request that needs what a standing
restriction rules out does not lift it: the Assistant asks whether to lift it
for that request or for the rest of the conversation. When the source is
ambiguous, identify the file or the result you want the Assistant to use.

In a conversation, you can ask Exploration or Literature Review to use only a
particular public paper. Give its arXiv identifier or DOI and ask the
worker to read it. When online access is available, the worker can retrieve
the named paper while other searches stay off. Include the arXiv version
when the edition matters. If you have disabled online access, or if the
publisher requires further navigation, attach a readable copy.

You can send a message while work is running, for example to correct the
request, rename a file or withdraw part of it. The Assistant answers it
first, then finishes the earlier request with your change. If you ask for
another claim or method instead, it stops the work that no longer applies and
starts the new work at once. Each file keeps its conditions, and the limits
you placed on sources still apply, until you say otherwise. If it wants to change or create a file that your
request does not ask for, it asks you first. During a long series of
lookups it can work with the first results while the remaining sources are
retrieved. Only completed checks provide evidence.

A nontrivial proof
request goes to Proof. The decision and its usage are saved with the turn.
If the plan remains invalid after correction, the Assistant continues without
it. An argument was reviewed only if its Proof card says so. You can see which jobs wait for which results
under [Following agents in a conversation](#following-agents-in-a-conversation).

When the model provider is busy and the routing call cannot get an answer within
about 20 seconds, the message is answered directly instead (the Assistant can still
start Proof or another workflow itself), and a notice says so; if that turn is
paused and resumed before its answer, the routing is tried again.

## ZIP files

Drop a ZIP on the message box, or choose it with **Attach files** or a project's
**Add files**. SH opens it and attaches each file it can read. A file's name keeps
the folders that the files do not all share: `treated/03.csv` and `control/03.csv`
become `treated_03.csv` and `control_03.csv`. A class, a style or another file that
LaTeX finds by its name keeps that name. A character that a file name cannot hold
becomes `_`. In a message, you can speak of the ZIP, its folders and its files
by their own names.

TeX sources stay together: an Overleaf download becomes one `.tar.gz` bundle, read
as described in the next section. A complete TeX document that shares nothing with
the other sources, such as a referee report beside a paper, is attached on its own.
Two versions of a paper cut into chapters, or papers that share files, stay in one
bundle. Name the manuscript to review. If `drafts.zip` contains both `main.tex`
and `v2/main.tex`, use `drafts.zip::main.tex` for the first or `v2/main.tex` for
the second. The selected manuscript's folder is the starting point for its chapters
and bibliography. A single TeX file is attached as it is, and sources that cannot
form a bundle are attached one by one.

The pictures that the sources print, the PDF of a paper beside its TeX file and the
other files LaTeX produces (`.aux`, `.log`) are not attached. A picture is left out
only when a source prints that very file with `\includegraphics`, `\includesvg` or
`overpic`. Each document has its own graphics paths. If several files could match,
they stay attached. Other attachments can include a PDF of a cited paper, a student's copy, an unused
figure, a figure printed by a macro of the paper. To show a figure to a model that reads images, or to work from a
document that a source prints as a picture, attach it on its own.

**SH reads the paper of a bundle but cannot change it.** Ask for a correction and SH
gives it in its reply, for you to copy. To have your files changed, unzip the ZIP and
attach the `.tex` files.

**A bundle is not a template.** To have an article in the class of a journal, unzip
its ZIP and attach the `.cls`, `.sty` and `.tex` files separately.

A message gives the files left out and the reason, with up to eight names for
each reason. When the ZIP is attached to a message, the models are told the same,
except for images set aside because the chosen model cannot read them. Hidden
files are ignored. If the ZIP is damaged, nothing is attached. For a ZIP added to a
project, only you see what was left out, when you add it.

A ZIP can bring up to 100 files, a bundle counting apart with at most 512 TeX
sources and 4 MB of text in all. It can weigh up to 250 MB and expand to as much; hosted
installations accept at most 32 MiB for one upload. The usual limit of each file
type applies. A ZIP with a password must be unzipped first.

## TeX source archives

Attach an arXiv source download with **Attach files**, or pin a `.tar.gz`, `.tgz`,
`.tar` or `.gz` file already in your workspace. The same sources work in the
terminal through `--proof-file` or `--research-file`. Both a tar bundle and
arXiv's gzipped single TeX file are supported. Archives use the **LaTeX** read
setting and remain read-only.

SH reads the source files with their filenames and a file manifest. TeX,
bibliography and local style/class files are available as text; figures, code
and other binary assets are listed as omitted. The metadata files that macOS
`tar` and Finder add (`._main.tex`, `__MACOSX/`) are ignored. Nothing inside the archive is
executed or unpacked into your working folder. The archive must contain readable
TeX, fit within 10 MB, expand to at most 32 MB and stay within the member and
source-text bounds. Unsafe or oversized bundles are rejected before an upload
is saved. A bibliography, style or class file over 2 MB is left out and named in
the report; a TeX file over 2 MB refuses the archive, since it may be the paper.

Nothing is compiled. The manuscript skills (Proof Check, Review, Typo Check,
Explanation) assemble the paper as text: the file with `\documentclass` is the main
document, and each `\input`, `\include`, `\subfile` or `\import` of a file in the
archive is replaced by that file's text, so the whole paper is reviewed with its
numbering. Each location in the report names the archive file and its line
(`sections/results.tex, line 20`). An inclusion that names no readable TeX file of
the archive is listed as outside the review, with the reason: the file is absent, or
it is there but of a type that is not read, such as a `.pgf` figure. Macros are not
expanded. Text after an `\endinput` alone on its line in an included file is still
reviewed, and the report names its lines and those of the files included there,
because they may not be in the PDF. `\includeonly` is ignored, so every chapter is
reviewed.
Ask about a named file or result when a bundle contains several documents.

For literature lookup, ordinary arXiv links open the HTML or PDF. If the HTML
exceeds the download or text limit, the reader tries the PDF under the same
limits. It preserves any requested version. Within a workspace, verified
copies of the same edition can save a second download. An explicit
source URL such as `https://arxiv.org/src/2207.09284v1` requests TeX.
For Manuscript Review, attach the TeX bundle to review the author's source.
Review can also use a matching source already in its cache. For other arXiv
links it retrieves the HTML article body or PDF. Cached sources are available offline.

## Images

With **DS4.1 Flash** on DeepInfra or OpenRouter, attach PNG, JPEG or static WebP
images using **Attach files**, paste a screenshot, or drop files into the work
pane. Check the thumbnails before sending; Send/Start waits for uploads to
finish. Images work in conversations and all specialist modes, including Proof,
reviews, literature work, simulations,
write-ups and learning a writing style. Source selectors also accept images;
LaTeX templates still need their original text files.

Each conversation or job accepts up to eight images, 8 MiB each and 24 MiB
combined, with at most 8,192 pixels per side and 32 megapixels per image.
The model receives the actual images. Their immutable private copies
are kept with the workspace: saved chats, follow-up questions and paused jobs
retain the original picture even if the uploaded file changes or is deleted.
Only the picture is copied: the video a phone adds after it in the same file
(Motion Photo) is neither sent to the model nor shared. An image from the
folder is copied when you send the message, so a message waiting for the reply
in progress gets the image as it was then.
Naming an image of the folder in your message does not attach it: the
Assistant gives it to the work that needs to see it, and it is copied then, as
an attachment is. A skill you select, such as `@explain figure.png`, is given it
too. With a model that does not read images, the reply says so
instead of the message being refused.
Images stay with the message where you attached them. Sending a text-only
follow-up does not attach them again; the model can still refer to them in the
earlier conversation context. Attach an image again only when you want it on a
new message.
Use a new conversation for a further batch. The existing Qwen profile does not
support native images and reports that explicitly.

Proof sees the images directly. Workflows that need a text manuscript first
save a labelled visual transcription, within their existing allowance, and
continue to receive the original images. The transcription links back to its
source images. Screenshots teach visible writing style; exact LaTeX macros
require `.tex` sources.
An image sent without a written question receives the visible instruction
"Please examine the attached images." An explicit `@` skill selection is kept.
Image processing counts toward input usage; preflight labels its conservative
vision estimate, while completed calls record the provider's reported usage.
No effort or Proof budgets are increased by adding images.

## Projects, conversation titles and feedback

Use **New project** (the `+` beside **Projects** in the sidebar) to group
conversations around one research problem. The sidebar lists your projects
above the conversations, one line each with its number of conversations. The
open project holds its conversations under its row, and **Conversations**
below lists only the conversations outside any project: a conversation in a
project is always listed under its project, which opens when you open the
conversation. Choosing the open project again on its page closes it. **Search
conversations** finds them anyway: outside a project, the projects whose
conversations (or name) match show above the matching conversations, under
**Matching projects**, each with the titles of its matching conversations
(open one from there), or "Its name matches"; opening the project keeps the
search, within that project. Opening a project shows its page in the middle: its name, the
first lines of its notes with **Edit the notes**, the message box (a message
sent from there starts a conversation in the project), then its conversations
with their state and its files. **Edit the notes** (or **Project notes** in a
project's row menu and beside the project chip of a conversation) opens the
notes. Write Markdown in the editor, with a live preview beside it (below it on a
narrow screen). The placeholder shows `#` and
`##` headings. A useful notebook states the goal, definitions,
notation, assumptions, established results with their sources, conjectures and
open questions. Saving writes a `PROJECT.md` in the project's file folder.
Edits from another tab are detected before saving so they cannot silently
replace your draft. You may also edit `PROJECT.md` in another editor. If its
first line (the project header) is removed or damaged, the project stays listed,
the editor shows a notice and saving the notes writes the header again. Longer
notes can be saved and are subject to the document storage and model context limits.

**Memory.** The Assistant keeps short notes between conversations: what it learned
about you and how you like to work and, in a project, its goals, decisions,
abandoned approaches and next steps. It writes a note when you ask it to remember
something, state a lasting fact, correct how it works or take a decision that later
conversations need; most turns write none. Each change shows a line in the
conversation (**Saved to memory**, **Updated in memory** or **Removed from memory**,
with the note's description) and an **Undo**; the first one also explains what the
notes are. A new conversation receives the notes, each with its text while there
is room. When they do not all fit, every note keeps its one-line description, the
shortest notes keep their text, and the Assistant opens a longer one when it looks
relevant: a short preference saved long ago does not lose its text because newer
notes arrived. With hundreds of notes, or a model with a small context, not even
the lines all fit: the shortest notes are then given whole first, the most recent
of the others keep a line, and the rest are only found when the Assistant searches
its notes, so merge or delete notes that no longer matter. A folder holds at most 500 notes; when it is full the Assistant says
so and changes no other note to make room, which is yours to do on the Memory page. When a message holds something to keep and its work goes straight
to a skill (a reference lookup, an explanation, a proof), the Assistant writes the
note first, then the work starts. An explanation written by Exploration or Explanation,
and a write-up or a document the Assistant starts, follow the notes as the
Assistant does; a write-up started from the Write-Up page or from a card's
button, the reference check, Proof, the revision of a file and a drawing do not
receive them, so repeat there a convention that matters, or put it in your
instructions. **Memory** in the side menu
holds, at the top, what you write yourself: your standing instructions and your
LaTeX macros, which every answer follows. Below, the notes are in two blocks: **About you**
(your general notes), then **About your projects**, one line per project, which
opens on its notes. There you can read, edit and
delete a note (**Delete** asks first, then erases its text at once), move it into the text you write yourself (**Move to my instructions**
adds it to your instructions, **Move to project notes** to the project's
notes), and switch notes off, for everything or for one project: nothing is then
saved or given to the Assistant, and the existing notes are kept. A conversation of
a project switched off neither keeps nor receives notes, not even those about you,
and the other projects see neither its notes nor its earlier conversations. Project
notebooks stay readable when you name the project, notes on or off: they are text you
wrote. A switch takes effect at once: a turn already running saves nothing more and
loses the notes it was given at its next request to the model, as does one resumed
afterwards, and so does a job it started that has not finished. A request already sent to
the provider cannot be recalled. If you correct a saved preference while
the Assistant is working, a new worker checks for the updated note.

**Forgetting.** "Forget that I …" deletes the note, with a **Removed from memory**
line. Its **Undo**, like the Undo of an update, needs the earlier text, which is kept
only for as long as you may want it back: it is erased when you send your next
message in that conversation (the one after, for a line added after the reply, and
for a message you sent while the Assistant was still writing that reply),
when you delete the conversation, and when the application starts or opens another
folder; the line then stops offering Undo. The notes about you are shared by every
interface under the same `--gui-root`: at a start, their text is erased only if no
other one is open, whose Undo may still need it. While work goes on in the background, any
message you send counts, so the window can be short. A note deleted on the Memory
page is erased at once, and an edit there keeps no earlier version. Deleting
a project erases the notes the Assistant kept for it. The memory then keeps nothing
of a forgotten note except its name, which keeps the review after
the reply from saving it again. A reply or a job that was paused or waiting when
you deleted or edited a note continues with the notes as they are then, never with
the deleted or replaced text. The conversations in which you said it, or in which
the Assistant read or wrote the note, still hold what was said there, like any
message, until you delete them. A note is a
reminder written by a model. It is never evidence for a mathematical statement, and
the Assistant cannot change your instructions or your project notes, which only you
write. A note written in a turn that had read files or web pages is marked
**sources read**. Notes are left out of feedback reports and of shared
conversations. The terminal neither keeps nor uses notes; it reads a project's
notebook when you name the project.

Your instructions, the memory switches and each note are files of the
`.mathagent/memory/` folder of `--gui-root`, which you may also edit in another
editor; a file in an older encoding (Latin-1, Windows-1252) is read as it is.
A file the application cannot read (not text, too large, damaged) stops
nothing: a line above every page names it and says what it means, shown when you
come back to the page and gone once the file is fixed. Conversations go on
without unreadable instructions, notes stay paused while the switches cannot be
read (switching them on or off writes the file again, without the projects you
had switched notes off for: switch them off again), and a note that cannot be
read is listed on the Memory page so that you can delete it. Instructions typed
on the Memory page replace an instructions file that cannot be read; saving
anything else there leaves it as it is.

**After the reply.** A turn busy with the mathematics often lets a fact said in
passing go ("I formalize everything in Lean 4, so keep that in mind"). Once the
Assistant has no reply to write in a conversation (jobs may still work in the
background), a short review reads what you said since the last
review and keeps what the turn did not, with the same notes; its lines read **Saved
to memory after the reply** and have the same **Undo**. It keeps only what you said
(a quoted or pasted text, and the Assistant's own replies, give it nothing to keep),
quotes your words for each note (the quote shows that you said something on the subject,
not that the note says it rightly: read the line), never changes a note you wrote yourself on the Memory
page, never saves again a note you undid or deleted (in this conversation or another)
unless you ask for it again afterwards,
and never reads a message you sent while notes were off, nor its reply, even once you switch them back on. It runs on the model and
reasoning level of the conversation, one conversation at a time, waits while the
model provider is busy with your work, and stops the moment you write in that
conversation again or change your notes on the Memory page; what it had not read is
read with the next turn. A review that fails (the provider did not answer, the answer
was cut short) keeps what it had to read and comes back with the next review, or when
the application next starts; after two failures that produced output it gives up what
it had to read, and says so in the server log. Messages sent while notes were on and
not yet read when you switch them off wait, and are read once notes are back on. Its cost is
counted in the conversation's usage. It reads Assistant conversations only, not
Exploration or direct chats, and it does nothing while notes are off for the conversation.

Automatic reviews keep separate progress for each server and project. Changing
servers or moving the chat leaves the old backlog for its original server and
project. The reviewer skips older material whose origin it cannot verify.
A paused reply keeps its original project notebook. If you turn off another
project's notes after the Assistant read them, its next request omits that
saved tool result. This cannot recall information a model has already received.

**Bring notes from another assistant, or take yours away.** **Import…** on the Memory
page takes what another assistant keeps about you: a `CLAUDE.md` or `AGENTS.md`, Claude
Code memory files, the memory list of ChatGPT. Paste it or choose the file. Keys,
tokens and passwords are removed before the model reads it; the model proposes notes
(about you, how you like to be helped, your work), leaving out what only concerns
another tool or a code base, and you tick those to keep, about you or in a project.
They are marked **imported**. Import is unavailable while notes are off, and a
project whose notes are off is not offered. **Export** downloads every note, your instructions and
your project notes as Markdown files (one note per file, with its header), which you
can read or give to another assistant. A note that holds a key (one this application
uses, a key with a provider's prefix, a signed token, a private key, a password inside
an address) is refused, whoever writes it, with the kind of key and never its text;
a formula or a sentence that merely contains the word "token" or "secret" is not. The list says who wrote each note when it was
not the Assistant in a conversation: **written by you**, **noted after a reply** or
**imported**. A note of yours that the Assistant has changed since says **modified by
the Assistant**, until you edit it again. Closing the Memory page, or the note, with an
edit you have not saved asks first. When a note or your instructions change in another
window while you type, both versions are shown and you choose which to keep.
If Square can no longer read the note or its project is deleted, you can still
copy your draft. Saving stays disabled until the note has a writable destination.

**Earlier conversations.** The Assistant can read your earlier conversations: those
of the current project, those held outside any project and, when you name another
project, that project's. Refer to one as you would with a colleague ("the
counterexample you gave me the other day", "what did we say last time about the
weak-star topology?", "in my Fourier series project we computed …"): it searches
them by their words, reads the passage and answers from it. A line under the
answer (**Read an earlier conversation**, with **Open it**) names each conversation
it read. A request that also needs a skill ("find a reference for the theorem you
used the other day", "prove in detail what you outlined last time") is read first,
then handed to the skill with what was found. Write-Up is the exception: it works
from files and from the current conversation, so for an earlier conversation the
Assistant gives the LaTeX in its reply.
The Assistant opens no earlier conversation for a request that does not refer to
one, and it says so when it finds nothing. In the same way it opens another project
only when your message points to it: named as it is written, the project is read at
once (a project whose name is an everyday word, such as "Notes" or "Analysis", counts
as named whenever that word appears); described otherwise ("my RMT project", its name in another language), it is
read after one more step; and "the project" or "the project notes", said with no
name, mean the project of the conversation. Outside any project the Assistant then
says that the conversation is in no project and asks which one you mean. A skill
started with its handle (`@explore`, `@explain` …) receives the notebook of another
project when the request contains that project's name or path. What it reads is a record of what was
said, not a checked result: an unfinished or unreviewed proof is reported as such.
Earlier conversations are read-only and follow the notes' switch: off for
everything, or for one project, whose conversations are then closed to the others
too. The skills, the terminal and an `@explore` conversation do not read them, and
what the Assistant read is left out of feedback reports and of shared conversations.

Deleting a conversation keeps its saved proofs, reports and runs in its
project's research record; only its short worker answers are deleted with it.

New turns receive a bounded copy of the selected project's notes; their workers
receive that same context. In a chat with no project, no project instructions
apply. You can ask about another project's notes by naming the project (“What
does the Fourier series notebook say?”, “Summarise the notes of my Fourier series
project”, “Write a short document from the Fourier series notebook”): the
Assistant opens those notes, read-only, and answers from them in the language of
your request. They stay source text: another project's instructions are reported,
never applied. A line under the answer (**Read the notes of the project …**)
opens the exact text (**See the exact text**). The first reply of a conversation
in a project shows the same line for that project's own notes, which every reply
is given.
Its file tools skip project notebooks during ordinary searches and can still
read papers in project folders. Switching projects or editing notes does not alter
work already running. Resume uses the original saved copy. Project notes are
user-maintained working context and are never updated
automatically from model answers. The Assistant can also consult a bounded index
of saved research from the same project. It receives short, labelled findings and
can read their backing records on demand. When the record outgrows that index,
proofs and reviews are kept first, then checks, exploratory answers and
experiments; the sources of the literature reviews share the remaining places.
An unassigned conversation uses its own
chat scope. Moving a conversation changes where future turns find its records. You can move an
idle conversation to a project using the **Project** selector above its message
box, including conversations that have no project yet. The folder, the project,
**Project notes** and **Attach files** stay on one row above the message box: when
the conversation column is narrow, **Project notes** and **Attach files** first
keep only their icons, and then the folder and project names are shortened. The conversation menu
also offers this action. The top-level list shows the conversations in no project.
Opening a project in the sidebar also opens a new conversation in that project;
an unsent draft is not discarded without confirmation. The project's page has its
own address (`#/free?project=…`): reloading keeps it, Back and Forward move between
it, the conversations opened from it and the plain start page, and **New
conversation** while a project is open starts in that project. An address naming a
project that is not in the open folder shows the plain start page and says so. When you send or queue
the message, its dropped or pasted files are saved in their selected project
folder. **Files** on the project's page
lists what the project's folder holds; **Attach** adds a file to your next
message, and **Add files** saves files from your device in the folder at once. The folder picker shows a project's folder by the project's name and
does not open it as a separate folder. **Delete project…** in **Project notes**
deletes the project after a confirmation, with its conversations and their
messages, as **Delete conversation** deletes one, and erases the notes the
Assistant kept for it. The files in its folder stay where they are, and so do
the proofs, reports and other jobs its conversations started (they are listed
in the whole folder's record). A project with running or queued work cannot be
deleted.

Projects organize a single user's existing workspace. They do not add a new
filesystem sandbox between that user's projects. Hosted testers continue to
have separate private workspaces.

After a conversation finishes, an optional small model call proposes a short
title once a model request slot is free and no other request is waiting. The
model receives an excerpt of the first substantive message and a request
for a title of at most eight words in the same language. The call has its
own budget and leaves the Proof workflow's budget intact. Hosted provider
usage still counts against the user's allowance. If no title is available,
the sidebar keeps the message preview. A title you enter manually in the
conversation menu always takes precedence. Request a further critique or review through the conversation or an
explicit `@` skill. Saved reviews and Proof's solver/reviewer cycle remain
available.

The small **Feedback** button stays visible in the work area's upper-right
corner, including when the sidebar is hidden. It accepts a bug report,
suggestion or a problem with a mathematical answer. You can paste or attach up to
three screenshots. On browsers
that support screen capture, **Take screenshot** temporarily hides the form:
choose the tab or window in the browser's sharing dialog, then select a region
from the captured image. Confirm the region to attach it, or cancel to return to
the unchanged draft. Capture stops after one frame; the image is sent only when
you submit the report. Upload and paste remain available on other browsers.
When a conversation is open, **Include this conversation’s trace** is checked
by default. Clear the checkbox to send feedback without the trace. Previewing the
file list and downloading the diagnostic ZIP are optional. It includes the
selected conversation and its linked worker traces, not original workspace
documents or unrelated chats. Original model-input image bytes are not copied
into that ZIP automatically; attach a feedback screenshot separately if needed.
Text already quoted inside that conversation or its model calls is included;
credential fields, recognizable secret patterns, long key-like strings after
words such as "key" or "token", and the exact values of the credentials the
server holds (the DeepInfra key, also when read from `DEEPINFRA_API_KEY_FILE`,
the interface token and the Slack delivery credentials) are redacted. You can inspect
the bundle before sharing unpublished material. An oversized trace is refused
rather than silently shortened.

With a trace, feedback identifies the models recorded as running at capture
time. If nothing is running, it labels models from saved turns and started
jobs as historical. The report can list multiple models. With no trace or
no recorded model, the report omits the model label.

Reports are saved privately before delivery. With Slack file delivery configured,
the private feedback channel receives the formatted report text, screenshots as
native image attachments, and the complete report ZIP in its thread. The ZIP
includes the trace if the checkbox is selected when you send. Channel members can read
these submitted files directly in Slack. The interface distinguishes completed
delivery from a report that was only saved on the server. Older webhook-only
installations send a summary and protected archive link instead.

## Philosophy

**AI on our own terms.** Open-weights models are now good enough to help, and one
GPU can run them. A raw model is not yet a tool: it answers once and never checks
itself. The missing piece is the software around the model, the *harness*:

> open model + harness + a GPU in the lab = AI help for research that mathematicians control.

This independence matters in three ways:

- **Price:** no subscription per researcher.
- **Property:** unpublished ideas and proofs stay on your machines.
- **Dependence:** no provider can change access or terms overnight.

**The harness decides, the model works.** The harness is ordinary code. It
decides what the model reads, what it writes, when it is called again and what
is kept (the model is the engine, the harness is the car). Each model call has
one focused job, a bounded budget and a fixed answer format. Before relying on an
answer, the code checks it: that a quoted line exists, that a citation was really
read, that the answer was not cut off. This is how a 27B model can do work it
could not do in a single answer.

**Recorded results.** Each workflow keeps its findings and status:

- a proof keeps the candidate, review verdict and located objections;
- a reference is *read*, *cited*, *located*, *contradicted*, *not found* or *inconclusive*;
- a partial report names what it did not cover.

When the software fails (a timeout, an exhausted budget, malformed output), the
result says so. It never turns that failure into a mathematical verdict.

**Nothing is lost.** Every attempt, review, model request and source passage is
saved in your folder. You can pause work and resume it later with the budget it
had left, and you can always see exactly what the model saw and wrote.

**Working budgets.** You can set numeric limits on attempts,
working time, tokens and external requests. Saved jobs retain their original allowances.

**Text is data, never instructions.** Manuscripts, papers, web pages and model
answers cannot change what the harness is allowed to do:

<!-- server -->
- If the Assistant proposes an edit missing from the plan, it asks you to confirm.
  If you ask for a new file and already have one of that name, yours stays as it is.
  The new file gets a number, and what the same request does next concerns the new one.
  When the plan misses a new file, Square can save it directly if you named it
  and a separate check confirms the request. An unrequested new file needs your approval,
  except for a Write-up, a summary or a figure that the Assistant prepares for your request;
- research tools can consult online sources. Referees use public bibliographic queries to look up cited papers;
- generated Python runs in a locked-down sandbox. Unsandboxed Python exists
  only as an opt-in launch option (`--allow-python`): the
  Assistant and Exploration chats may then propose `run_python`, and you approve
  each call after reading its code. Approved code runs with your account's
  permissions and the server's environment.

<!-- /server -->
<!-- desktop -->
**In the desktop app**, [command permissions](#the-desktop-app) also apply.
An approved command can use your account’s file and network access. Automatic
clones can create folders. File tools still ask before writing, research tools
can consult online sources and Python Lab uses its own sandbox.

<!-- /desktop -->
**Simple for mathematicians.** A conversation is the entry point. Mathematics is
typeset with LaTeX throughout the interface. Square Harness is a
practical tool for daily research. It will not solve Navier–Stokes overnight.

## Install

Open a coding agent (Claude Code, Codex, …) in a terminal and ask:

```text
Install Square Harness following https://github.com/Square-Harness/Square-Harness/blob/main/docs/llm-install.md
```

The guide has two plans:

- **Local:** a small Qwen for a quick test, or a larger one on a gaming GPU or an
  Apple Silicon Mac, served by Ollama. On Linux with an NVIDIA GPU of 24 GB or
  more, HyperQwen can serve Qwen 3.8 27B instead.
- **Cluster:** HyperQwen, the setup the team uses, on a GPU of a computing
  cluster reached through SSH.

HyperQwen serves Qwen 3.8 27B with 4-bit weights, so it fits a 24 GB GPU, and
with speculative decoding, which makes answers faster.

By hand, with [Ollama](https://ollama.com) running:

```bash
git clone https://github.com/Square-Harness/Square-Harness.git && cd Square-Harness
python3 -m venv .venv && .venv/bin/python -m pip install -e '.[research]'
ollama pull qwen3.8:27b          # 18 GB; for a quick test: qwen3.5:2b (see llm-install.md for settings)
mkdir -p ~/research/my-paper
.venv/bin/square-harness --gui --workspace ~/research/my-paper
```

<!-- desktop -->
### The desktop app

The desktop preview opens the same Square Harness interface in a native
window. It bundles Python and the Word and Excel libraries, prepares LaTeX,
and runs Python Lab in a local sandbox. The folder stays on your computer.
Model requests send your questions, relevant conversation history and
selected file contents to the provider you choose. Web research can also
contact arXiv, zbMATH and similar sources.

When requesting a new file, you can name a relative subfolder in the
message. Document saves under the conversation's project folder or, outside
a project, under the workspace. Check the saved path on the result card.
Only the main Assistant can request a command on your computer. A writing
worker can create a document without shell access.

You can keep chatting while a command runs or waits for approval. Ask
about progress or send another request. The original reply continues
when the command returns. Sending a message leaves the command running.
Use **Stop** on the command itself to interrupt it. Messages sent while
the Assistant generates a response still wait for that step to finish.

Use a new folder for the preview. Before opening an existing workspace,
back it up, including `.mathagent/`. Saving a conversation can update its
format. Older releases cannot open the updated copy.

**Downloads.** The [download page](https://squareharness.org/download.html)
lists the packages, checksums and commands when a release is on offer.
A public beta is labelled as such. You can also find prereleases on
[GitHub](https://github.com/Square-Harness/Square-Harness/releases?q=desktop).

| Computer | File |
| --- | --- |
| Mac with an Apple chip (M1 or later; Apple menu → About This Mac shows "Chip") | `Square-Harness-<version>-macOS-Apple-silicon.dmg` |
| Ubuntu, Debian and similar Linux (x86_64) | `Square-Harness-<version>-Linux-x86_64.deb` |
| Other Linux (x86_64) | `Square-Harness-<version>-Linux-x86_64.AppImage` |

For an Intel Mac, ask a maintainer for a separate test build. The standard
Mac download requires an Apple chip.

The app needs macOS 14 or later, or a Linux as recent as Ubuntu 22.04. Each file has
a `.sha256` checksum next to it.

**On a Mac with a stable release.** Open the `.dmg` and drag **Square Harness** onto **Applications**.
Open it from Applications: a copy opened from the disk image or from Downloads
cannot update itself. macOS asks once whether to open an app from the internet.

**On a Mac with a beta.** Review and copy the Terminal command from the
download page or the GitHub release. macOS can block a beta
that a browser downloaded. Quit the app first. The commands need write access to
Applications and room for both copies. They check the new copy before replacing
the old one.

A test build from GitHub Actions is not signed with an Apple
certificate either, so macOS blocks it the first time:

1. macOS says *"Apple could not verify 'Square Harness' is free of malware…"*.
   Click **Done**.
2. Open **System Settings → Privacy & Security**. Near the bottom, next to
   *"Square Harness" was blocked*, click **Open Anyway**, then confirm with
   your password.

Later launches open directly. If you see *"Support Ending for Intel-Based
Apps"* on a Mac with an Apple chip, you installed the Intel file: delete the
app and install the Apple silicon one.

**On Linux.** Install the `.deb` with your software installer, or with
`sudo apt install ./Square-Harness-<version>-Linux-x86_64.deb`. Start it from
the applications menu. For the AppImage, make it executable
(`chmod +x Square-Harness-*.AppImage`) and run it. If it reports that FUSE is
missing, install `libfuse2` (`libfuse2t64` on Ubuntu 24.04), or run it with
`--appimage-extract-and-run`.

**First launch.**

1. Choose the folder for your work. The default is `Square Harness` in your
   home folder. On a Mac, avoid Documents, Desktop, Downloads and iCloud Drive:
   macOS would ask for permission again after each update, and iCloud may move
   files off the disk.
2. Click **Continue** and choose a provider.
   - **OpenRouter** offers a curated set of models. Sign in through your
     browser with **Connect OpenRouter**, or paste a key from
     [OpenRouter](https://openrouter.ai/settings/keys). The suggested limit
     is $10 for 90 days. You need [account credit](https://openrouter.ai/settings/credits).
     This route requests zero data retention.
   - **Mistral AI** uses your Mistral account directly. Paste a key, click
     **Validate and save key**, then choose a **Starting model**. Validation
     reads the account catalog without generating an answer. The list includes
     models from other developers when Mistral reports chat, tool calling and
     a usable context window. Mistral’s terms and prices apply. Catalog access
     alone does not establish that every workflow works on that model.
   - **OpenAI-compatible** connects to a Chat Completions endpoint you choose.
     Enter a connection name and the full API base URL, including any prefix
     such as `/team/v1`. Check where Square will send requests. Use HTTPS
     and enter the key in setup. A local loopback server can also use HTTP
     or run without a key. Without a key, commands always use **Ask first**.
     Use **Connect** to discover models or enter an unlisted model ID.
     Confirm the context and output limits in tokens. **Test model** may
     cost money. It sends up to seven synthetic requests and no chat or files.
     Square checks chat, streaming with usage, structured routing and a
     complete tool exchange. Some steps also require a specific tool choice.
     The model needs a context of about 26,000 tokens for conversations, and
     40,000 for several actions in one answer, as in a linked folder. More leaves
     room for longer files. A slow model can take several minutes. Choose
     **Back** to cancel. Review the results before choosing **Confirm and open
     workspace**.
3. For OpenRouter or Mistral, click **Open workspace**. The sidebar model
   menu switches models for new work. For a compatible connection, choose
   **Workspace → Model Provider… → Change or retest model**. A submitted
   task and its workers keep the selected model.
   **Open without a model** opens saved work without passing a provider key
   to the harness. It does not disable network access for other features.

Choose **API key storage** for each provider. **System keychain** is the
default. If it is unavailable, unlock it or choose **Until I quit Square**
or **Private file (unencrypted)**. A private file is readable by your
account (mode 0600). All three choices use a temporary private file while
the harness runs. To revoke a key, delete it with its provider.
A build named **Square Harness Preview** keeps separate settings, keys and
a separate default work folder. You can try onboarding there while keeping
the regular app connected.

The app then opens the usual web interface in its own window. Closing it pauses
research tasks for the next launch. Shell commands stop when the desktop
session ends and cannot be resumed. You can close the app or change folders
while the workspace is opening.

**LaTeX.** Square uses system LaTeX if available. To let Square install
and maintain its own copy, choose **Enable TinyTeX downloads** on the
folder page or under **Workspace → LaTeX Settings…**. This authorizes
installation, updates on future launches and missing package downloads
during compilation. The initial download is about 55–70 MB and needs
about 250–350 MB on disk. Check **Workspace → LaTeX Status** for progress.
Choose **Use system LaTeX** to turn downloads off. If an earlier preview
installed TinyTeX, Square keeps those files and asks before using them again.
On Linux, the `.deb` installs Perl. For the AppImage, install Perl with your
system's package manager if it is missing.

**Feedback.** Desktop saves the report locally. Including a conversation
trace is optional and starts off. Inspect the archive before sharing it.
Your text, screenshots and model replies may contain private information.

**Python Lab.** The app runs your computations and plots with its own Python
(NumPy, SciPy, SymPy, mpmath, Matplotlib, Pillow) in a sandbox it sets up for
each run, without Docker: no network, no access to your files outside the run's
own folder, and the same time, memory, process and file-size limits as the
Docker sandbox. Results, plots and the experiment record are saved in your work
folder as usual. The folder page and **Workspace → Python Lab Status** say
whether the sandbox works on this computer. If the check fails, Python Lab
and automatic Python calculations stay off. Automatic file inspection and
tests also depend on this check. Manual desktop commands remain available.

- On Linux the sandbox uses Landlock and seccomp, built into the kernel: Linux
  5.13 or later with Landlock enabled (Ubuntu 22.04 and later, Debian 12 and
  later).
- On a Mac it uses the system's sandbox (Seatbelt), as macOS apps do.
- Unlike Docker, `multiprocessing` pools and shared memory are not available;
  use NumPy's vectorized code or several runs instead. Changing a file's mode,
  owner or times is accepted and ignored.

**Files and folders.** Two buttons beside the message box lead to two
places. **Files** opens the Square workspace, where your notebook, attachments
and documents are. **Link folder** gives this conversation a project of yours.
The menu lists the folders linked to the other conversations of this project,
then your recent folders. Click one to link it. **Explore…** opens your system's
folder picker for any other local folder or Git checkout outside hidden folders:
check its path, then confirm with **Link folder**. The menu says which provider
receives command output and which command mode applies. A folder is listed with
its location, since two can have the same name. One that was moved, deleted or
replaced by another at the same place is not listed. Being listed gives a folder
no permission: it counts as this conversation's folder only once you link it.
Deleting a conversation leaves its folder in the recent ones. On the
start page **Link folder** creates a conversation and keeps your unsent message. The notebook opens once the folder is linked.
After cloning a repository, link the new folder in the same way.

Commands in this chat now start in that folder. The notebook, attachments
and document tools still use the Square workspace. Linking does not copy
the checkout or make it a sandbox. Files already under the Square workspace
remain visible there. Use **Switch Square workspace…** only to change
storage for the app. A folder inside Square's managed project notebooks
cannot be a checkout target.

Click the linked folder's name to browse its files in Square. The arrow beside
it opens the same menu, to change folder in one click, **Unlink** or **Show in
Finder** (your file manager on Windows and Linux). If files of the
folder have unsaved changes, Square names them and asks first: their text stays
open, and **Save** still writes it back in that folder. Unlinking
returns commands to the Square workspace. Running commands stay in their
original folder and can still be stopped. A link survives a restart of the
computer or of the app. If a folder moves or is replaced,
reconnect it before running new commands. After changing a link, send a
new message to request work there. Queued and paused messages cannot run
commands in the new folder, even after a restart. Deleting a conversation
removes its link and leaves the checkout in place.

**Reading the linked folder.** Click a file link in a reply to open that
file beside the chat. A reply's link leads to the linked folder when the
file is there, and to the Square workspace otherwise. The line under the
file's name and the folder icon on its tab tell you which one you see.
Images of the linked folder appear in the replies that show them. If a
text file changes on disk and you have no unsaved changes in it, the page follows by
itself and marks the new lines until you type, save or close it; **What changed**
compares it with the version before. For an image, a PDF or a file that is gone, the
page says so and keeps what you were reading. If you link another
folder, tabs opened from the previous one say so and never show the new folder's
file instead. Link the first folder again and its tabs, unsaved text and older
reply links work as before. A link to a file of a folder that is no longer linked
opens the workspace file of the same name, if there is one, and a line says so.

**Editing the linked folder.** Type in a text file, then click **Save** or
press **⌘S** (Ctrl+S on Windows and Linux) with the cursor in the text.
Nothing is written before that, even when you tick a task or edit one block
of Markdown notes. Square keeps the file's line breaks, permissions and marks,
such as a Finder tag or the mark of a downloaded file.
A save is yours, not one of the Assistant's: it has no entry in **Edits**,
and undoing an edit of the Assistant's keeps or refuses to touch what you
saved since. A file that Square could not write back exactly stays read-only,
and a line above it says why: for example, it is not in UTF-8, it is
write-protected, it has an access control list, or its disk is not in the APFS
format on a Mac.

If the file changed on disk while you were editing, nothing is written.
**Compare** shows both texts, **Keep my text** replaces the version you were
told of and **Use the file on disk** drops your changes. **Merge** puts both together
in the editor, without saving: a line that both changed is shown as a conflict, with
**Keep mine**, **Keep theirs** and **Keep both** above it. If the file changes
once more, Square asks again. Closing the tab, leaving the conversation or
quitting asks before losing unsaved changes; **Save and Quit** saves them all first,
and the app stays open if one cannot be saved. They are kept in memory only: a
crash loses them. If the folder is no longer linked, **Save** writes the file where
it is, without linking the folder or letting the Assistant read it. If the file was
deleted, **Save it again here** puts it back, with its line breaks and permissions. The Assistant cannot write over a file with unsaved changes:
its edit waits in a card. **Save and apply** saves your text, then works the edit out
again on it. If you changed the very lines it edits, the card says so and nothing is applied.

**Browsing and searching the linked folder.** The list of files opens when you link
a folder. Later, open the notebook and click
the folder button at the left of its tabs. The list takes the whole panel
when no file is open and a column beside the file otherwise; click the
button again, or press **⌘B** (Ctrl+B), to fold it, and drag its edge to change its
width. Alone, the list is narrow, so that your conversations stay in view; it keeps the width you give it. When it is folded or the window is narrow, click
the file's name to open the same list as a menu. **M** marks a file
modified since the last commit, **N** a new one and **!** a conflict; files ignored
by Git are grey. So are dependencies and build output, such as `build` or
`node_modules`: open them to read them; searches leave them out. The list follows the disk by itself. Press **⌘P** (Ctrl+P on Windows and Linux) to find a file
by name, and **⇧⌘F** (Ctrl+Shift+F) or the magnifier to search the text of
all files; a result opens the file at its line. **⌘W** (Ctrl+W) closes the
notebook tab in front; with none in front, it closes the window on a Mac. Long results continue
with **More**, and the end of the list says what was left out: ignored
files, files that are not text, files too large or closed to Square.

**Git in the linked folder.** Click **Changes**, beside **Files**, to see what
changed since the last commit. **Turn on Git** lets Square write with Git in this
folder; before that, the list is only for reading. Square asks again when the
repository's hooks or settings change, not when a script that they call does.
The hooks do not run when you change branch or pull, since they could run what the new commits bring. Staged files are what the next commit
holds; the same file can be in both lists, with a different diff in each. **Review**, on a file that the
Assistant changed, opens it with **Keep** and **Undo** for each change. Click
a file to compare it, inline or side by side. Point at it, or reach it with the
arrow keys, to open it, discard its changes, stage it (**+**) or unstage it
(**−**). Type a message, then click **Commit** or press **⌘Enter** (Ctrl+Enter).
The checks of your repository run, their output is shown when they refuse the commit,
and your message is kept until a commit succeeds. **Stop** ends a long one. When the next
commit holds files you have not reviewed, a line above says how many: you can commit anyway.

**Reply** works in these comparisons, on removed lines too. The Assistant is told which
version the passage comes from.

**Discard** asks first, then gives the file back as it is staged, or else as it was last
committed. **Undo** brings back the text it replaced, as long as you have not changed the
file since. A new file goes to the Trash, and so does your version of a file that is
not UTF-8 text, or that Square keeps closed. A file with unsaved text in Square is left alone.
**Discarded**, under the lists, keeps the texts you did not bring back, for this conversation
and this folder, even after a restart. When the file changed since, **Show** lets you copy yours.

To take only part of a file, open its changes: **Stage**, **Unstage** and **Discard** stand
above each one. Discarding one change asks nothing, and **Undo** brings it back.

Click the name of the branch to see the others, go to one, or create one from the current
commit. Changes that you did not commit go with you. When the other branch would write over
one, Git refuses, nothing moves, and its answer is shown. It also refuses a branch that is
open in another folder (a worktree).

The arrow beside **Commit** holds **Commit and push…**, **Amend last commit**, which replaces its message and adds
what is staged, and **Undo last commit**, which takes it off the branch and leaves all it held
staged. For a merge, you are back just before its commit: commit again to finish it, or abandon it. Square
warns you when a server already has that commit.

When a merge stops on a conflict, open the file marked **!**. Above each conflict, **Keep
mine**, **Keep theirs** or **Keep both** edits the text, and ⌘Z brings it back. Save, then
click **Mark as resolved**. For a file that Square cannot show as text, or that one side
deleted, **Use one version of the file**, on its row, takes a whole side. Then commit to finish the merge.
**Abandon the merge…**, above the lists, puts the files back as they were before it. It
first keeps them in Git's stash, as they are and as they were staged, and gives you the
command that brings them back in a terminal. Finish or abandon a rebase in a terminal.

**More Git actions** (**⋯**) holds **Fetch**, **Pull** and **Push**. **Push**, **Pull** or
**Publish branch…** also stands beside **Commit** when there is something to send or receive. Square contacts the
server only when you click one of them. Fetch brings the commits of the server and changes
none of your files. Pull moves your branch forward to them. If you both have new commits, or if
it would write over a text that you did not commit or save, it changes nothing and says why:
merge or rebase in a terminal. Push first asks, with the server, the branch and the number of
commits, and **Publish branch** says that the branch is new there. Square never forces a push.
Git uses the sign-in that it already keeps on this computer. Square asks for no password: when
one is missing, the action stops and says so. Sign in once from a terminal, then try again.

Ask the Assistant for a commit message, and it goes to the message field; one that you typed
stays. It can also suggest a commit, on a card with the branch, the files and the message.
Nothing is committed until you click **Commit** on the card, even in Auto. You can change
the message first. The card goes out when the staged files or its own files change.

**Commits and branches.** Under the lists of **Changes**, **Graph** shows the commits of every
branch and tag, newest first, and where you are. Remote branches are as last fetched:
Square does not contact the remote. Click a commit for its whole message, author, date
and files, and a file for what the commit changed in it. The button at the right opens
the graph over the whole notebook. It only reads: no program of the repository runs, and
nothing changes. For a Git worktree, a submodule or a folder inside a repository, link the
folder that holds `.git` to see it.

**Repositories inside the linked folder.** A folder that is a Git repository
of its own, a submodule or a worktree is listed with **Not linked** under its
name. You can open, change and save its files, but the Assistant's file tools
do not read, search or edit them, and your own searches leave them out. In
**Full access**, a command can still reach any file of your account. Click
**Link**, on its line or above an open file, to work there with the Assistant:
that repository then takes the place of the folder linked to the chat.

**Creating, renaming and the Trash.** In the list of the linked folder, click
a folder, then **+** for a new file or folder in it. To move an item, drag it to a
folder, or choose **Move…** in its **⋯** menu and click the folder. The same menu has
**Rename**, **Show in Finder** (your file manager on Windows and Linux) and
**Move to Trash**. Press **Enter** to accept a name and **Escape** to give up.
Square never replaces what is there, even when only the case or the accents'
encoding differs, and refuses what it keeps closed, such as `.git` and secret
files. An open tab and its unsaved text follow a renamed file. Before the Trash,
your system asks, with the full path, how much a folder holds and which unsaved
changes would be lost. If the system cannot use its Trash, the item stays where it
is and Square says so; it is never deleted for good. These actions are yours: they have
no entry in **Edits**, and the Assistant's edits of that file are never
applied or undone over them.

**Sending with unsaved changes.** The Assistant reads the files on disk. When
a file of the Square workspace, or of the folder linked to this conversation, has unsaved changes (a **●** on its
tab and in the list), your message waits with its files, quotes and
selections. **Save and send** saves these files first; if one cannot be saved,
nothing is sent and Square names it. **Send anyway** leaves them unsaved, and
**Not now** goes back to your message. Answers to a question card and replies
under a passage wait too. A message already queued does not.

**Following code and references (Square Desktop).** **⌘-click** (Ctrl+click) a name in a
Python or Julia file, or press **F12**, to go to its definition: Square looks in the
open file, then in what it imports, then in the rest of the folder, unsaved text
included. Several definitions show as a list. No code is run, and installed
libraries are not covered. In LaTeX, ⌘-click `\input`, `\ref` or `\cite` to follow
it; anywhere else it goes to the PDF. **←** and **→** beside the notebook's tabs go
back and forward between the places you were at.

**LaTeX in the linked folder (Square Desktop).** **Compile**, ⌘S, the way between source and
PDF, and both side by side work as in the workspace. Only your own click
or shortcut compiles. The PDF is written beside its `.tex`; the `.aux` and `.log` files stay out
of your folder. A PDF made neither by Square nor by a command of the Assistant in this
conversation is replaced only if you agree. A document that
reads a file Square keeps closed (such as `.env`) or a file outside the linked folder is
refused: to use shared files above it, link the folder that holds both. LaTeX has no network there.
Your own LaTeX packages are read. This needs macOS for now. You can save and undo while it compiles; if you unlink the folder meanwhile, no PDF
is written. If LaTeX is not ready, the viewer offers **Open LaTeX Settings**.

**Plans, progress and reviews.** In ordinary Desktop chats, the Assistant
can show a plan, update a checklist or group review findings on any topic.
You can ask for a card without linking a folder and refer to its steps
in the next message. Use **Copy plan** to take the steps elsewhere.
**The Assistant’s steps** lists its own work in three parts, **Done**,
**Now** and **Still to do**, with one small square for each step. Once it
has replied, open the list to see what it last reported. Check actual
command results separately. Open a finding to read its impact and
suggested fix.

**Coding by conversation.** Link the checkout and describe what you need
in the chat. The Assistant can inspect files, propose changes and check
the result in one conversation. Ordinary messages in the same linked chat can pick up
earlier project requests, replies, reported steps and edit results with
the same folder, model and destination. Square checks access again on
each message. If you switch models or choose a one-time focus, include
the relevant instructions again.
If you undid some of its changes in the linked folder, your next message tells it which
files, so that it does not make them again unless you ask. In a message about something
else it only gets a number of files. In Ask, before you let it read the folder, it gets only
the names of files it changed itself. The saved conversation does not show this note.

Each thought, reading, command and edit of the Assistant has one line under
its reply, in the order it happened. What you see while it works is what
stays. Three readings or commands that have ended fold under their count,
such as “5 readings, 3 commands”. Click it to see each of them. Thoughts with
nothing between them share one line.

Click the file and lines of a reading or a finding to open the passage
the Assistant saw while it remains available. Plain locations are
references only.

**Optional limits.** For a guarantee on the next message, open the arrow
beside the linked folder and choose **Focus next message…**.
**Inspect** explains how the code works. **Plan** proposes a change and
how to test it. **Review** looks for problems in existing code or a diff.
All three are read-only and exclude shell commands, even under Full.
The whole folder is selected by default. To narrow the scope, click
**Entire folder**. Click a folder name to open it and use the checkboxes
to select items from several folders. Remove an item by clicking its name
above the list. **Entire folder** then resets the selection.
You can select an ignored file individually. Protected paths stay excluded.
**Edit** uses the entire linked folder. Clear **Allow commands for this message**
to work only with files and reversible edits, even under Full. Check for
**Edit · No commands** before sending. With commands enabled, the folder’s
command permissions apply and commands can reach outside it.

You can attach text files to a linked request. A review of a saved change
uses only the selected snapshot and your question. Send attachments and
quotes separately.

You can set conditions, such as "update the README only if the tests pass"
or "leave the old scripts alone". The Assistant follows them, but Square cannot
check them for you, and the Assistant can miss one. In Full it does not stop
before an edit. Use Ask first or Auto to approve each edit first. The edits that
the Assistant makes are in the conversation and in the notebook, and can be undone.
What a command changes is noted on its line, and listed for review.

**Edits.** An edit that waits for you opens under the reply that asked
for it, as a corrected text: what goes away is struck out in red and what
comes in is green. Untick a part to leave it out. Related parts may need to
stay together. **Apply and continue** returns the result to the Assistant
immediately. **Skip** lets it continue without that edit. The request stays
there until you decide, and the count beside the command mode brings it into
view. **Export patch** saves the ticked parts as a file. A draft offered for
later review has **Apply** and **Discard** and does not restart a finished
turn; a discarded one keeps its line and its text. Plan and Review allow
preview and export only. A proposal lasts until you quit, or change the folder
or the command permissions. To make the edit after that, ask for it again.

Once made, an edit has one line where it happened: what it changes, its
files, and how many lines came in and went away. Click it to read the
corrected text. In the notebook, **Contents** lists the edits of the
conversation under **File changes**, with the number of files they changed.
Click one to go to it. Edits that you or another app made outside Square are
not listed.

Ask first shows every edit before writing. To let Auto make routine edits,
choose **Allow reversible edits in all linked folders**. Auto still asks about
deletions, hidden paths, executable files and common build settings, and the
request says why. Full can apply changes directly. For files inside the
Square workspace, or with unsaved changes in Square, open the chat so Square
can check its editor. Save any affected files first. Square cannot see unsaved edits in
another app.

Square saves local copies of the affected files for undo. To reverse
an edit, choose **Undo…** on its line. Untick the parts to keep, then
choose **Undo**. If a file has changed since, check the proposed reversal.
When a reply made several edits, the line **All … edits of this reply** under
the last of them shows one comparison per file, from before its first edit to
just after its last, including permission changes. Choose **Undo all…** to
preview what can be reversed. A file changed by something else between
these edits is named there, and that change stays. If the undo was interrupted,
check the files and any recovery copy named in the message.
Where the same text was changed again later, the file stays as it is and the
undo says so: correct it by hand. Check each outcome before trying again.
Undo leaves the Git index alone. This undo does not cover what a command changed: see below.

**To review.** When the Assistant has changed files in the linked folder, a line at
the top of the folder's files says how many are left to review, and each has a dot. Open
one: what was added and removed is coloured in the text, which you can edit. **Keep**
accepts a change or the whole file, and leaves the file as it is. **Undo** puts the
earlier lines back and keeps yours. **Redo** brings back what you undid. A changed line
that you correct and save counts as reviewed. The line at the top lists all the files,
with **Undo all** and **Keep all**. In the conversation, **Open in editor** on the line of an edit opens
its file at the first change left to review, or **To review** when several files are left;
**Review all** does the same for a whole reply, and **Review … files** in **Contents** for
the whole folder. The lines you type yourself are never part of the Assistant's changes. What LaTeX
writes beside a document, and build output, are folded on one line. If a file changed since it was shown, Square asks
you to look at it again. Files of a repository that is not linked are never listed.

**Files changed by a command.** Square compares the linked folder before and after each
command that works in it, and lists what changed with the rest. On the line of the command,
**Open in editor** shows the changes with their **Undo** and **Keep**. **To review** gives
the reason when Undo is unavailable: the file is not text or is too large, only its permissions changed, or Git did not hold its exact earlier text. An
edit you make in another application while the command runs is listed too, since Square
cannot tell it from the command's. When a command changes branch or pulls, its line, once opened, says how
many files Git changed; go back with Git. Without a Git repository, only the files already
to review can be undone, and deleted files are not listed. Files that may hold secrets,
dependencies and build folders are neither copied nor listed. Undo covers files of the
linked folder and nothing else a command did. Square keeps the versions in its private data
until you delete the conversation.

A command that ran while files changed says how many (“2 files changed”)
and names them when you open it. Another program could have changed them,
and Square cannot see every file a command touched.

**Checks.** A test or build marked as a check says **Passed** or
**Failed**, and a failed one shows the last lines it printed. Open it for
its whole output, its exit code and the files Square followed: those it
read or changed in the same reply. Other files it depends on, and text you
have not saved, can differ. “bounds.tex changed since” means that the check
speaks of an earlier version. Run a fresh check after a correction. An
opened edit lists the checks of its reply. A zero exit code alone cannot
tell you which tests ran.

Choose **Ask for a second reading…** in an opened edit to preview the
original request, the change and its checks. Choose **Use in next
message**, type a review question and send it. The same model gets a
fresh context without tools or raw logs. Review each applied change
separately. If the files or evidence change, reopen the preview. If the
reviewer returns an empty answer or asks for a tool, Square stops. Open
the edit and choose **Ask again for a second reading…** to approve a new
preview. Square keeps the original request with the edit until you quit,
so an edit of an earlier session has no second reading.

In Auto and Full, ordinary messages can inspect the linked folder. In Ask
first, Square asks you the first time it needs to. Choose **This message**, or
**This conversation** to let it read until you change the folder or the
permissions, or quit. Edits and commands still wait for your review. Browsing the
folder yourself in Square asks nothing and gives the Assistant no access. Choosing a
read-only task under **Focus next message…** grants that inspection once. The chosen model receives the retrieved evidence. Open a source
citation to check the lines the Assistant saw while access remains valid.
Git results can be partial. Square never fetches missing revisions during
inspection. The reply stays visible in the chat. Later messages about the
project know your requests and the replies, and read the files again when they
need them. Specialists and web searches see none of it, except a passage that you quote with **Reply**: it is part
of your message, which the model you chose, the specialists and a web search can use. Sharing and feedback
exports are restricted.

**Desktop commands.** In an ordinary desktop chat on macOS or Linux, ask
the Assistant to work on your computer. Each command gets a line under
the Assistant’s reply in that conversation: a square for its state, the
reason the model gave, the command and the time it took. An outcome is
written only when there is something to say, such as **Failed**. Open the
line to see the whole command, what it printed, its folder, who allowed it
and its exit code when it failed. Choose **Stop** to interrupt a running
command.

The command mode beside the message box applies to **all chats and
workspaces** in this copy of Square Desktop. Choose it once. It stays
selected when you link another folder, switch providers, replace a key
or restart. A separate desktop profile starts in **Ask first**. If your old
version saved access folder by folder, select your preferred mode once
after updating. A connection without a key uses Ask first temporarily.

**Ask first** is the default. A command that waits for you opens in place
of its line, under the reply that asked for it, and the count beside
**Commands: ask first** at the message box says how many requests wait:
click it to bring the first into view. Review the entire script and the
folder it starts in. **Change folder…** picks a different starting folder
for this command only. For example, choose your checkout before allowing a
Git pull. When a command asks for the network in a message that rules it
out, the request says so. **Deny** cancels the request.

**Run once** lets the entire script run as you, including programs it
invokes. It can read, change or delete files even outside the starting
folder, use the network and access an available SSH agent. It runs in
noninteractive `/bin/sh`, so logins that need terminal input may fail.
Choose **Deny** if the script could do anything you did not intend.

**Auto.** Choose **Commands** beside the message box. The three modes are
side by side, each with what it runs without asking and what it still asks
you. Select **Auto** and then **Enable Auto**.
If the GitHub CLI login configuration changes, review GitHub commands or
renew Auto. Local checks can continue.

Auto includes filtered reads and searches of workspace files, including
hidden ones, and visible files elsewhere in your home folder. Your
operating system may ask for access. Supported GitHub
searches, lists and views use your signed-in GitHub CLI account. Queries
go to GitHub.com and your model may receive private results.

For work that depends on a local checkout or a signed-in account, the
Assistant can gather the records itself before asking a specialist.
GitHub lists distinguish issues from pull requests. Square counts unique
records by state and flags incomplete lists. A failed sign-in or incomplete
response cannot establish the total. If the command needs review, the
card explains why.

When you rule out the web, or limit a request to the sources that you give,
its commands run without the network, in every mode. Servers on your own computer are out too, since one of
them could lead to the internet. A command that needs the network, for example
to push, waits for your review, and its card says so. A service that already
runs outside the command, such as Docker or a browser, can still connect if a
command asks it to. If Square could not plan your message, it does not know its limits: it says so
and asks before each command.

Choose a visible project folder you trust. Automatic access is unavailable
for the home folder and its ancestors. In all modes, the selected model
provider can receive the folder path and recent output. Files, tests and
commit history may contain sensitive information. The model proposes
commands. The app decides which operations qualify for **Auto**.

- Square can report the working directory and run supported forms of
  file listings, reads, searches, local Git inspections and Python tests,
  and say which system Python you have (Linux).
  Several reads can run together. For example, try `ls | head -20`,
  `git status --short && git log -3 --oneline`, `git diff -- paper.tex`
  or `python -m unittest`.
  Tests use the bundled Python on a temporary copy without network
  access. They may lack dependencies from your own environment.
- This is a limited view. File searches skip common credential filenames,
  links, private app storage and some generated directories. An ignored
  file may still be visible. Git uses selected repository data, including
  local history. Git checks both staged and unstaged deletions of visible
  files. Other changes can be hidden by the filter, and your own ignore
  rules may differ. Confirm a clean checkout in your terminal.
- For a public clone, paste the exact HTTPS repository URL in your current
  message. Square supports one owner and repository on GitHub, GitLab,
  Bitbucket or Codeberg. It can create a **new** folder directly in the
  working directory without your credentials, redirects or submodules.
  A private repository may fail to download. SSH and extra Git options
  require review.
- In Auto, changes to existing files, Git pulls, SSH and unsupported
  scripts require review. A script containing an unsupported operation
  waits for review in full, even if its first step is a simple read.

Running commands, requests, checks and commands that changed files stay
visible when the others are folded under their count.

**Full access** allows any shell command on your computer without a
separate prompt for each command. Choose **Full access** and then **Enable
full access** only for work you trust. This has the same power as **Run
once**, including deletion outside the workspace, network access and use
of your SSH agent and keyring. Choose **Ask first** to clear saved access
everywhere in this profile. If the choice is inactive, use **Clear
saved access**.

A change applies to new messages. If you picked another mode or folder and
did not confirm it, Square asks you to confirm or cancel before it sends your
message. A change cancels pending command approvals
in all chats and leaves running commands alone. Commands of a reply that
was paused and resumed, and commands that need the network when your message
rules it out, can still require review. So can commands that follow a worker,
commands of a message or a folder that limits the files or sources to use, and
requests Square could not fully check.
Sending an answer from a question card uses the current command mode for
that new message. If you chose **Focus next message…**, clear that selection
first. An answer does not approve any pending command. If Square needs
confirmation of a file destination, give the full relative path in your
answer. Stopping after a desktop command submission or a successful
direct save keeps the card answered.

Commands have no runtime deadline. **Pause** prevents new commands.
An already launched command continues. **Stop** requests cancellation
of the process group. Check the command line for the outcome.
When a script ends, processes it left running in its group stop with it.
Detached processes can survive and earlier changes remain. Only the latest
part of long output is kept. Switching chats leaves requests pending and
jobs running. Return to the original chat to decide or stop a job. Finish
or stop commands before deleting their chat or project or opening a
different folder in the chat interface.
Ending the desktop session cancels pending requests and stops command groups.

In a linked folder, a command that has already started can finish when
you send another message. The Assistant can report what happened and
leave later steps for your follow-up. Use **Pause** to pause the turn
or **Stop** to request cancellation. **The Assistant’s steps** says how many
were ticked when it replied. A reply can end with steps not ticked. Check
the edits and the test results under the reply. A reply that is paused, stopped
or cut by an error keeps the lines of what it did, above what ended it. The
Assistant is told that you stopped a reply, but not which commands and edits it
had made: say so in your next message when it matters.

Outside a linked folder, a follow-up can check a watched command's status
immediately. The original turn still reports the result when it finishes.
Asking a side question keeps the original turn's command mode while it
is running. A pause, restart or permission change can require approval again.
A background job may outlast the reply. Ask in the same chat with the same
model to check its status or wait. Cancelling the wait leaves the job running.
A reply that has read the linked folder cannot go on after a pause or a
restart because its permission to read the folder ends with it. **Resume** then
puts your message, files and quotes back to send again if the box stays empty
and unchanged until the app confirms the action. It tells you if one of its
commands still runs or ended without a known outcome. The Assistant sees the
interrupted request and the changes already applied.
Completion sends no automatic reply. After restarting, a saved record may
show only that the job started. The standalone web server and terminal
have no desktop command tools. Python Lab retains its own sandbox and limits.

**The Workspace menu.**

- **Change Folder…** switches to another work folder, keeping your connection.
- **Model Provider…** pauses work and returns to the provider page.
  Choose **Refresh models** to reload your Mistral catalog, **Replace key**
  to connect a different account, or **Forget key** to remove just this
  provider’s saved key. If the starting model disappears, choose another.
  For a compatible provider, select a saved connection or **Connect a new
  endpoint…** to change the address or key. **Disconnect** removes that
  connection and its local key. Chats stay on disk. Resume needs the original
  connection and model. Finish active tasks before disconnecting or quitting
  a session-only connection. Its paused work cannot resume after you quit.
- **OpenRouter Credit and Usage** retrieves the current key’s spending limit,
  usage and remaining credit where available.

- **LaTeX Status** says whether the app's LaTeX is ready, being prepared or
  failed, and why. **LaTeX Settings…** lets you change your choice or
  reinstall an authorized TinyTeX.
- **About Square Desktop** shows the channel, build and source revision.
- **Python Lab Status** says whether Python Lab can run on this computer, and
  why not if it can't.
- **Show Log** shows the app's log file, to attach to a bug report. The app
  hides the interface's access token in it.
- **Check for Updates…** looks for a new version. The app also looks on its own
  once a day and tells you at startup, once for each version. **Check for
  Updates Daily** turns this off. On a Mac and with the AppImage, **Download**
  fetches the new version while you work and checks its signature against the
  maintainers' key built into the app. It is installed when you quit, unless you
  choose to restart earlier. If the computer stops before that, the app offers
  it again at the next start, or from this menu if you turned the daily check
  off. Before a restart, the app names what it would interrupt, such as unsaved
  changes, a message you have not sent or a running command. Work pauses as when
  you quit: **Resume** continues it, and in a linked folder a new message does.
  Your work folder, settings, key and LaTeX are kept. An update whose download
  fails or whose signature does not match changes nothing. With the `.deb`,
  install the new `.deb` the same way as the first one. A copy opened from a
  disk image or in a folder it cannot write to says how to move it. A build
  without the update key (test builds from GitHub Actions) offers the Releases
  page instead.
- **Releases** opens the Releases page.

On Linux, **Download** opens a **Save As** dialog. Choose a destination or cancel.
The dialog asks before replacing an existing file. External links in conversations
open in your browser. Linked workspace attachments open in the app.

**Limits.**

- The app ignores proxy settings, so it can't reach your provider on a network that
  only allows traffic through an HTTP proxy.
- It uses its own list of trusted certificates. On a network that inspects
  secure connections with its own certificate (some company networks), start
  the app from a terminal with `SSL_CERT_FILE` set to that certificate (PEM).
- On Linux under Wayland, if the window stays blank, start the app with
  `WEBKIT_DISABLE_DMABUF_RENDERER=1`.

**Uninstalling.** Delete the app (on a Mac, from Applications; on Linux, with
your software manager or by deleting the AppImage). Your work folder stays. To
also remove the saved key, the app's LaTeX and the settings, use **Model Provider… → Forget key** for each saved provider first, then
delete `~/Library/Application Support/org.squareharness.desktop` (macOS) or
`~/.local/share/org.squareharness.desktop` (Linux).

<!-- /desktop -->
## Using it

### Office files

Attach the files in an ordinary Assistant conversation and name the output you
want. Ask for a workbook with an amount column and a checked total, a copy of
a Word minutes template with its placeholders filled, or a completed copy of a
fillable PDF. The file appears in the conversation and under **Results**, with
a preview and a native download. Open **Files read for this result** in a
preview to return to the inspected files.

- **Excel.** Read selected sheets and ranges from an .xlsx workbook or CSV.
  Use **Next columns** or **Next rows** to move around a workbook. Merged cells
  show their value once. A continuation points back to the first cell.
  Formula results are the values saved by the source workbook and can be stale.
  For statistics, give the data range without its headings. For example, if
  B1 is a year and B2 through B4 are measurements, select B2:B4. An automatic
  summary can also use a text heading followed by numbers. It shows the range,
  count, sum, mean and both sample and population standard deviations. The
  selection must fit on one page and contain no formulas or merged cells.
  Columns with gaps or mixed data below the heading get no summary.

  For a new workbook, ask for a table and SUM formulas on the columns to add.
  You can specify the label for the total row. The default is Σ. You can also
  request a bar chart in the preview of a short two-column table of categories
  and nonnegative values. **Show all rows** opens the full worksheet for paging.
  The editable data for a new workbook must fit in 4 MiB of JSON. Sheet
  dimensions, numeric precision and package size also limit what can be saved.
- **Word.** The text view includes the current text of revisions, saved field
  results, equations in linear form, tables, headers, footers and referenced
  notes. Check equation notation, font-specific symbols and list numbering
  against the original. Text boxes appear where they are anchored.
  To generate a document, attach a template with placeholders such as
  {{meeting_date}}. The preview identifies occurrences that cannot be edited
  safely, including those in protected fields. Deleted rows and cells are
  omitted. Tracked insertions are visible but read-only. Multiline values
  keep their line breaks. The finished file keeps its styles and lists
  placeholders still visible.
- **PDF.** Read native text by page, and use local OCR for scanned pages when
  Poppler and Tesseract are installed. A page may contain a typed heading
  and a scanned body. The Assistant can read both and distinguish the OCR
  estimate from the native text. Check numbers against the original. It can
  also continue through more fields on the same page. For a standard AcroForm with text fields
  or checkboxes, ask the Assistant to fill the supplied form and check the
  result in the PDF viewer. Forms with scripts, radio buttons or lists, and
  encrypted PDFs, are not filled.

To change a result, say so in your next message ("the taxi was 32, and add a
row for the poster"), or name the file later in the conversation. Each change
is saved as a new version, and the earlier ones stay available. A template or
form is attached to the message that uses it. A later message can reuse the
one saved with an earlier result. Deleting a conversation deletes its Office
files.

**Pages** uses a local, isolated LibreOffice converter when installed. If it
is unavailable or conversion fails, use **Text** or **Table**, or download the
original. The server discards the rendered PDF after the request. Embed linked
resources in the file before previewing it. For password-protected files,
save a copy without the password first.

A Word or Excel package can expand to 64 MiB in total, with at most 1,024
parts. Individual parts other than streamed worksheets are limited to 16 MiB.
If the file exceeds these limits, split it into smaller files.

The Assistant can continue reading a long paragraph or cell beyond its
first preview. Spreadsheet labels remain literal even when they resemble
formulas or totals. Ask explicitly for a calculated total if you want one.

Word and Excel files are read in an ordinary message. A selected worker
(`@explore`, `@review`…) reads text, LaTeX and PDF sources. Office extraction
runs in SH. Your configured model can receive the selected excerpts used to
answer the request.

### Tables, charts and figures in an answer

An answer in the web app is Markdown with LaTeX, and it can show its numbers.
The Assistant states its conclusion first. It uses a table for values you will
look up, and a chart when the point is a comparison of sizes, a trend, a rate
or the effect of a parameter. Proofs and arguments stay in prose and formulas.

- **Charts** are drawn by the interface: lines, points or bars, in both themes.
  Hover a mark to read its value. Use the arrow keys on a line or scatter plot,
  or Tab between bars. Open **Data** for the exact values, with **Show more rows**
  for longer series. Shared conversations also display their charts. Some charts have a selector to switch between cases, for
  example two modes or two parameter values, on the same axes.
- **Where the numbers come from.** A chart of values you gave is drawn from your
  message. A chart of computed values is saved by the Python run that computed
  them, so the numbers shown are the run's own. Ask for a computation to be
  checked or plotted and the figure appears in the answer, at the step it
  supports. Figures that need more than lines, points or bars (heat maps,
  contours, error bars) are Matplotlib images, placed the same way.
- A file of a run that the answer does not place is shown with the run.
- **Email drafts.** Ask for an email, a reply or a letter and the message comes
  as a draft with its recipient, subject and text, apart from what the
  Assistant says to you about it. Copy each part on its own or all at once, or
  open the draft in your mail program. If an address is missing or the draft
  is too long for the link, the card tells you what to enter or copy. You send
  the message from your mail program.

A chart is not carried into a LaTeX conversion of the answer: ask for a
write-up, which works from the run's figures.

### The web app

`square-harness --gui --workspace <folder>` serves the interface at
`http://127.0.0.1:8765` and opens your browser. The terminal prints an `Open:`
address that carries the access token. One interface serves a folder: a second
one on the same folder refuses to start, and a busy port moves to the next free
one with a message.

After a restart, work that was running in a conversation comes back paused (a card
says "Paused when the interface stopped"); **Resume**, beside the message box, continues it. If another
tab changed the conversation meanwhile, a button pressed on the outdated page is
refused with a short message and the buttons redraw to the current state.

- **Conversations** are the entry point (the sidebar title is "Square Harness").
  A new conversation opens on the start page: "What are you working on?", the
  message box, then examples of what to ask for. When the first message is sent the box glides
  to the bottom and the page becomes the conversation; **New conversation**
  plays it backwards (without movement when the system asks for reduced
  motion). Ask in plain words. The Assistant answers directly, or starts
  focused jobs (a proof, a literature check, a review, …), reads their results
  and continues. Its messages carry the Square Harness logo; while it thinks,
  before its answer and between its steps, the logo's small square walks round
  its corners beside the time since the turn began, also while its jobs work.
  When its thoughts stream, that time stands beside them.
  Each job has a card in the
  conversation and a page of its own showing everything it did.
- **Search** sits above the conversation list (Ctrl+K, or ⌘K on a Mac). It
  finds conversations whose title or messages contain your words, ignoring case
  and accents, shows the matching passage, and stays within the open project.
  Outside a project, it also lists the projects whose name matches or that hold
  a matching conversation, with the titles of those conversations; opening one
  keeps the search and shows its matches. Enter opens the first conversation
  found, the up and down arrows go through them, and Escape comes back to the
  words. The shortcut brings the list back when it is folded.
- **The conversation list says where each one stands.** Under its title a
  conversation says what it waits for or how it stopped (**Waiting for you**,
  **Paused**, **Stopped by an error**), or else shows the first words of its last
  message. On the right is the day of its last change; point at it for the hour.
  While work runs, the state and its time take that place.
- **A conversation opens where you need it.** One whose work is finished opens at
  the start of its last answer; one that is working, paused or waiting for you
  opens at its end. A conversation you left in the middle opens where you were,
  until something is added to it or the page is reloaded. From the message box,
  Page Up and Page Down scroll the conversation, and Ctrl+Home and Ctrl+End go to
  its start and its end.
- **Copy** under an answer copies it as Markdown with its LaTeX source; code
  blocks have their own **Copy**. Selecting typeset mathematics and copying it
  gives its LaTeX between `$` signs.
- **From an answer to its worker.** When a reply gives the result of a worker, a
  link beside **Copy** names it (**Proof**, **Review 2**) and opens its page.
- **Code blocks are coloured** as in the file viewer when the block names its
  language (```` ```julia ````, ```` ```cpp ````, ```` ```freefem ````, ```` ```rust ````, ```` ```python ````, or a file
  extension such as ```` ```jl ````). A block with no language, or one the viewer does
  not colour, stays plain. Very large blocks, dense arrays and long runs
  of spaces or tabs can also stay plain. You can still copy the full text.
- **The text box always works** in a conversation with the Assistant: jobs run in
  the background and never block it. A message sent while the Assistant is writing
  a reply is saved at once. It may appear as **Queued**. The Assistant can
  take it into account before starting the next operation. You can ask for
  progress or change direction while jobs run. A completed change stays
  on disk. Check the job cards to see what actually ran. While
  work runs, the empty box says you can still chat. When you refer to an
  earlier or running job, the Assistant can use the whole request to tell
  apart jobs that start with the same words.
- **Ask the Assistant about Square Harness** ("what can you do?", "how does the
  review work?", "what happens to my files?"): it reads the matching section of
  this guide and answers from it. A message that calls a skill with `@` is not
  answered this way.
- **Files of the turn**: the files that workers wrote or revised in your folder, and
  those the Assistant saved itself, are offered under its final answer to the message
  that asked for them, each with its name, **View file**, **View the PDF** and its
  downloads.
- **Call a skill yourself** by typing `@` in the text box: `@prove`, `@literature_check`,
  `@literature`, `@proof_check`, `@review`, `@typo`, `@explain`,
  `@writeup`, `@document`, `@revise`, `@tikz`, `@investigate`, `@explore`, `@python_lab`. Each handle is
  the skill's name; the earlier ones (`@check`, `@quick_review`, `@referee`, `@typo_check`) still work.
  Hover over the chip above the text box to read what the skill does. The former `@detailed_review` command still starts a Review.
  For a mathematical review, point to the argument wherever you wrote it.
  It can be in a paper, a program's documentation or your message. If another
  attachment only supplies notation or examples, say so. You can also select
  `@proof_check`, `@review` or `@typo` directly. For a review of the implementation
  itself, ask in ordinary chat.
  Each skill is built for a specific goal. The Assistant can divide a larger
  task into jobs the skills can handle.
  A skill forced onto a larger task can fail in unexpected ways (for example,
  `@writeup` on a whole 80-page paper). The start page shows what people do
  with it, as eight tasks (prove and explore, read and review, look it up,
  write mathematics, change my files, code and compute, administrative work,
  memory and style) and an example request of one task after another; pointing
  at a task (or reaching it with the keyboard) shows its example and, under it,
  the workers that do it, and the examples wait while the pointer is there.
  Selecting a task, or the example shown, puts the example in the message box, to
  change before you send it. **More tips** opens **Tips**, which lists every task
  with all its examples and the workers that do it, then requests that join
  several tasks, with a search and **Try**.
  Under the tasks, what is new since your last visit in this browser (at most
  three short items, some with a link that opens **Personalization** or a new
  project), or only the version's number when nothing is; a project's page does
  not show it.
- **Send a message** with Enter (Shift+Enter starts a new line) or the Enter
  symbol at the end of the field, which turns to the ink when there is
  something to send. On the right of the text box of a conversation with the
  Assistant, two buttons act on everything the conversation runs (the reply being
  written and every job it or its cards started): **Pause** while anything works,
  which turns into **Resume** when nothing works and something is paused, and
  under it **Stop**, which ends that work for good, including scheduled jobs.
  Proposals stay. If the reply had started no jobs, your message, files and quotes
  return together if the box stays empty and unchanged until the stop is confirmed.
  A stopped reply is not added to the conversation, and the Assistant
  knows it: if your next message refers to what that reply would have said
  ("shorten it", "is that proof right?"), it asks what you mean rather than
  pick an earlier reply. Enter still sends a message while they show; when nothing works, a
  message you type puts the Enter symbol in their place. With nothing to pause,
  resume or stop, only the Enter symbol is there. An
  Exploration conversation keeps its own **Stop**. The start page and a project's page
  keep a **Send** button beside the chips.
- **Your workspace** is shown above the text box: the agent has access to the
  files in the active workspace. Click it to select another workspace, a folder
  below `--gui-root` (by default only the workspace itself). Other open tabs
  follow the new workspace and say so. Drop files onto the
  window to add them to the folder (`.tex .sty .cls .bib .md .txt .log .pdf`, code
  such as `.py .jl .rs .c .h .cpp .cc .cxx .hpp .hh .hxx .edp .idp .r .m .js .sh`,
  build files (`Makefile`, `GNUmakefile`, `Dockerfile`, `Containerfile`,
  `.mk .cmake .dockerfile`), data in `.json .yaml .toml .csv`, Jupyter notebooks (`.ipynb`),
  and `.png .jpg` figures for write-ups, up to 20 MB; a PDF up to 250 MiB, since a scanned book is large, or 32 MiB
  on a hosted instance for now). A notebook is read and
  changed as its JSON text, with the outputs saved in it; it is never run. **Attach files** lets you
  choose any file and explains why an unsupported upload is refused. When a
  name is taken, the new file gets a number. For example, another `Makefile`
  is saved as `Makefile-2`. A further copy can become `Makefile-3`. A name such
  as `Makefile (1)` is not recognised as a build file.
  In the message you attach it to, you can keep calling the file by its own
  name: the Assistant knows which copy is yours. To speak of the older file,
  say so ("the `notes.tex` already in my folder").
  You can also attach UTF-8 source files with other extensions or with no
  extension. Square opens them as text. It keeps the original filename
  when available and lets you edit, download or ask **Revision** to change
  the file. Saving a source file does not run it.
  A standalone LaTeX source also needs a free name for its PDF. If
  `talk.pdf` is already there, uploading `talk.tex` gives you `talk-2.tex`.
  Attach a source and PDF together in one message to keep their names
  together. They still need a verified build for source navigation.
  Empty files are refused, and so is a `.pdf`
  that is not a PDF (a LaTeX file named `.pdf`) or is cut short.
  Uploads preserve letters and combining marks in any script. Square composes
  accents where possible and converts nonbreaking spaces to ordinary spaces.
  If a name needs another change, for example because it contains a comma,
  starts with a dot or is too long, you can accept a suggestion, type a new
  name or skip that file. Once you choose **Save with this name**, wait for the
  result before continuing. Folder names can include punctuation such as commas.

  The file browser skips files and folders whose names are not valid UTF-8.
  When the Assistant lists the files it can access, it can also report skipped
  names with unreadable bytes shown as `\xNN`. Rename them on disk to use them.

  Dropped files stay private to the draft while you preview or remove them. They appear
  in the folder when the message is sent. A rejected send keeps the
  attachments available for retry in the same draft. If another file takes
  the displayed name before you send, remove and reattach the draft file to
  get its new name. **Attach files** opens a menu: **From my
  device** uploads files the same way, and **From the workspace** opens a file
  browser on the files already in the folder, to attach some of them. **See my
  files**, at the bottom of the folder window, opens the same browser on all your
  folders (everything below `--gui-root`) and their text, PDF and image files,
  with their extension, size and modification date. Both open in the open folder
  and can go up to the others. The model reads only the open folder, so a file
  attached from another folder is first copied into the open folder (into the
  project's folder in a project's conversation), with the upload rules: same
  types and size limit, an existing file is never replaced, and attaching the
  same file again reuses its copy. The browser works like a desktop file
  manager: double-click a folder (or press Enter) to open it, go back with **Up**,
  Backspace or the folder path; click a file to select it, Ctrl-click (⌘ on a
  Mac) to add or remove one, Shift-click to select a range; sort by name, size or
  date; the search box searches every folder. Double-click a file to attach it to
  your next message. Point at a file to show **Download** and **View file**.
  To delete one file, point at it in **My files** and click its bin, or open it
  and click the bin in the viewer's header; either way you confirm before it is
  removed from its folder, and it cannot be recovered. To delete several files, click **Delete files…** in **My files**: a click then selects
  each file to delete (Shift-click a range; open other folders or search, the
  selection is kept), and **Delete N files** removes them all from their
  folders. It cannot be undone; a deleted file open in the viewer closes.
  **View file**, a click on a file in one of your messages, or a double click on a
  file attached above the text box, opens the file viewer as a tab of the notebook beside the
  conversation (a document icon, the file's name and its ×); opening the same
  file again brings its tab forward. A link to a file of the folder in an answer,
  in a Markdown file or in a Jupyter notebook opens it the same way, and a link
  to a place in the same text (a footnote) scrolls to it. The file keeps the
  notebook's width: resize it by its left edge, up to 75% of the window, and
  keep writing your message while you read. Going to another tab and back keeps
  the file as it was: a PDF
  is not loaded or drawn again and keeps its page and zoom, and the editor keeps
  your unsaved text, caret and scroll, without asking anything. Closing the
  file's tab returns to the tab that was in front before, and asks first if the
  file has unsaved changes, as leaving the conversation does. A conversation keeps
  up to 40 such tabs open (they come back after a reload); opening one more closes
  the tab you have not looked at for longest, never one with unsaved changes. A
  deleted file's tab closes with it. The places of a report (**Section 2, line 33**)
  open your file there, at the page for a PDF. If you have edited the file since the
  report, the link follows the lines to where they are now, and says so when they
  were changed or removed. In a conversation answer, click a paper citation such as
  **draft.tex:42–48** to open the source at those lines. You can edit a matching
  workspace text file there. If the worker cited a published paper and the
  passage can be located in a TeX manuscript used in this chat, the link
  shows the manuscript filename and its TeX line numbers. It opens the same
  editor as **View file**. When the source passage cannot be matched, the
  citation opens the edition the worker read, at that edition’s lines.
  The file viewer shows a PDF in the browser's PDF viewer, fitted to the
  viewer's width (the PDF of a LaTeX source: see below), Markdown rendered with its mathematics, a Jupyter notebook as its cells (Markdown typeset, code coloured, and the
  outputs saved by its last run in Jupyter: text, formulas and pictures; HTML and interactive outputs are only
  named; **Edit** opens its text), an image as is, and
  other text files as text, coloured as in VS Code for TeX, BibTeX, Python,
  Julia, Rust, JavaScript, C, C++ (a `.h` header as C++), FreeFEM, shell, JSON (Jupyter notebooks too), TOML and YAML. Archives and
  other files are marked as not supported. The viewer can open and save text
  files up to the 20 MiB per-file upload allowance. To edit text, click in the text, type, then **Save**
  or Ctrl+S (⌘S on a Mac). Markdown is shown rendered, block by block (see
  [Asking from your notes](#asking-from-your-notes)): double-click a block to edit
  that block alone, in place, while the rest stays rendered, as in a notebook's
  cell. Leaving the block (a click anywhere else, Escape or Shift+Enter) saves
  it and shows it rendered again; **Save** at the top (or Ctrl+S) saves while
  you stay in it. **Edit** opens the whole source (at the open block's line),
  and **Save and view** saves and goes back to the rendering (Ctrl+S saves
  without leaving the source). **Ask** stays on the other blocks and saves your
  edits before asking. The check boxes of a task list (`- [ ] item`) are ticked with a click
  and saved at once, and a code block has a **Copy** button. The viewer's header holds these buttons, then
  **Copy** (the whole text, unsaved changes included), **Download** (the file as last saved) and the close button, on one line. The file
  keeps its encoding. If the file changed on disk after you opened it (the model
  edited it, for example), it is not overwritten: reload it, or copy your text
  first. Text files (code, TeX, Markdown being edited) show line numbers in the
  margin. Select a passage of a text file open beside a conversation and
  **Reply** appears under it: the passage goes to that conversation with your
  comment (see [Replying to a passage of a file](#replying-to-a-passage-of-a-file)).
  After Square Harness builds a standalone LaTeX source (`\documentclass`),
  you can switch between the source and its PDF at the same place.
  **View the PDF** opens the PDF where the caret is (or,
  without a caret on screen, where you are reading), and **View source** in the
  PDF opens the source at the point you last clicked or jumped to (or a third of
  the way down the view once you scroll). ⌘+click (Ctrl+click) a line of the
  source opens the PDF there, and ⌘+click (Ctrl+click) the PDF opens the source
  at that line, in the `\input` file or the `.bbl` beside the source when the text comes from
  one. A part LaTeX writes itself, such as the table of contents, opens the source at an estimated line. A link in a
  PDF (a table of contents entry, a reference, a citation) goes to its place, and a web address opens in a new tab. The place you land on flashes. The buttons appear only for such a pair.
  In a `.tex` file, type `\cite{` (or `\citep{`, `\textcite{`…) to list
  the entries of the bibliography, and `\ref{` (or `\eqref{`, `\cref{`…) the labels of the
  document with the title or text beside them. Type a key, an author, a year or words
  of the title, without accents if you like, then press Enter or Tab, or click. Escape closes the
  list, and Ctrl+Space opens it in a command already written. In a chapter, the list is
  that of the document that includes it, or that `% !TEX root = …` names. Unsaved
  changes of the open files count. A line under the list names what could not be read, such as a
  missing `.bib` or an `\input` whose name a macro computes. In Square Desktop, a file of
  the linked folder has the same list, read from that folder only. In a repository marked
  **Not linked**, it is read from that repository only, and a document outside it reads nothing there. Once the folder is no longer linked,
  nothing more is read there.
  A LaTeX source can be compiled from the viewer, with or
  without a PDF beside it: **Compile** (or Ctrl+Enter or Ctrl+S, ⌘+Enter or ⌘S
  on a Mac) saves
  your changes, then builds the PDF of the same name in the same folder, creating
  it the first time, and shows it at the place you were editing. If you keep typing,
  the editor stays open. In a wide notebook, the source and its PDF then stand side by side:
  the button after **Compile** shows both or the source alone, each compile updates
  the PDF, and a ⌘+click (Ctrl+click) in one goes to the same place in the other. In a
  notebook too narrow for two files, the PDF opens in its tab, and both come back once there is room.
  From a chapter, Compile builds its main document. When several documents use the chapter, or Square finds none, it asks
  which one, and keeps your choice: click **Main document** above the text to change it. A file with its own
  `\documentclass` compiles by itself. Ctrl+S (⌘S) in a chapter whose main document is not known only saves.
  Compile first saves the unsaved files the document is made of: its `\input` and `\include`
  files and its `.bib`. If one cannot be saved, nothing is compiled, and the viewer names the file.
  It does not save other files: those beside the document with unsaved changes are
  named after the build. Save a `.sty`, a `.cls` or a file whose name a macro computes yourself. Saving again with the shortcut during a build saves
  your edits and queues one build of the latest saved version. If the build fails,
  the viewer lists the errors: click one to go to its line (in an `\input` file,
  that file opens), and the line is marked in red in the margin. The common errors are explained in plain words, with
  **What LaTeX said** under them. Square builds with pdfLaTeX: a document that needs LuaLaTeX or XeLaTeX is reported, not
  compiled with them. A `latexmkrc` is ignored, and the viewer says so. A PDF older than its source says that your latest
  changes are not in it.
  LaTeX reads every file of the source's folder, whatever its kind, and `../` files up to the folder the interface
  was started on. Hidden files and symbolic links are left out, there too: a document that reads one does not compile. TeX Live before 2026 refuses `../` paths.
  A changed file that LaTeX read outside that folder, such as a style in your own TeX folder, makes **Compile** build again.
  A `biber.conf` beside the source is ignored, because it can send Biber's output over one of your files; the one in
  your home folder is read.
  In a folder with more than 300 files or 50 MB, a `./` path written in a `../` file may not be found: write it without `./`.
  A reference or citation that is not defined yet, or an error in the bibliography file, does not stop the PDF: it is
  replaced, and a line above it says what is missing. If you save a change while it compiles, you get the PDF of the
  version before, with a note to compile again. **Open this PDF** in the note shows it as it is. A PDF that the viewer
  built is replaced without asking, even if you edited the source in another program. Any other PDF already
  beside the source may belong to another document. If the editor cannot verify
  the association, **Open existing PDF** lets you inspect that file separately.
  **Compile a copy** creates a numbered source and PDF together on success.
  To replace the existing PDF, choose **Compile**, then **Replace PDF**.
  The dialog offers to download it first. If it changes before you confirm,
  the newer PDF is kept.
  **View the PDF** uses SyncTeX to match a source line to its page. It
  rebuilds a verified PDF after you save edits in the app or change a local
  input. If the build fails, you stay in the editor and the PDF is preserved.
  Changing the source outside the app can require confirmation again.
  A PDF or a figure whose source, or a file it reads, was changed after it was made
  says so above its pages, until it is compiled again. A PDF open in the notebook
  whose file is no longer in your folder says that too, and stays readable.
  **Revise** can replace a PDF built here. If a revision or a partial undo
  loses a reference or the bibliography fails, the earlier PDF stays in place.
  If only the combined version fails after another edit, you may see the PDF
  of the revision without that edit. A note tells you which version you have.
  **View the PDF** and **Download PDF** on a document in an earlier
  message also check the latest saved version. If a different PDF took
  its place, the buttons open the source so you can check it. If the file
  changes while you open it, reopen it from the source.
  An unsaved source draft stays in the editor when you switch to the PDF and
  back. If another edit is saved in the meantime, you can copy your draft or
  reload the saved version.
  Every PDF opens in the app's own viewer: a PDF of your folder (with or
  without a source beside it), a write-up's or a summary's, a PDF a Python run
  saved (its link in the conversation opens it there; a click with ⌘ or Ctrl
  still opens a browser tab), the pages of a Word file, and a source file read
  at a page, which opens at that page. A PDF of your folder over 8 MiB, such as a
  scanned book, opens on the pages in view and fetches the others as you reach
  them; pages wider than those seen so far (a landscape page) refit the zoom once
  they appear, keeping your place. Use the − and + buttons, or pinch on a
  trackpad, to zoom (the pages follow your fingers), or type a percentage and press Enter.
  **Fit** fits the width. In a panel narrower than the page (beside a conversation, on a
  phone) a text is fitted by its lines, its margins out of view; **Fit**
  then shows the whole page, and brings the lines back. A PDF with an outline (its bookmarks: a
  LaTeX document's sections with `hyperref`) has an **Outline** button left of
  the zoom. The outline opens over the left of the pages, as in the browser's
  viewer: an entry with entries under it opens and closes with its arrow
  (those the PDF marks closed start closed), and clicking an entry brings its
  heading to the top. It stays open until you click the button again or press
  Escape. A PDF without an outline has no button.
  A **●** on its tab marks a file with unsaved changes. Closing or leaving it asks first:
  **Save**, **Don't save** or **Cancel**. If the file changed on disk meanwhile, **Merge** puts
  both versions together, as for a file of the linked folder.
  Text files are best saved as UTF-8. Older files in Latin-1 or
  Windows-1252 (accents saved by an older editor) are read too. For a TeX
  source the reader respects a declared encoding such as `\usepackage[…]{inputenc}`.
  Quoting the same command in a program or a data file leaves its encoding alone. UTF-16 files
  with a byte-order mark (as some Windows editors save them) are accepted and
  read as UTF-16; the confirmation says so. A file that
  cannot be read as text is named in the error so that you can remove it.
  Approved file edits use the replacement text's encoding declaration, or UTF-8
  if none is present. Changing a declaration to `utf8` also converts the saved
  bytes; characters unavailable in the requested encoding are refused before
  the file changes. Saved template copies use UTF-8, including UTF-16 originals.
  When the Assistant replaces one passage, it needs enough surrounding text
  to identify it uniquely. Two passages can look alike to the Assistant when
  one has a space and the other a page break.
- **Learn my writing style**, under your instructions in **Memory**, teaches write-ups how you
  write (see [Writing styles](#writing-styles)).
- **Job pages** show live output, every attempt and review, sources, budgets and
  saved files. **Pause** saves at the next checkpoint and **Resume** continues with
  the remaining budget. When a proof or literature job stopped on a limit,
  open the job to adjust its allowance. You can add working time, output
  tokens, research input tokens or proof attempts. The change is
  recorded in the job and its report. **Delete…** on a proof page moves an idle
  proof to the workspace trash after a confirmation. A job started by a
  conversation belongs to it: **Pause all** and **Stop all** on its page pause or
  stop the whole conversation, and **Resume all** resumes the whole conversation
  (the button says **Resume** when only this job can go on: it had ended while its
  work could continue, for example after a stop or on its allowance, and it
  continues in its conversation). **Resume with more budget…** is offered for such
  a job once it has ended. A job never runs twice at once (from its page and from
  its conversation). Jobs started from the New forms keep their own controls. A
  paused conversation still answers a new message; the paused work waits for
  **Resume** beside its message box (**Resume all** on a job's page). **Stop**
  beside the box (**Stop all** on a job's page) ends the conversation's work for good: paused or
  running work cannot be resumed, and the jobs keep their saved work on their own
  pages. Stopping an investigation finishes it with a report on the evidence
  collected so far. In an empty text box, the up arrow brings back
  the last message you sent, as in a terminal; the up and down arrows then walk
  through the earlier messages of the conversation (in a new conversation, those
  sent from this browser tab). Pause the conversation's work with **Pause** beside
  the box; **Esc** only closes a menu or a panel. A
  message you have not sent yet is kept with its conversation while the browser tab
  stays open, so it is still there after a reload or a visit to another
  conversation (attachments are not kept). When work ends while you are looking at
  another tab, the tab's title says so (for example "∎ Proof finished") until you
  come back. "Back to
  conversation" returns to the chat that started the job. The standalone forms (New proof, New literature review, New review, New
  write-up) start a job without a conversation.
- **The sidebar footer** shows the model and its status and phone pairing,
  then four buttons:
  - **Parallel work** shows running and queued jobs, with controls to pause,
    stop or cancel them. It shows the fixed capacity of ten job slots and
    200 simultaneous model requests. The button shows how many places are in use,
    and a dot with a soft halo marks conversations whose work is running, with how
    long it has run.
    A conversation turn starts at once and takes a job place only when it
    starts its first worker: a direct answer never waits behind long jobs, and
    a turn that needs a worker waits in the queue (in order of request) for a
    place; a turn you resume goes ahead of new work. Cancelling that wait
    pauses the turn, which keeps its work.
  - **Personalization** chooses the theme (Blue, Black, White or Paper, Black by
    default, or following the system: Blue when it is dark, Paper when it is light) and one of eight inks
    for buttons, links, your messages and the logo, and the **Background**: a
    square tilted in the page's colour, in front of a soft light in the ink
    (**Square**, the default); the same square with a small theorem on it
    (**Odd numbers**, 1 + 3 + 5 + … = n²; **Quarters**, ¼ + 1⁄16 + … = ⅓;
    **Archimedes**, the disc in the square); **Squared paper**, a school
    notebook's small squares over the whole pane, in the ink, with a red margin
    rule left of the text (the interface's first look); or **None**. Black uses
    VS Code's dark greys. For the square, **Place** puts it **Off the edge**
    (most of it beyond the conversation's right edge, fading towards the text)
    or **Under the text** (whole and fainter behind the conversation); the start
    page and a project's page show it large on the right, and it glides from
    one place to the other. **Movement** says what it does while the assistant
    or its agents work in the open conversation: **While thinking**, the figure
    develops with the number of agents at work (the square turns slowly, and
    copies peel off it, or one more band or one more quarter is drawn on it; in
    the disc, the polygon gets one more side) and comes back to rest when they
    stop, and the light flares once when a piece of work finishes; **Never**,
    the figure stays at rest. Nothing moves when the system asks for
    reduced motion, and no background is drawn when it asks for more contrast.
    All of these are remembered in this browser. It also opens **Learn my writing style** and saves standing chat
    instructions and LaTeX commands across folders under the same GUI root. New chat turns and write-ups apply
    these preferences alongside the current request and any project notes. On the **Memory** page, with your
    instructions, **Typo Check: words to keep** lists
    the words every typo check accepts as written (names, terms of your field, your own spellings), separated by
    spaces or commas; a sentence there ("Keep “well-posedness” with its hyphen.") is an instruction the typo
    check follows. It starts with common terms of mathematics that dictionaries lack. When you tell the
    Assistant that a flagged word is right, or to keep a spelling, it saves that as one of its notes (listed on
    the same page); the typo check gives those notes (their first 6,000 characters) to the calls that judge its
    corrections. The worker checks Memory permissions again before sending a request, including a retry.
    If you disable Memory or change a note during a check, the worker drops its previous copy.
    Requests already sent cannot be recalled.
    The **Shortcuts** tab of Personalization changes the keys of three actions: find in
    the open file, save, and search conversations. Square Desktop adds two: open a file of the
    linked folder, and search in all its files. Click one and press the new keys; keys that
    already do something are refused, and **Reset** brings the original ones back.
    The choice is kept in this browser.
  - **Tips** shows example requests by task, each with **Try**, which puts the
    example in the message box of a new conversation, for you to change and send
    (it asks before it replaces a message you wrote there and did not send), and,
    folded under them, every worker with its `@` command and the warning that
    forcing a worker can lead to errors, and what each small square means.
- **On a phone**: launch with `--gui-host 0.0.0.0` and open the printed address
  once; the phone stays paired. This is plain HTTP on your network: use it only
  on a trusted network, or through an SSH tunnel or a VPN.

In a new workspace the model may list, search and read TeX and BibTeX, PDF,
Markdown and text, code (Python, Julia, Rust, C and C++, FreeFEM, R, MATLAB,
JavaScript, shell), build files and data files. You can ask the Assistant to
read, write or edit code in these languages. Python Lab runs Python only.
Folders with saved file-type restrictions keep those choices. In an older restricted folder the new code group requires explicit
permission through `POST /api/settings`. Explicitly attached files stay
available to their conversation and its fresh review. You can ask Document
to save text from the conversation as a new file, including an exact copy.
If the name is taken, it numbers the new file. On desktop, if you specify
an exact destination that is already in use, Square leaves it unchanged.
To change an existing file, ask for the change (see **Revision**).
If a reply named a source file, you can ask to save that example without
typing the filename again. A filename can also have no extension.

For other source formats, Square reads only versions you attach or create.
After editing a source in another editor, choose **Attach files** → **From
the workspace** and select it again. Files marked **Attach as text** become
readable when you attach them. This also works for a source already in the
folder that Square has never opened. Attaching from the open workspace
keeps the original path. Uploading from your device creates a separate copy.

When the Assistant uses the file approval
dialog, check the diff before approving it. SH refuses the write if the file
has changed since the displayed diff.
Chat mathematics and sidebar previews use supported macros from your requests,
attachments, your LaTeX macros (under **Memory**), selected writing style and an unambiguous saved
template. Request and attachment notation outrank personal defaults. Use
`\newcommand{\RR}{\mathbb{R}}` or a command with a declared number of arguments
there. KaTeX's rendering and expansion limits still apply.
You can reuse a PDF from an earlier turn in a review or write-up by referring to
it as the earlier PDF or by giving its filename. If several uploads could match,
give the filename you want to use.

Temporary model or source outages leave saved work resumable. Resuming retries
the same child job.

### Following agents in a conversation

Each skill the assistant delegates shows as a card in the conversation: its
icon, its name, the step under way with its state square and, while it works, its
working time, one small square for each of its steps when their number is known,
and **Open in notebook**
(and a write-up's document buttons). Under a write-up's card, once its style is
chosen, one line says which it follows (your saved style, or the usual style of
the field, with **Learn yours from your papers**), and another says when your
LaTeX macros or your standing instructions were given to it (**See them** opens
**Memory**). The Assistant's reasoning, when the model shows it, stays folded under
**Thought**, with its length; click it to read it. Thoughts with nothing between
them are one. Each
step it takes reads as one grey line in plain words (**Looked it up on the web:
“…”**, **Ran Python on this computer**, **Stopped a worker**); a web answer, a
program's output or the reason of a step that failed folds under its line. Cards have no buttons of their own while
they work: **Pause** (or **Resume**) and **Stop**, on the right of the text box,
control them with the rest of the conversation's work. A job's card keeps **Cancel** while it waits for a free slot, whoever started
it. A job that must write a file another job of the conversation is writing
waits for it, and its card says which job it waits for. Work that has not started
has a card too. A proposal offers **Start now** when ready or **Approve**
when it still needs an input. Its card names the work it is waiting for.
Choose **Dismiss** to decline it.
A scheduled job says what it waits for. You can **Cancel** it. Its card
offers **Run now** when the job can start. When it starts, a line in the
conversation says so.
The Assistant's status says **Answering** only while it writes; otherwise
it says what the jobs are doing ("Proof running", "2 jobs running", "Scheduled").
A model step that answers an earlier message is labelled with that message.
**Parallel work** also lists your other conversations that have work going on. **Open in notebook** opens the skill's own
tab at once. Every worker's page has the same layout. Its head says who works
(its icon, its name and what it does), then the state (**Working**, **Paused**,
**Done**, **Stopped**) with the working time, which counts the seconds while it
works, and the buttons that state calls
for (**Pause all** and **Stop all** while it works, **Resume** when it is paused,
which is **Resume all** for a job of the conversation or **Resume** when only
that job can continue, **Download**, **.tex**, **PDF** or **Copy** when it has finished, **Ask
again** when a worker without a job stopped or failed: it puts your request back
in the message box), then one sentence: what it is doing now or, once it has
ended, how it ended and what that is worth (“The second reader is the same model,
reading the proof afresh. This is not a formal proof.”), which its card in the
conversation says too. A proof whose answer refutes the statement says so. While the worker works the
square fills, empties by half, fills again, empties, and turns a quarter before
it starts over. Then the views, always in this order, each shown only when it has
something, with its count beside its name:

- **Result**: the page opens here. While the worker works or is paused, its
  steps stand in three lists, **Done**, **Now** and **Still to do**, each with a
  line on what came of it, and under them what it has saved so far (a written
  proof under check, a first reading, the plan of a document). Text it is still
  writing is not shown there. A worker that chooses its steps as it goes (a
  Literature Check, a Web Search) lists what it has done, with counts, and its
  answer as the step to come. Once it has ended, **Left for you** says what is
  still open (objections, gaps, missing material, a choice that is yours) when
  there is something, then comes the result; the steps are folded under it (**How
  it went, step by step**). The corrections of a typo check can be ticked and sent
  from its page as from the reply.
- **Attempts** (a proof): one line per attempt, with what came of it; open one for
  its answer and its review with the objections.
- **Plan** (an investigation): its question, its steps and what each one waits for.
- **Sources**: what it read: the files given, the sources, the evidence and the
  check of the citations; for a Web Search, the pages it opened and which of them it read a passage of.
- **Details**: everything technical: the figures (attempts or rounds, output
  tokens, working time, and the **Average speed**: the output tokens the
  provider reported over the working time, shown after five seconds of work
  once a count exists), the model, its Reasoning level, the whole request, the records of
  the run (its calls, the outline and the compile log of a write-up, what it is
  writing at the moment and for how long that model call has run), what the worker gives and how it works, and all the
  files of the run.

A job resumed from its own page is controlled from the head of that page, and by
**Pause** and **Stop** beside the message box like the rest of the conversation's
work. A worker without a job of its own (an
Exploration, a Document) has the same page, without an average speed: what such a
worker reports is the allowance it was charged, not what the model wrote. Workers
that start together share one card that unfolds into their list.

Open **Notebook** with the button in the conversation's title bar. It has two
fixed tabs, **Contents** and **Findings** (and **Investigation** during an
investigation), then one closable tab per page you open, like browser tabs.

- On a phone the notebook covers the conversation: **‹ Conversation**, first in
  its bar, goes back to it. The open pages have a line of their own under it.
- When a conversation has several workers of the same kind they are numbered in
  the order they started (**Proof 1**, **Proof 2**), in Contents and on the tabs.
- **Contents** lists the agents (working first, each with its status and how
  long it has run), the files you gave in this conversation, and the **File
  changes**: the edits made in the linked folder, then the files produced, each
  with what made it, **Open** and **Download**. Select an agent to open its page. In
  the desktop app, select an edit to go to it in the conversation.
- Every worker opens as its own tab, laid out as above. Older links to these pages open the conversation with the tab in
  front, on the view that now holds the section they named.
- A **file** or a document an agent produced opens as a tab too, in the file
  viewer (see **The web app**).
- **Findings** shows results and sources available in this conversation or project.
  A proof the second reader accepted has the same square and the same words there
  as on its card, in Contents and on its page. **Open its page** goes to the page of
  the worker that produced a result.
  Work that has produced nothing yet (a proof still without a candidate, an
  answer that came back empty, a sandbox run that failed without printing
  anything) is not listed, nor is a run that the finished answer of its own
  exploration replaced by a later run. A run that failed or stopped at its time
  limit is labelled so, with what it printed before it stopped.
- **Investigation** (during an investigation) is laid out as a worker's page. Its
  **Plan** lists the research question, the steps and what each one waits for;
  **Time and usage** is in its **Details**.

On a wide screen the notebook opens beside the conversation. Drag its divider
or focus the divider and use the arrow keys to resize it (End widens it fully).
It can cover up to 75% of the window; the conversation narrows to make room and
switches to compact margins and controls. On a smaller screen
the panel overlays the page. On a phone it fills the screen. The button with two
outward arrows, left of the notebook's close button, expands it over the
conversation, its title bar and the message box, up to the conversation list
(the whole window when the list is hidden); the same button, its arrows now
pointing inwards, brings it back to its width. Your unsent message, attachments
and running work stay as they were underneath. The expanded notebook stays
expanded after a reload; closing it ends that, so it reopens beside the
conversation. Changing tab is immediate: every tab you have opened stays as you
left it (its scroll, its loaded text, its open rows) until you close it. Closed and
opened again, or when you come back to the conversation, the notebook shows the page
that was in front, where you were reading it (until you reload), files and PDFs
included. The page of work that ended while the notebook was closed opens at its top,
and a file opened at given lines opens at them. In a narrow notebook two open pages or
more have a line of their own under the fixed tabs. Close
the notebook with Escape or its close button. The URL identifies the tab and selected item, so
you can reload or share a link within the same authorized workspace.

### The terminal

`square-harness --workspace <folder>` opens a prompt. Proof is the default: type
a statement, or `/prove <statement>`. Other commands:

| Command | Purpose |
| --- | --- |
| `/explore` | Switch to exploration chat |
| `/check <result>` | Find or verify a reference using scholarly databases and cached sources. |
| `/literature <topic>` | Write a literature review of a topic |
| `/quick_review`, `/referee`, `/typo_check` | The review kinds (the manuscript comes from `--research-file`; `/detailed_review` is `/referee`) |
| `/explain [query]` | Chat that explains a result, a passage or a paper from its source |
| `/writeup <instructions>` | LaTeX write-up of `--research-file` notes in the `--template-file` style |
| `/python-lab` | Python in the sandbox |
| `/review` | Fresh-context critique of the last answer |
| `/proofs`, `/proof-report <id>`, `/resume <id>` | List, read and resume proofs (reading needs no model) |
| `/researches`, `/research-report <id>`, `/research-resume <id>` | The same for reports and other jobs |
| `/investigate <question>`, `/investigations` | Start a guided investigation or list saved runs |
| `/investigate-resume <id>`, `/investigate-report <id>` | Resume or finish with the evidence already saved |
| `/record`, `/record all`, `/record <chat-or-project-uuid>` | Inspect unfiled workspace jobs, every scope, or the research record of one conversation or project. A filed conversation opens its project’s record. As in the Findings tab, work that has produced nothing yet is not listed. |
| `/experiments`, `/skills`, `/status`, `/help` | Saved experiments, skill files, settings, help |

For scripts, run one job and exit:

```bash
square-harness --workspace ~/research/my-paper --mode referee \
  --research-file paper.tex --prompt "Referee this paper." --output report.md
```

The exit status is 0 when the job completed, 1 when it was unsuccessful and 130
when it was paused or interrupted. Jobs started in the terminal appear in the web
app and the other way round: both use the same saved files.

## The skills

Each worker has one name, the same on its card in the conversation, its notebook tab, the task list, the
`@` menu and **Tips**. The `@` command is typed as before.

| Worker | You get | Web app | Terminal |
| --- | --- | --- | --- |
| Conversation | Answers, with focused jobs when needed | type a message | web app only |
| Investigation | A research plan and an evidence-linked report | `@investigate` | `/investigate` |
| Proof | A proof, its review and every attempt | `@prove`, New proof | `/prove` (default) |
| Exploration | Approaches and useful first steps with heuristics labelled | `@explore` | `/explore` |
| Literature Check | A focused reference question or a bibliography audit | `@literature_check` (or `@check`) | `/check` |
| Literature Review | A survey of the requested question, with theorems in their settings, proof ideas and linked references | `@literature`, New literature review | `/literature` |
| Proof Check | Is this proof correct? Verdict and located issues | `@proof_check` (or `@quick_review`) | `/quick_review` |
| Review | Two independent whole-manuscript readings combined into a pre-submission report | `@review`, `@referee`, New review | `/referee` |
| Typo Check | The typos and presentation problems of a manuscript, each correction checked | `@typo` (or `@typo_check`), New review | `/typo_check` |
| Explanation | A result and its proof, a passage or a whole paper explained from its source | `@explain` | `/explain` |
| Write-Up | Your notes or results as LaTeX in your own style, or a summary of the conversation | `@writeup`, New write-up | `/writeup` |
| Document | A new workspace text file, such as a report, plan, script or data table | `@document`, automatic | web app only |
| Revision | An in-place edit to a workspace text file, with a saved diff and whole or per-change undo after the turn | `@revise`, automatic | web app only |
| TikZ Figure | One figure as a standalone TikZ file and its PDF, from a description or a picture | `@tikz` | web app only |
| Python Lab | Your computations and plots, run in a sandbox | `@python_lab` | `/python-lab` |

Three workers are not in this table because you do not call them by name:

- The **Numerical Check** (the sanity check) is the short Python check that Exploration, Proof and Review run themselves; see
  [Python Lab and the Numerical Check](#python-lab-and-the-numerical-check).
- **Summary** is the summary form of the Write-Up. `@writeup` with nothing after it starts it, and so does
  the Assistant when you ask for a summary document; see [Write-Up](#write-up).
- The **notes** writer changes a Markdown file from its own conversation, when you ask about it with **Ask**
  in the file viewer; see [Asking from your notes](#asking-from-your-notes).

The Assistant and all workers use a sampling temperature of 1 by default, including
on retries. To run an experiment at a different temperature, pass `--temperature`
when starting Square Harness. Proof also accepts `--proof-verify-temperature` for
its verifier and restores its saved settings when resumed.

### Conversation (the Assistant)

Use it for anything: a question, a doubt about a step, a request mixing several
tasks. It exists in the web app. In the terminal, `/explore` is ordinary chat
without workers. The Assistant answers short questions itself. Otherwise it gives a precise
objective to a worker: a proof, an exploration, a reference check, a
literature review, a manuscript review, an explanation or a write-up. It then reads the result,
its status and what remains open, and decides what to do next. Independent
workers can run at the same time on an OpenAI-compatible server
(`--assistant-concurrency`: 1–4 for the original profiles, 1–5 for DS4). All
background workers have their own run budgets. The conversation reports their
combined usage. A worker cannot start other workers.

If you ask for a file alongside a proof or manuscript check, say when
you want it saved. The Assistant records the conditions it identifies
for each file in its first decision. A completed review can find an error.
If you require a positive verdict, the writer waits for a reviewed proof
of the claim. An independent document can proceed during that check.
You can change the request or withdraw a file while work is pending.
The Assistant can replace an abandoned approach and keep working on
independent tasks while it waits for clarification. If you limit access to
an original, the replacement still has to respect that restriction.
The model can still misunderstand a condition or miss an output. Check
the reported files and the verdict before relying on them.

You can limit a request to supplied material or rule out online lookups.
The Assistant records the restriction with its plan. A direct job without a
plan may make a separate call to the chosen model to interpret the restriction.
That call can add time and token charges before the job starts. If permission
is unclear, retrieval stays limited to supplied material. Older saved work
without a recorded decision can also resume with this narrower scope.

If a manuscript contains several arguments, name the one you want checked.
Even an unnumbered argument in prose may be the target. An ambiguous request
can prompt a question. The verifier distinguishes illustrative code from an
observation that relies on running a program. For the latter, keep the saved
experiment with its code and output available for inspection.

Long document and TikZ drafts can continue across several model calls. The
writer can reopen earlier draft text and selected sources. Each continuation
uses the remaining job allowance. A partial draft can still need editing.
For slides, inspect the proposed PDF crops and ask for the whole page when
a crop misses part of the figure.

**Working with code.** To find a bug, ask in chat and describe the behaviour
you expected. To change the file, name the file to edit. For example, “Fix
`solver.cpp` to match the algorithm in `reference.py`. Leave `reference.py`
unchanged.” The Assistant can plan one revision per file to change. Supporting
files remain read-only. If the proposed changes conflict with the roles of the
files, the Assistant checks the plan again and can ask you to clarify the target.
Ask for a new file by name to have Document create it.

You can select **@python_lab** or describe the result you need in ordinary
chat. The Assistant chooses the tools and starts the necessary work, including
a calculation in Python Lab. If a necessary input is missing, it can ask
for that input. See [Python Lab and the Numerical Check](#python-lab-and-the-numerical-check).

**Questions on a card.** In the web app the Assistant can put its questions on
a card under its reply. The card shows one question at a time, with a
numbered square for each question, filled once you answer it; click the square
of a question you have already seen to go back to it. Click the option you
choose, or press its letter (several when the question allows it), or write
your own answer in the field under the options. You can also add a note to a
choice. **Next question** leads to the following question and **Previous**
goes back. On the last question, click **Send answers** to submit your answers.
You can leave some questions blank. Only the options you pick and the words
you write count as your answer.

To answer in your own way, write a message as usual. The card closes and the
Assistant reads your message with the questions it asked. You can unfold the
card later to see the choices. Answers in progress survive a reload of the tab.
If the turn stops or fails before saving a reply or starting work, the card
reopens with your answers so you can change them and try again.

The Assistant asks for information it cannot find in the conversation, in your
files or in its notes about you when a wrong guess would cost more than the
question. If a check could concern several proofs, it can ask which one you
mean. If it picks a file for a check or review on its own, it asks you to
confirm the file before starting. For a write-up other than slides or a poster,
the Assistant looks for the intended audience and any constraints, such as the
students' level, the duration of an exam or a page limit. It asks only about
details left open by your request, the conversation and its notes.

You can also ask to be tested on a chapter before an exam or interviewed before
a paper is written. The Assistant can then ask a series of questions over
several cards. Tell it if you want more questions before work starts, or none.

**Reply to a passage.** Select part of a reply with the mouse (or the keyboard,
or a touch screen's handles) and a **Reply** button appears under it. Click it:
a bubble recalls the passage on one line (its lines a space apart, its end
fading out when it is longer than the bubble; hover it to read all of it) and
takes your words about it. Enter (**Add to
message**) puts the passage and your comment, if any, in the message box, to
send later with other passages, files and your message. Ctrl+Enter (⌘+Enter on
a Mac, **Send reply**) sends your words at once as a reply to that passage,
with what the message box already quotes or attaches; the text typed in the box
stays there. Escape closes the bubble. While the bubble is open, select another
passage and the bubble moves to it with what you typed. Scroll and the bubble
follows its passage; when the passage leaves the screen, the bubble stays at
the edge, and you can go on writing. Code is quoted as code,
with its language. Formulas are quoted as their TeX source; part of a formula quotes the TeX of that part (whole symbols,
fractions or groups: select inside a fraction and the fraction is quoted). The passages in the message box are small chips side by side,
each showing the first words of its comment (of the passage, without a
comment); hover one to read all of it. Click a chip to edit it: the
conversation scrolls back to its passage, marked, and the bubble opens with
your comment. Enter, or a click elsewhere, saves it (with the passage you
selected meanwhile, if any), the bin removes it, Escape leaves it as it was. The
passages in the message box stay there while you visit another conversation or
reload the page, as an unsent message does. The Assistant and its
workers read each passage and its comment before your message, and later turns
still see them. With the box empty, the last comment is sent as the message. A
sent message shows its passages as chips above it, and a click on one scrolls
to its reply. Passages of a file open beside the conversation are quoted the
same way; see [Replying to a passage of a file](#replying-to-a-passage-of-a-file).

**Create file.** A code block of a reply has **Create file** beside **Copy**:
it proposes a name (the conversation's title, with the extension of the
block's language) and Enter saves the block as a new file of the conversation's
folder, never over an existing file (the name gets `-2`, `-3`…). The file opens
in the viewer and joins the conversation's files: the Assistant and Revision see
it, and what you change in it.

**Work during work** follows a few rules.

1. **The text box always works.** A job the Assistant starts runs in the
   background with its card; the reply ends at once and you can go on writing. A
   message sent while a reply is being written is answered right after it.
2. **Results come back by themselves.** When a job ends, the Assistant reads its
   result and reports it in a new message, or starts the next piece of work.
   Each result goes back to the message it answers. If the planned review
   could not start, the delivery notice can also show that a separate review
   finished on the same versions of the files given to the report writer.
   Open the review card to see what it checked.
3. **Pause, Resume and Stop**, on the right of the text box, act on everything
   in the conversation, the reply being written included; Pause turns into
   Resume when only paused work is left. A reply paused before it wrote anything
   keeps your message, and **Resume** answers it. A message waiting for its
   turn when you press **Pause**, or a card you started a moment before, waits
   for **Resume** too, after the paused reply; **Stop** keeps that message and
   answers it. When the model provider
   pauses a job (busy, rate limit), a line or the Assistant says so, and
   **Resume** continues it. A job whose progress cannot be saved (a full
   disk) pauses the same way before its next model call. If a worker cannot
   read its saved inputs or progress, restore access to the files and press
   **Resume** to continue from its last saved step. If a worker's result file
   was cut short before the conversation received it, the resumed worker can
   save its result again. Stopping an older worker
   keeps its saved timeline and usage on its card.
   Once a conversation reaches 32 MiB, the interface refuses new messages,
   card starts and reviews before calling the model. This counts the full conversation after restoring
   repeated text, so the file on disk may be smaller. A Linux server running
   low on memory can refuse a request earlier. You can try again after other
   work finishes. Your draft stays in the box so you can copy it into a new
   chat. Work already in progress can still be saved up to 64 MiB, counting
   the full conversation. If a reply would exceed that limit, it may not appear
   in the conversation even after you click **Resume**. The work of running
   workers is saved apart and does not count, so many of them can run in a long
   conversation. If a finished result cannot be added to the conversation at
   once (a full disk), it is kept and added at the next save.
   After a restart, work that was running comes
   back paused and nothing starts until **Resume**; work begun on another
   model endpoint waits, with a line (or, for a job, its card) saying why, until
   you resume it there. This includes a message still waiting for its first reply.
   If an older queued message has no recorded endpoint, check the server named
   in the notice before choosing **Resume**. **Stop** discards that held message.
   If another tab has started new work, a stale **Stop** refreshes the controls
   so you can check what would stop.
   In **Parallel work**, you can cancel a job still waiting for a slot.
   **Stop all** also drops replies waiting on completed jobs. If the Assistant
   says it could not save a finished reply, **Resume** retries that save
   without asking the model for another answer.
4. **In words**, you can ask the Assistant to pause, resume, stop, start,
   schedule or cancel a job ("pause the proof", "resume it", "don't run the
   write-up"). It acts only when you ask, and says what now waits for you. A
   resumed job goes on from its saved work.
5. **Proposals.** The Assistant can offer an optional follow-up beyond your
   request. You decide whether to start it. When independent work is under
   way, you can defer the follow-up until that work ends. The Assistant
   schedules the steps of your original request itself.
6. **Scheduled work.** Suppose you ask the Assistant to check a reference,
   use it to prove a lemma, then add the proof to your notes. Proof waits
   for the reference check and the edit waits for Proof. A separate request
   to list typos can run alongside the reference check.

   A job that can report a failed check may still run after that check ends.
   A job that needs a successful check stays blocked if the check fails.
   The same goes for jobs that depend on the blocked job. **Run now** cannot
   skip a required result. You can cancel the blocked work and ask again
   with the missing material.

   Python Lab starts automatically when the inputs for a planned calculation
   are ready. Earlier conversations can still have pending Python Lab proposals.
   They keep their original approval and dependency rules and expire when you
   send a new message.

   A revision that finishes with no changes can pass that outcome to a later
   job. A missing or unreadable result cannot stand in for a successful revision.

   A file can depend on a reviewed proof, a refutation, or either outcome.
   A refutation does not establish the original claim. When unreviewed
   findings are allowed, **Run now** can include them with a warning.
   A required reviewed result cannot be waived that way. The Assistant
   can also prepare a file directly. Check the exact proposed change
   before approving it and look for the actual saved file or download.

   A worker can report an obstacle while it runs. For example, Python Lab
   can report missing data even if it successfully listed the available
   files. A calculation with an unresolved obstacle remains incomplete.
   The Assistant can
   change course and drop jobs that depend on the old method. The card of a
   job it replaced says so, and keeps what that job had saved. A planned job
   that has nothing left to do is marked **no longer needed**. If a
   job still needs a decision, its card offers **Run now** or **Cancel**.
   A formatted summary or write-up creates downloads. Ask for a reply
   in chat when that is all you need.

   With a model that can read images, the Assistant can inspect the layout
   of a page in a PDF attached to your request. If the file changes,
   attach the current version again. Text extraction can lose fractions
   and other layout information. Check which pages were actually read.

   Name any restrictions on who may read an original. Square must interpret
   those instructions and can make mistakes. Keep sensitive material outside the workspace
   when a mistake would disclose it.

   Pausing a job keeps dependent work waiting. **Stop** also stops scheduled
   work and leaves proposals open. A job you start keeps its original card,
   model and reasoning level. Cancelling a queued start leaves your other
   questions in the queue. The queue and Up-arrow history show only your messages.
7. **Files.** Two jobs that write the same file take turns.

Independent jobs can continue while the Assistant changes course. When
several jobs contribute to one answer, the Assistant waits for their
results before giving its conclusion. You can still follow the jobs on their
cards. Independent answers can arrive separately. When a reply could still
delegate work, its text may appear all at once after the model finishes.

If you ask how to prove a specific proposition in your draft, the Assistant
assigns the mathematical work to Proof. You can ask for an outline and say
whether a related result would also help. If you ask to append the steps,
Write-Up uses the results from Proof. A walkthrough of an argument already in
the draft goes to Explanation.

In an ordinary chat you can ask the Assistant to find a link, check an
announcement, or research a practical question online. For a quick lookup it
answers directly with the source. When it needs several sources, a **Web Search**
card shows the work and its answer appears in the conversation. You can follow up
about a source or ask a mathematical question about the result. Use Literature Review
for a scholarly survey of published results and Literature Check for a particular reference.

When you need a particular formula or table, ask for the passage and its
source. The Web and paper readers keep common fractions, powers and indices,
table columns and indented examples. An unfamiliar formula may be marked
`[unreadable MathML]`. Check important expressions against the original.
The readers use the static page and can miss content that depends on a
browser. If a bibliography is missing from the index, the Assistant can
select its heading in the page, in any language.

You can also ask to read the abstract and version history on an arXiv
page, including when a paper has been withdrawn. The Assistant can cite
that page as metadata. Claims about the body of the paper still require
a readable copy. Public TeX, BibTeX, Markdown, Sage and Atom files can be
read as text. The reader runs no code from them.

A **Partial report** in amber means you can read some findings. Open the card
to see which questions remain unanswered or which checks failed. For example,
the Assistant may have read a calendar but only seen a preview of one event
page. It can keep the other events with their sources and qualifications.
An answer can be complete even when it needs a qualification. The reader
never shows a finding that failed the checks.
**No verified report** means there was no checked finding to pass on. The card
then shows only what the reader said remains open, if anything.
The reader checks links again when it puts the report together, even
when the report contains only open questions. A malformed address in
one lookup does not prevent the reader from using other sources.
The checks cover the citations and the pages read. Even a finished report can
miss something. An address shown as code can come from the page text or
from removing query parameters from an example. This does not mean the
Assistant visited that address.

You can ask the Assistant to read only specific public pages. Include their
HTTPS addresses in your message. When the Assistant selects those pages
for a restricted search, the reader can open them and check site access
rules. It follows the sites' own redirects from those pages, for example from
a `https://doi.org/…` link to the publisher's page. Cached copies must also
come from a selected page and have a valid public destination. The reader
cannot search the wider web or open another page on its own. You can
also ask to work entirely offline.
When the pages support a conclusion without stating it directly, the reader
can explain how it follows and say what the pages leave open.

The Assistant can open a public page or query a public API directly. It can
read JSON, CSV and TSV, including records beyond the opening preview. If you
already have the values, the Assistant can draw them directly in chat.
For a calculation, Python Lab can use complete cached responses from its
assigned research, including pages the report did not cite, within the sandbox
input allowance. The sandbox stays offline. When coverage is incomplete,
the Assistant can show the supported portion and say what is missing.
If the report fails after a page opens, the saved data can still be used
for a calculation that accepts partial results. A calculation that requires
a successful report waits for one even if a partial report is available.
When work depends on a successful Web check, the reader must report
whether the sources establish every required fact. If the report is
incomplete or partial, the work waits. The Assistant can retry the
original assignment once. Only a complete report from that retry clears
the requirement. If gaps remain, the Assistant can explain what it found
and what remains open. A separate lookup cannot clear the requirement.
When browsing is disabled, a link alone may be insufficient. The Assistant
can ask for the relevant text.
If the saved page is unavailable and there is no other usable input,
the Assistant reports what is missing before calculating.

For a build failure, attach the source or the compiler's `.log` file. The
Assistant can use the diagnostic when searching public documentation. Your
configured model processes the attachment. A search provider receives the
search terms.

The Assistant receives each worker's written answer in full. For a Python Lab
run it also receives what the run printed, up to the model's input allowance; a
longer output is cut at a line, says how much is shown and names the call that
reads the rest, and the same label appears when that result is read again in a
later turn. A run that stopped (at its time limit, on an error or at the memory
limit) is reported too, with its status and what it printed before it stopped.
A worker that writes nothing after its tool results is asked once
for its conclusion. If it still returns nothing, its card says that it did not
finish, with the reason, and no answer is saved for it. A worker that has used
all its tool rounds is asked for its results; a reply that only announces more
work is marked unfinished and keeps what its runs printed.

Before starting a Proof worker, the Assistant briefly prepares the task, with
either Qwen or DS4. Preparation allows at most two model calls, each capped at
2,048 generated tokens: 4,096 tokens in total. The first call may read relevant
context; the next must hand the task to Proof. Preparation input is limited to
a quarter of the model's context per call and twice that in total (16,384 and
32,768 tokens at least), using the backend's count or its labelled estimate. Larger material goes to Proof without trimming the original
request or hypotheses. These limits apply to preparation, not Proof's context.
The model-written brief gives the precise
objective, definitions, conventions and any unresolved ambiguity. It may add
one short natural direction, clearly labelled as an unproved suggestion; it
must not begin the proof or add a missing hypothesis.

If preparation reaches its limit or fails to produce a usable delegation,
Proof starts from the original request and saved context instead of extending
the preparation. The same happens when the prepared task leaves out what your
request states, for example a statement taken from another conversation of the
project. Unfinished preparation is not adopted as a proof or task
brief. Proof's solve and review allowances are unchanged. For new delegated jobs, both solver and reviewer receive the original user
request, your earlier messages, the Assistant's earlier answers and the same
pinned source text, so "prove the lemma you stated above" reaches both with its
statement. Pinned sources are the files attached to your message, and the
files of the open folder that the Assistant gives the job, such as one you name
in your message (a PDF as extracted text, which can damage formulas), and the passages that a
reference check or a literature review of the same message read; both can
inspect the cited theorem and check its hypotheses. The Assistant can add
another file of the open folder on its own. If such a file cannot be read, for
example a scanned PDF without text, it is left out and a notice in the
conversation names it and gives the reason. A file you attached or named that
cannot be read still stops the proof with that error. The solver can also use
labelled ideas from earlier work, including results obtained earlier in the
same message and earlier proof attempts with their objections. The independent
reviewer receives none of these, nor an answer that reported an earlier proof
or review: it sees the candidate and verifies it against the shared task and
sources. To check a definition, it can open the text files, web pages and
calculations that the Assistant opened earlier in the conversation. A worker's
answer reaches it only if it was shown to you as the reply. A proof whose
sources cannot fit the model's context with its review
is refused before it starts. The Proof page's **Sources** tab shows **Original request**
and, when the delegation differs from it, **Prepared task**.

When Proof supplies the requested answer and its reviewer finds no issue,
the conversation shows the reviewed text itself, even if the Assistant
decided to delegate after starting a direct reply. A sentence above it says that a
second reader, the same model, found no gap in it and that this is not a formal
proof. It applies only to that text. The Assistant
can discuss related results separately.

A request to prove that names no statement ("Prove the lemma.", with nothing in
the message, its files or the conversation to say which) gets a question asking
for the statement instead of a Proof job. A term that the Assistant does not
know is not a reason to ask when web access is allowed: the Proof can search the
literature for it. When you explicitly ask to attempt
a famous open problem despite its status, the Assistant can start Proof
directly. Otherwise it can explain what is known, and **Start the proof**
lets you run it anyway. The offer is a proposed Proof: the button starts it with
your request and its files, in an ordinary turn of the
Assistant. You can also answer the reply in words ("yes, start it"): Proof then
starts on the statement offered, with the same files. The offer lasts until
you use it or start other work; a message you sent while the reply was
being written does not accept it. Selecting **@prove** always starts Proof.

Preparation is charged to the shared Assistant budget and uses the existing
saved delegation mechanism. Its call and token limits persist across pause and
resume; an older turn already over these limits proceeds to Proof instead of
getting a fresh preparation allowance. Resume reuses work already delegated;
it does not rewrite the task of an existing Proof job. When Proof has been selected, the
Assistant must call that worker rather than substitute a direct proof.
Standalone Proof jobs and raw benchmark calls retain their direct path.

### Investigation

In an Assistant conversation, type **@investigate** followed by a question.
The investigation runs in the background like any job: the conversation answers
your other messages meanwhile, and the Plan tab follows it.
For example, ask whether a proposed identity holds for all square matrices and
which hypotheses suffice. The planner can explore counterexamples and check a
restricted case, then give Proof an exact statement. The plan appears in the
conversation and work starts automatically. You can follow the steps in the
notebook or pause while the workers are running. DS4 can also select an investigation
from an ordinary Assistant question that calls for several lines of research.
Before starting one automatically, the Assistant checks that it can tell
what you want investigated. If the subject is unclear, it asks you first.
You can leave the approach and the result open.
A simple question can receive a direct answer. Selecting **@prove** still
starts the usual proof workflow. A planner’s clarification appears as a question in the conversation.

You can also ask DS4 for independent pieces of work in one Assistant message.
For example, ask for a reference on Markov chains and, in the same message,
ask Python Lab to simulate a specified chain. The workers can start together.
When one piece needs the result of another, it starts after it: "find a
reference for this theorem, then write a short LaTeX note that cites it" runs
the reference check first, and the note is then written by Write-Up with that
reference. When one objective needs clarification, the other can still proceed.
A Python result identifies whether the computation actually ran in the enabled
sandbox. Asking for a short recap of project or conversation findings returns
an answer in the chat. For a project recap the Assistant consults that project’s
notebook and findings. You can still ask it to search the workspace.
For a separate document, ask for a summary document or select **@writeup** with nothing after it.

You can include a reading task in the same message. For example, attach your
lecture notes and ask for a PDE reference, a simulation, and a summary of the
notes. The reading worker receives the named file. A document that fits the
model's input is read whole. A longer one is read in part (its opening, main
statements and as much of the rest as fits), and the answer says that the
reading was partial. The reader of a partly read document can make one round of
targeted reads in it before answering. When your whole message is a question
about the attached documents, the reader's answer is the reply itself: the
Assistant does not restate it. In a later message you can
refer to the same PDF without selecting it again. When you ask whether the
Assistant can read it, the Assistant checks the file and can answer from an
actual passage. If several earlier PDFs match, name the one you mean.
When the PDF extraction preserves page breaks, the reader can cite the physical page in the file. The printed page label may differ.
For text search in a PDF without extractable text, supply an OCR copy or the TeX source.
Pages of a scan whose text was recognized (OCR) are marked as such in what the reader reads, because
recognized formulas and symbols are often wrong. With a model that reads images, an Exploration or Document
worker can look at a page as an image when its text cannot be trusted or is missing, a few pages per run.
Exploration lists the pages supplied as images. If a limit stops the reading before a page reaches the model,
the list leaves that page out. A resumed reading needs the original PDF. If you have revised it, start a
new question to read the new version, including in the terminal.
The reader stays with the selected documents unless you ask it to search the folder.
Asking for a LaTeX conversion of a finished investigation uses the research
answer shown in the chat, including when several workers contributed.

In the chat, a file chip marks a file you selected for that message. A file
reused from the conversation appears under **Available for this reply**. You can
also attach one document and name another readable workspace document in your
message. A name alone follows the workspace’s file-type permissions.
Older messages show a neutral source label because they did not record how
the file was selected.

An investigation can combine Exploration, Literature Check, Literature Review, Proof and Proof Check.
If you limit the whole turn, the workers and
the writer share that allowance. Follow-up tasks use what remains. A limit
on Proof alone applies to each Proof task. The plan can contain multiple Proof tasks, and
independent tasks can run together when the model server supports it.
Proof waits for the preceding steps listed in its plan. If the model had to
formulate the question, it can use those findings to correct its proposal before
starting Proof. An exact statement you specify can go straight to Proof once
the preceding steps finish. A correction is recorded separately, so a verdict
applies only to the statement Proof examined. If the model cannot make this
decision, Proof examines the statement in the plan and its step says why. When the plan calls for a special
case, the model selects a precise statement from the evidence or uses the case
proposed in the plan. These decisions use full findings when they fit. The report flags
decisions made with only part of the evidence. A change in hypotheses gets
its own statement and hash. Numerical
experiments are available through Exploration when the numerical sandbox is enabled.
An investigation that explicitly asks for prior literature includes a
reference check or literature review in its plan.

To stop just one worker, ask the Assistant to stop that step. Independent
steps can finish and the investigation writes its report automatically.
The **Stop** button ends all work in the conversation. The investigation
reports what it found using the evidence saved so far.

**Pause** saves the investigation. If Exploration has already run a numerical check,
its result remains available on Resume, including checks without figures. **Resume** continues the saved plan. **Stop and
report** finishes a paused run using its existing evidence, even when the model
is offline. If the model does not answer while the plan is being prepared, the
investigation pauses and shows the cause: **Resume** continues it once the
model is reachable. The report identifies the statements examined, the worker
records, and work that failed or remains open. When your request leaves the
choice of question to the model, the report shows the **selected question** it
recorded. Compare it with the **statement proposed by the model** and any
related statements. When the model corrected its proposal before Proof, the
report opens with the **corrected statement** and its review, and keeps the
first proposal below it. You can
expand **Original request** to reread your own words when they differ from
the proposal. If a review finishes after the last draft, the report shows its
outcome beside the proposal even when the answer is still partial.
An exploration or a numerical observation can suggest a
direction for later work. As findings arrive, the investigation drafts an answer
in the conversation and revises it using the newer evidence. A draft that is
finished when another step completes is shown at once and revised next. A
report requested while a revision was pending says which finished steps its
answer was written without. You can read each finding as soon as it is ready.
Scroll within an exploration or literature review to read the whole result.
If the original is unavailable, the panel identifies any partial excerpt
kept in an older report. The right-hand notebook also lets you read the
result alongside the answer. Proof reviews appear beside the statements
examined, separately from the research answer. If the writing allowance runs
out, the completed findings and the latest saved answer remain available.
Select **@writeup** with nothing after it for a separate LaTeX summary.

When a Proof solver or verifier asks for literature, it can use papers already
read in the same investigation. It checks the relevant passages against the new
question, including the hypotheses and quantifiers, and returns line citations
when they answer it. For instance, a small-gap result for irrational rectangles
can answer a question about those rectangles. Extending it to all planar domains
requires other evidence. When the available passages leave a gap, the Proof
keeps the relevant passages and requests a High literature review within its
remaining allowance. Independent model calls in that review use the available
review concurrency, including when a Proof job resumes. A verifier can ask its own question of the same paper.
The investigation writer also receives the cited lines when composing the final answer.
When all previously reported findings are available in full, the final writer
works directly from the finished findings. It keeps a reviewed formula with
its definitions and normalization and labels the proposition a refutation rejected.

In the terminal, use `/investigate <question>`, `/investigations`,
`/investigate-resume <id>`, and `/investigate-report <id>`. Terminal investigations
use the same dependency scheduler as the web app. On a batching backend,
`--assistant-concurrency` controls how many independent workers may run together.
Ctrl+C during work requests a pause. When a run pauses
because the model or a worker failed, the terminal prints the cause above the
resume command. A terminal investigation uses the
workspace writer lock shared with the web interface.

### Proof

The page of a finished proof or review offers its text as Markdown, as LaTeX
(**.tex**) and, where LaTeX is installed, as a **PDF**. The words are those of the
page, with your macros defined at the top. The export reads definitions from
the copies of the TeX files saved with the job, even if you have since changed
or removed those files. It can also use earlier messages and your current
notation settings. No model is called. For an article made from it, ask for
a Write-Up. If LaTeX cannot build the PDF, the page says at which line of the
`.tex`.

Use it for a statement you want proved, with all its hypotheses. Pin the files
it depends on. These pins identify the workspace files the proof may use.

For a delegated proof, the solver and verifier receive the same pinned source
passages, including pages read during that turn. Earlier attempts and numerical
leads supplied through the research index go only to the solver. For a new
source-based or delegated proof, the app checks that the model has room for
a candidate and its review before starting the solver.

How it works: **solve → verify → repair**.

1. The solver may give a proof, construct a rigorous counterexample or identify
   the precise step it could not justify. It chooses how to investigate the
   statement. Either role can read cached papers, search scholarly sources online,
   and run an isolated Python experiment when the
   automatic numerical sandbox is available. Proof shares its job allowance across
   computations. Setting a number for `sanity.max_runs` in the sandbox configuration adds an
   explicit run count across both roles, including after resume. A straightforward proof can finish
   in one solve and one review without using any of these tools.
2. A fresh verifier, which has not seen the solver's reasoning, reads the whole
   written proof. It
   avoids unnecessary repeated derivation of routine steps and
   concentrates effort on delicate implications, theorem hypotheses, quantifiers,
   domains, constant dependence and limits. It records the essential
   dependencies, distinguishing supplied facts, checked deductions, standard
   results and unresolved claims. A theorem name alone does not establish an
   essential input. The verifier chooses how to check the dependencies that
   determine validity. It can inspect a cited passage itself or reproduce a
   calculation.
   For a counterexample it first checks admissibility under all supplied
   relations, endpoints and constant quantifiers; an ambiguous hypothesis is
   flagged rather than silently reinterpreted. Acceptance requires checking the
   whole logical chain and
   completing the original task, either by a proof or by a counterexample
   satisfying all the hypotheses.
3. If it finds no essential issue, that proof is returned unchanged. Routine
   omitted computations, harmless local typos and removable unused remarks can
   receive nonblocking notes without triggering a new attempt. A false claim
   needed by the argument still blocks acceptance. Essential objections go
   back to the solver, which repairs the proof or argues the objection is
   mistaken. The solver receives the latest full written candidate and review.
   Later repairs can also receive earlier located objections when they fit;
   these remain fallible and are marked not reassessed, rather than assumed
   resolved because a later review omits them. The solver gives a short
   mathematical reason for repairing, rebutting or retaining an objection. The new
   version is reviewed afresh without this record or the earlier reviews.
4. An uncertain review stops the job. If the earlier answer had a concrete
   objection, the uncertain repaired answer becomes the export; the original
   and both reviews remain available.

Either role can request help with a specific reference or a broader literature
question. Proof saves the request and continues the same attempt when the
evidence returns. A missing reference can still leave the proof unresolved.
The time and output spent on this work count toward the job allowance. After
a role uses tools, Proof reserves output for writing and reviewing the answer.
An inconclusive reference check can return to the same role with the evidence
it obtained.

Both roles can search scholarly databases directly, open a paper and inspect the
relevant passage. A request to use only the attached manuscript also applies
to evidence gathered during that proof.

Every version is kept, and the first answer is never lost. If no attempt passes
its review, the Assistant receives all of them: the exact task, each attempt with
its own objections, the evidence used and any text left unfinished when the
proof stopped. It can read them again later, also after a restart, and so can a
new proof or a worker that explores the same question. An independent reviewer
is not given it. An objection is a reviewer's reading, not a
refutation, and an unfinished text is an idea to check. If a file changed since
the proof read it, the record says so. A proof can look up papers. It does not put eight
consecutive words of its sources or of the conversation in a public search. A
paper whose long title it knows only from there is looked up by its identifier or
with other words. The default is five solver attempts. You can change the
attempt and time limits. “Response reviewed” means the verifier found
no blocking mathematical issue in the selected response; any nonblocking notes
remain visible in its review and report. The response can prove the statement or
refute it with a counterexample; this status does not assert the statement is
true and is never a formal certificate. Read the response and its attributed
review. Conflicting JSON verdicts or retractions are not accepted as a pass.
New reviews return one task assessment; the controller derives the operational
verdict after checking its consistency with essential issues and dependencies.
This avoids asking the model for two overlapping status labels. An inconsistent
assessment remains unavailable rather than being promoted to acceptance.

The repair record is built from saved reviews, with no extra model call or new
solver output format. It does not retain unwritten failed approaches or replay
the solver's reasoning. The record is bounded and can be omitted to preserve
space for the original inputs, current candidate, latest review and solver
output. An unfinished generation follows a separate continuation path, which
does reuse saved reasoning notes, or a labelled ending excerpt when necessary.

Square Harness checks a passing review in code before calling the response a
model-reviewed proof or refutation. The verifier assesses the statement of this Proof. When Square Harness
splits a large request, that statement can be one lemma or one half of your theorem: its verdict then covers that part
only. A part that quietly weakens your claim is rejected.
Mentioning an open question about a different case does not override that assessment.
A claim that relies on executing code must be backed by the recorded experiment.
The verifier still has to check what the calculation establishes. Sampling a
range of values alone cannot prove a universal bound. A proof request with no statement at all (only
"@prove", with no earlier message or file) is refused before any solve. When the
Assistant prepares the task, the deliverable stays a proof or refutation of your
statement. If an explicit or routed Proof stops without a reviewed answer, the
Assistant reports why and what was saved, instead of writing its own proof.

If every solve stops at its output allowance before writing any text, the job
stops with an output-limit message rather than "attempts used up": start a new
proof with a larger solve allowance.

**Resume with more budget.** A proof that stopped on its allowance (tokens, time
or attempts) can continue with an explicit extra allowance: more output tokens,
seconds or attempts (`POST /api/proofs/<id>/resume` with `add_tokens`,
`add_seconds` or `add_rounds`; in the terminal, `--resume-add-tokens`,
`--resume-add-seconds` and `--resume-add-rounds` with `/resume`). Literature and
review jobs also accept `add_input_tokens` (in the terminal,
`--resume-add-input-tokens` with `/research-resume`). Input counts the
material sent on every call, including repeated text. Open the stopped job
and select **Resume** to add input or, when permitted, choose **Resume without
input limit**. This changes only the saved job. The account allowance and
model context still apply. The job keeps saved passages and completed stages.
An unfinished reading pass may need to read sources again. The report records
each change. Resuming a proof
that finished with a result is refused, as is resuming a proof that a running
conversation is using: pause the conversation first.

**Deleting a proof** (`DELETE /api/proofs/<id>`) moves its folder to
`.mathagent/trash/proofs/` in the workspace, named by its id and the deletion
time; to restore it, move it back into `.mathagent/proofs/` under its id alone. A running or queued proof cannot be deleted.

Paused jobs using recognized Proof policies 7 through 14 are upgraded to policy 15
on resume. The report records the old and new policy hashes; completed calls,
candidate versions and saved allowances are retained. Completed old jobs remain
readable without an upgrade.

### Exploration

When you select Exploration for one answer, it can research the supporting
questions itself. If you also request an independent check, the two
tasks can start together.

When you ask for an explanation and reading suggestions, Exploration can deliver
both together. It can check the identity and relevance of a recommended work,
or look for a primary passage when a claim depends on its wording or hypotheses.
You can also ask the Assistant for a separate survey or comparison of sources.

Exploration distinguishes the source needed to support an answer from an optional
attribution. For example, it can explain a theorem from a modern primary paper
while checking an older reference in the background. If the historical check
is still unfinished at delivery, Exploration can omit or qualify that attribution.
If the original paper is inaccessible, the checker can also return the evidence
it found and leave the optional attribution unresolved.
If you ask where the original proves the result, the passage check is part of
the requested answer. The checker can follow citations when it cannot find
the passage directly. Exploration waits for the result and reports the level
of evidence it obtained.

When hosted DeepSeek uses a tool, Exploration returns the reasoning that led to
that call alongside the tool result on its next tool-enabled request in the
same task. A later user request starts from the saved conversation. Its model
input omits the previous task’s reasoning.

When the hosted service detects sustained repetition, a worker with an
existing recovery attempt repeats the affected step with its saved evidence.
This includes long runs of a single symbol or a short repeating sequence in
the answer or reasoning. A deliberately repetitive answer can trigger the
same safeguard. The check leaves tool arguments alone so tools can receive
repetitive data.

On OpenRouter, recovery from repetition or an interrupted private generation
prefers a different eligible provider if the service identified the original
one. The original provider remains available as a fallback. A single-provider
configuration continues to use its selected provider.

With `@explore`, attached text, BibTeX and extracted PDF text stay with that worker.
When the complete set fits the model request and the remaining job allowance, Exploration
receives every file together. Larger sets are read in successive portions. The run
saves the next source position and its findings. On resuming, it checks that the
source still matches. The source record says which lines reached the model and gives
the next unread line and column if it stopped. A request to locate or state one
numbered result can finish as soon as Exploration finds an exact supporting quotation
in the source. The answer includes the quotation, its locator and reading coverage.
Whole-document requests continue through the selected sources. The mathematical answer states which
proofs or claims the worker actually checked.

An Exploration conversation can read attached documents several times independently and combine the
readings. Start the interface with `--explore-samples N` (1–5, default 1), or set `samples` for one
conversation through `POST /api/chats/<id>/settings`. Each reading receives the whole document and your
request, and they run at the same time. The first complete reading appears at once as a preliminary
answer, with a notice that the other readings are still working. One more reading then receives the
document, your request, every finished reading and the reference checks those readings ran. It checks
each point against the source and writes the single answer that replaces the preliminary one.
If you pause after the preliminary answer appears, it is kept as the answer. Only the final reading can
propose file changes; the independent readings decline them. A failed reading
leaves the others. If the combined reading fails or stops early, the answer is one complete reading, and a
notice says so. The saved turn keeps each reading. A combined turn starts
again from the beginning after an interruption. It costs about N + 1 readings.

Ordinary mathematical chat with read access to your folder (`.tex`, `.bib`, PDF
text, …). **Exploration** gives promising approaches early, with the first useful
step and the main obstacle for each. It labels heuristic steps and may run a
quick [Numerical Check](#python-lab-and-the-numerical-check). Use **Proof Check** to check a proof or **Fresh
review** to audit a previous answer. Saved Critique conversations can still be
read and continued as ordinary mathematical chats.

### Literature Check

Use it for "a reference for the tubular neighbourhood theorem", or "is Theorem
9.26 of Brezis about this?".

Your own message decides what kind of check runs: a suitable reference, the
evidence or exact place of a result, its exact statement and hypotheses, or a
verdict on each entry of a list you give. The check reads your message for
this, even when the request passed to it asks for more.

One reader follows your question, searches bibliographic indexes and can
open public papers or read the files you select. It chooses the searches and
writes the answer. If you have a particular edition, theorem number or page
in mind, include it in the question. An explicit arXiv PDF link requests
that PDF. If an arXiv HTML page has no usable article text, the reader can
try the corresponding PDF.

The reader can check several independent indexes at once. A failed
lookup leaves the question open. A record can confirm a title or a DOI
without establishing what a theorem covers. For an exact statement, it
helps to include a copy of the original paper.

A citation search can read papers linked to the work. A topic search
returns a list for the reader to choose from. The reader can search a
particular attachment and follow another lead if a link fails. When a
search yields no new records, the reader can give a qualified answer and
identify any unresolved claims.

When the reader marks a direct quotation, the job compares the words with
the lines it read in that copy, ignoring differences in whitespace. A matching
excerpt shows its file or document handle and line range. If a quotation fails
this check, the reader can correct it, consult another source or qualify the
answer. Unresolved extracts are omitted with a warning. A match establishes
the wording in that copy only. Check the interpretation, surrounding prose
and any claim about another edition separately.

Open the saved Literature Check to see the answer and its search and reading
log. Findings distinguishes a bibliographic record from an excerpt in a
paper or an attachment. A web excerpt can be saved separately when the
reader could not verify the page as a paper. A record can establish the
publication details.
For a mathematical claim, compare the cited passage and hypotheses yourself.
The log records what the reader consulted. It cannot certify the reader's
interpretation. A result with no confirmed passage or bibliographic record
carries an evidence warning.

When a reading task needs more room for its answer, the reader can replace
earlier readings with references to cached copies and reopen the text.
On **Resume**, a focused Literature Check can look up individual saved results
if including them all would leave too little room to answer. The index belongs
to that check. If even the lookup tool cannot fit, a notice explains that the
reader will need to reopen sources. A provider rejection of an invalid request
is reported separately from an outage. The saved evidence remains available.

To audit a bibliography, ask for a check of each entry. Paste the list in
the current message, attach files, or do both. You can mix BibTeX with
numbered or wrapped references. For a long list, attach a file so the
reader can work through it in parts. For a question about one result,
specify the claim or location to check.

The audit shows the supplied entry, the reader's finding and the registry
records it used. It distinguishes a conflicting identifier from a difference
in publication details. Unresolved entries or missing decisions leave the
audit partial. The report identifies unchecked locations and lists material
the reader classified as outside the bibliography. Check those choices when the formatting is
ambiguous. A matching identifier alone cannot confirm authorship or the
content of a theorem.

An online publication date can differ from the journal volume year. The
reader can check another record for the same DOI. When a registry lists
several spellings of a name, the reader can identify which belong to one
author. The saved audit keeps the supplied spellings and the decision.

An individual arXiv lookup can check the download panel for the revision
described by the registry. List audits use the available notices in the
registry records and any previously checked status. A clean list audit
does not guarantee that every preprint is still available. Known withdrawals
and unresolved bylines are left out of the automatic Write-Up catalog.
BibTeX preserves the original script. A PDF may show a question mark if
the document's fonts cannot print a character.

Resuming a paused check keeps its source snapshots and saved observations.
Checks started under the earlier workflow retain their original verification
steps and evidence levels.

### Literature Review

Use `@literature`, New literature review or `/literature` and ask the
question you want to investigate. You can specify the setting, the audience
and papers or claims to check.

For a new review with unrestricted online access, an author and an
independent researcher start together on the selected model. The author
searches, reads and writes a draft. The researcher looks for missing work
and checks the draft against the sources. The author can inspect the
passages behind each suggested change and accept, revise or decline it.
Both readers share the job's allowances. You see one **Literature Review**
in the conversation. Its page's **Details** list the two readers' calls.
During verification the readers can reopen indexed passages from their
earlier searches. The saved readings remain available in **Sources**.

The chat displays the saved review. **Matched sources** lists the records
that could be linked to the answer. The numbers in this list are separate
from any numbering the author used. Open **Sources** to inspect saved
passages. A dagger marks a record without a saved passage from the paper.
A passage shows what a reader consulted. It cannot certify every claim
about a paper. An abbreviated citation may have no match.

Download the review as Markdown, LaTeX or PDF, or the matched references as BibTeX.
Where a source supplied a title and an identifier or link but no byline,
check the missing author information before using the entry.
When a check is interrupted, the saved draft can appear as a partial
review. Check the warning and job report. Even a completed survey can
miss a reference or misinterpret a theorem. A failed search cannot show
that a question is open.

Offline reviews and those restricted to specified sources use a single
author. A companion survey beside a Referee report receives the public
question without the manuscript attachments. A separate reader checks it
before it can inform the report. Unresolved checks keep the survey on its
own card. Older paused reviews resume their original workflow with their
saved allowances. New reviews use High workflow effort.

Other active reviews can affect how long a paper takes to arrive. arXiv
transfers run one at a time. A metadata query can proceed while the
website waits between page visits. On a shared server an administrator
can set [a common queue](llm-development.md#shared-arxiv-access) for
all account backends. Each account keeps its own searches and papers.
The workspace can reuse a cached paper. A request for a specific arXiv
revision must match that version.

An operator can set a source-request or evidence allowance. With the defaults,
source access continues until the review finishes, you cancel it or a
configured limit stops it. Saved reviews keep their
original search breadth and budget.
The job report shows the time spent at each step, including waits between
requests to arXiv.

### When the model provider is busy

A hosted response can repeat a passage while the connection stays active.
Square Harness stops sustained repetition in the answer or reasoning,
including repeated labels, symbols and uninterrupted whitespace. The plan of
a request is made once more. Proof
retains the candidate and completed checks and retries the affected step.
A second repetition leaves the job available to resume.

A repeated sequence can span several pages. Square Harness compares the actual intervening passages, including their mathematical values. This lets a verifier continue working through different cases that use the same wording. A model that paraphrases an earlier argument can still escape detection.

With the hosted model (DS4 on DeepInfra), every mode and every key handles provider
failures the same way. DeepInfra sometimes refuses calls for minutes at a time because
the model is busy for all its customers ("Model busy, retry later"; on 26 November 2026
about a third of all calls, whatever the request). Such a refusal (HTTP 429 when the
model is busy or the provider limits requests for a moment, or HTTP 500, 502, 503 or 504
before answering) costs nothing, so the call keeps trying for up to five minutes from its
start, after pauses of about 2, 5, 15, then 30 seconds (or the longer wait the provider asks
for, up to two minutes), and says so in the conversation (the Assistant's answer) or on the
card of a worker or a literature review: "DeepInfra is busy (…); trying again in 15 s", at the
first refusal and then at most every 45 seconds. A few short side calls (a conversation title,
the position of a result in the literature) wait the same way without a notice.
The other calls of the server wait out that pause too, and that wait counts in the five
minutes. Only if the model is still busy after five minutes does the turn or job pause;
**Resume** (beside the conversation's message box, or on the page of a job started on its own) then goes on with the
saved work and the remaining budget. An HTTP 500 may come
from the request itself, so it is retried only four times, as before. Choosing a workflow
for a message waits at most about 20 seconds: if DeepInfra is still busy, the message is
answered directly (the Assistant can still start a workflow itself) and a notice says so. A request the provider
accepts but does not start to answer within about 30 seconds (longer for a long prompt) is
closed and sent again at once; the same "busy" error arriving at the start of an accepted
stream is sent again too. A stream that stalls or breaks in the middle of its answer is
sent again by a background job (Proof, the reviews, write-ups, literature checks), at
most twice; in a conversation, where the answer was already shown, it is not. These
replacements are at most four per logical call within its time allowance; refusals do not
count against them.

The start and inactivity limits apply even when the server sends only part
of a line. Keep-alives and empty tool fragments do not extend those limits.

### Proof Check, Review, Typo Check, Explanation

The review kinds work on a proof you paste, or on a manuscript you attach
(TeX gives the best results: formulas extracted from a PDF can be garbled).

You can also ask that somebody else check an argument of the conversation, in
any subject: "have my reasoning about the heating costs challenged". A Quick
review then reads your exact words, not the Assistant's replies, so it does not
know what the Assistant thinks of the argument. If something it needs is
missing, the report says so. Name the message if the conversation holds several
arguments.

The reviewer of a file is independent in the same way. It gets the file, your
messages, and the sources and computations of the conversation. It does not get
the Assistant's replies, an earlier verdict or what the writer said of its own
changes. If it must know a convention that only the Assistant wrote, ask for that
in your request.

If a TeX archive contains several papers, name the document to read, for
example `supplement.tex`. The reader follows its inputs within the archive.
The report gives the original filenames and line numbers and a map for
references to the assembled text.

- **Proof Check** (`@proof_check`): is this proof correct? It checks one result. Asked about a
  whole document with several proofs ("is this note correct?"), it checks nothing,
  lists the proofs and asks which one, or suggests a whole-paper Review; when it checks
  one result of a longer document, the report says which proofs were not checked.
  It needs a proof: statements or formulas without one are not judged (ask
  Exploration to test a formula numerically). Independent verifier passes read it
  through different lenses: line by line, adversarially, the results it uses.
  When an attached proof is written in prose, the checker can locate its
  statement and argument by line before running the same verification passes.
  If a number occurs in several sections, include the section or quote the
  statement. For TeX, a label is especially useful. The number estimated
  from the source can differ from the printed number. To supply the numbers
  for labelled statements, attach the current auxiliary file alongside the
  TeX file, for example `paper.aux` with `paper.tex`. The auxiliary file
  supplies numbering only. If the checker cannot identify the proof or
  tell where a nested argument ends, it asks you to quote the statement
  and proof together. If a statement has several proofs, specify which
  one to check.
  A new Proof Check uses the High profile. Its verifier passes examine distinct
  aspects of the proof, and a fresh call rechecks each alleged error. Two
  different objections on the same line are checked separately. Quotations
  preserve signs and distinguish upper and lower case.
  The verdict is *no issue found*, *issues found* or
  *uncertain*. A pass can remain uncertain even if it cannot isolate a single
  faulty line. Its explanation appears in the report. Each issue
  quotes the exact proof lines and comes with a suggested repair. The proof itself
  is never rewritten. When the proof is in an attached file and the model has a
  large context (DS4), every pass also sees the whole file, so definitions and
  standing assumptions made elsewhere are in force.
- **Review** (`@review` or `@referee`) reads a whole manuscript. In chat or the
  Review form, attach the paper or paste its arXiv or public full-text link.
  For example, write “Review this paper” followed by its URL. Review opens the
  article and saves the text it reads. For an arXiv link, Review reuses a
  readable TeX source for that edition if it is cached. Otherwise it opens
  the HTML article body and falls back to the PDF. A versioned link keeps the
  requested revision. If no readable copy is available, Review explains the
  problem. Offline, the paper must already be cached or attached.
  You can specify a focus such as “check the proof of Theorem 1.4”.
  Two readers independently read the same manuscript with your question in view.
  When Review starts from a conversation, readers see your earlier instructions
  and can look up earlier replies and tool results in the copy saved for this
  review. Later messages do not change that copy. If the reader has to
  finish without tools, it receives the full conversation when it fits.
  Otherwise it can use the excerpts it retrieved. If those are missing or
  exceed the remaining allowance, the reading is marked partial.
  A notice immediately above the first finished reading identifies it as
  preliminary. When both readings are ready, a final reader checks their
  findings against the manuscript, including
  points that only one reader raised. It also receives the citation checks they
  completed. The final report replaces the preliminary answer. You can reopen
  it in the Notebook, download it, or ask about a particular finding. If the
  job pauses, the completed reading stays available and Resume continues from
  its saved progress.
  Earlier saved reviews resume with the workflow that created them.

  To ask for a separate survey, say “review that paper and compare its results
  with the literature” in the conversation. With online search enabled, the
  Assistant then adds a comparison based on the literature review's sources.
  For an ordinary review, the agent can look up individual citations as needed.

- **Typo Check** (`@typo`): the typos and presentation problems of a
  manuscript, and nothing else, in the language it is written in. No proof is
  checked and there is no recommendation. The reading skips bibliography
  entries and resumes for later sections, including appendices.
  - The language of each part comes from the source (babel, polyglossia,
    `\selectlanguage`, Markdown front matter), else from its words; an abstract
    in English in a French paper is read as English.
  - On a TeX or Markdown source that fits in one call, three readings run:
    rules without a model (an undefined or duplicate label, a display that
    ends without its period, a space before a comma, two spellings of one term
    and, on English text only, a compound adjective without its hyphen), the
    language read twice in small units, paragraph by
    paragraph, with each correction given a second look by a model in its
    paragraph, and the formulas read part by part with the paper's notation in
    view (the notation itself is compared across the whole paper), shown as
    places to check, never "corrected". None of this verifies a correction. A PDF, or
    a paper too long for one call, is proofread part by part, and every remark
    is checked against the paper.
  - Spelling dictionaries installed on the server (`hunspell`, `aspell`) also
    list the words they do not know, for the word check.
  - When the model and its output allowance support reasoning, the first
    language reading, the second look and the word check use light reasoning
    if available. On a test manuscript this helped with an
    agreement that a formula separates from its noun. A 3,000-line paper took
    about four and a half minutes. With the reasoning level of the message set
    to "none" the check takes about two minutes and misses more of those.
  - One place gets one row: when two corrections touch the same words, the
    report keeps one.
  - A word no dictionary knows goes to the **word check**: a model sees the
    places the word is used (the words around up to 30 of them, and the line of
    each) and decides whether it is misspelled (corrected, even
    when the authors repeat it), right as written (a name, a term of the field,
    a word of another language), or possibly written that way on purpose. The
    last ones are listed under **Spellings to confirm**: questions for the
    authors. They have no tickboxes. You can ask separately for a change.
  - Words you want accepted as written go on the **Memory** page, under
    **Typo Check: words to keep**. This protects a term even when an edit
    changes just its hyphen. The model is asked to preserve names. The
    spelling check stops before a recognized bibliography.
  - The report gives one table per kind of remark (place, text, suggested
    correction, why): formulas to check, typos and language, spellings to
    confirm, references and labels, and **Repeated slips**, where the same
    correction made at several places (a word misspelled throughout, "allows
    to" eight times) is one row listing every place. **What was checked** is
    one paragraph: the proofs were not checked, and the programs that checked
    the text besides the model (spelling dictionaries) are named. A program
    that was not used is not mentioned.
  - Tick a proposed correction to select it, in the reply or on the check's own
    page: both show the same ticks. The box in a table header selects every
    correction of the table not sent yet, or reverted since. A line and column distinguish repeated passages on the same line.
    In **Text** and **Suggested** the words that differ are marked; only the
    display changes, what is sent is the correction as written.
    **Apply … to …** (it counts the corrections and names the file) stays in sight while something is ticked: it
    sends a message that asks Revision to apply just those selections, grouped
    by manuscript. A formula is sent with the instruction to correct it only if
    it is wrong. A correction already asked for is marked **sent**, or **reverted**
    once it was put back, alone or with the whole revision: it can then be sent again. You can
    review the revision, and revert it until your next message. If sending fails, your selection stays in
    place. Reports on PDFs and source archives are read-only.
    For tickboxes, check an editable text file in chat. A check's page opened
    outside its conversation, and older reports without saved correction
    details, are read-only.

- **Explanation** (`@explain`): an explanation of a text at the level your request or the
  Assistant's notes describe, otherwise for a mathematician from another field:
  a result and its proof, a page, a section, a whole paper, a screenshot, or a
  question about one of them ("why is this space well defined?"). It opens with
  the context (what the source is, where the part sits in it, what it claims),
  gives the main ideas, then goes through the text step by step, with
  the level of detail set by your request and by the length of the text: a short
  proof is followed closely, a paper is taken section by section with more time
  on its main result. Explanation is an Exploration with its own instructions. It
  reads the attached files itself, can use the same tools, and answers in the
  conversation; there is no saved report, no effort to choose and no second pass
  that checks the explanation. Explanations saved by the earlier Explain remain
  readable on the Review page; they cannot be resumed.

You can read earlier reports and resume unfinished reviews with their saved
pipeline and allowance. The earlier Detailed Review name still opens Review.

To discuss a completed report, select `@review` again and explain which comments
you dispute. When the target is unambiguous, the follow-up reuses the reviewed
manuscript and keeps the original report. It addresses the contested comments
and refers back to the original report. Ask explicitly for a full new
review to reread the whole paper. New attachments take precedence; when the target
is ambiguous, the interface asks which manuscript to use. Review also asks when several manuscripts are attached and your message names
none of them.

### Write-Up

In the web app, use `/convert-markdown` with a selected Markdown file,
`/convert-previous` for the preceding answer, or `/compile` for the saved
write-up. These local operations can run without a model call. The terminal
also accepts `/convert-markdown` and `/compile` with a job ID.
In the job list, a Markdown conversion appears under its title or source filename.

Turns rough notes, a draft, a PDF or the results of a conversation into a LaTeX
document in your own style: an article, cleaned-up notes, lecture notes, an
exercise sheet, an exam, one part of a paper (an introduction, a section), or the
slides of a talk (a Beamer presentation: attach the paper as a PDF or a `.tex`
file and its figures as images; in the web app the Assistant first takes the
occasion, the audience and the length of the talk from your request, the
conversation and its notes about you, and asks on a card for what they leave
open; it has the paper read next, shows
you the plan of the talk, and writes the slides once you agree: press **Yes,
write the slides** under its reply, or answer in your own words, with the
changes you want or to ask for another plan; when your request already lists the
frames and what each one shows, the slides are written at once from your plan;
when you ask for other work in the same message, such as a proof or a picture the
talk uses, that work is done first and the talk is planned after it; work you
ask for on the finished slides, such as a typo check, starts by itself once
they are written), or a research poster for a
poster session (one large page, A0 portrait unless you ask for another size:
it keeps the title of the paper, one main block states the main result and
five to eight blocks give the problem, the setting, the other results, the
method and what follows). For a paper you attach or name, the Assistant
reads it and shows you a plan. Press **Yes, write the poster** or answer in
your own words. You can also ask to change the plan or start a different
presentation. If you give the full block-by-block design, writing can start
directly. A proof you require must succeed before the presentation can proceed.

Each new drawing in an approved plan gets its own TikZ Figure worker, card and
file. An existing drawing made for that plan can be reused. A missing
drawing keeps the presentation in draft, even if its placeholder disappears.
When several presentations need planning, the Assistant asks which to plan first.

Write-Up preserves the statements, hypotheses and constants in your
material. It does not review the mathematics, so write up results you
have checked. What the request asks for beyond the material (an
introduction, exercises, solutions, exam questions) is written in sections of
its own, and any new mathematics in them is marked as generated: a document
that contains some is a draft until it has been checked.

When you ask for a typo check or a review of the document being written,
the checker reads a copy of the LaTeX source delivered by Write-Up. You can
also ask it to check the original paper instead. A report on a download
has no boxes to tick for edits, since the download has no file in your
folder to change. If the document fails to compile, or a draft is waiting
for your decision about a mathematical review, a check planned after it does
not start by itself. The Assistant can still read the draft, correct it, finish
it and have it checked, or tell you what is missing.

Write-Up and its summary form can justify a requested specialization from the supplied
hypotheses. Their mathematical fidelity check examines the derivation and
keeps a draft warning when a step needs another hypothesis or remains unproved.

To convert a finished review, ask “Write it in a LaTeX document please” directly
after the review in the same conversation. You can also ask this after a written
Markdown answer, or attach a Markdown file and ask to convert it. Write-Up uses
the saved text directly, including any coverage warnings in a partial review,
and keeps its equations, headings and references in source order. Deep lists
and quotations continue with indentation when LaTeX reaches its nesting limit.
The source keeps Unicode or uses an equivalent LaTeX command for symbols such
as ≤ and α. If pdfLaTeX has no mapping for a character, the PDF shows `?`
and the checks give its Unicode number. The card
provides the LaTeX source and a PDF when compilation succeeds. When the review
has a matching saved BibTeX file, the source ZIP includes it.
The PDF preview recognizes standard LaTeX and AMS mathematical notation,
including probability operators, conditional bars and relation symbols.
After a Write-Up has returned its sources, ask “compile it” to build the saved
document and its figures again. The reply reports the compiler result. The
source ZIP includes the original UTF-8 code used in an illustrated write-up.
If the compiler identifies a missing package imported by the document, you can
ask to remove that package and compile again. Write-Up edits the generated
preamble and rebuilds the same document. The uploaded template stays intact.
When the preceding answer includes a simulation plot, Write-Up takes the
experiment files with it so the figure can appear in the document.
A formula that needs a user-defined command stays in the source for compilation with your
own preamble. Requests for editing or a selected template use the writing workflow.

Use it for:

- a clean note from your notes or from a proof the Assistant found:
  `@writeup a short note with Lemma 2 and the reviewed proof, for my students`;
- a summary of a conversation: `@writeup` with nothing after it and no
  attachment gives each
  result's statement, recorded status, proof idea and open questions, with each
  source's role and recorded verification status. This is the **Summary**
  skill (`mathagent/skills/summarize/SKILL.md`): the summary form of the
  Write-Up, with its own rules on what to keep and what to leave out. You do
  not call it by name. Besides the bare `@writeup`, the Assistant starts it
  when you ask in words for a summary document, and its card is labelled
  *Summary*. The former `@summarize` command has been removed;
- a missing part of a paper: attach its sections (without `\begin{document}`),
  your `.sty` and your `.bib`, and say what to write.

What it uses:

- **Material**: the conversation so far (messages, answers and the full results
  of finished jobs, including those of the current turn) and the files you
  attach. With nothing else to work from, the message itself is the material:
  notes pasted under the request (`@writeup a short note from these notes:`,
  then the notes), or simply the subject and the content you ask for ("lecture
  notes on Fourier series"). The write-up then lists what such a document needs
  and your message does not give (a proof, a reference) and asks for it instead
  of making it up. A file you attach or name is material whatever its type, a
  complete `.tex` document included: the write-up takes its statements, proofs
  and notation from it, and only what your request asks for. It does not take
  its form: the new document is planned and written by the write-up's own rules,
  however the file is organised or written.
- **Templates**: to give the new document the preamble of a file (its class or
  theme, packages and macros), say so in the request ("with the preamble of
  draft.tex", "with the same look as my last talk"). That file is then used as
  a template, not for its text, and the reply says so. `.sty`, `.cls` and `.bib`
  files are always templates. In the write-up form, the two lists of files say
  the same thing.
- **Notation**: `\newcommand` definitions you type in the request win; then your
  template's macros and theorem environments; then your own macros (under **Memory**);
  then those of your saved style. Your standing instructions
  reach the planner, the writer and the reviewers too, after the request.
- **References**: with a `.bib` attached, only its keys are cited, and any other
  work becomes a `% TODO: reference` comment. Without one, the document cites only
  works the material gives with a DOI, arXiv or zbMATH identifier, and their
  bibliography is made inside the `.tex`. References already retrieved in the
  conversation are passed as a pinned bibliography with fixed keys; the writer
  does not need to recreate their metadata. Your own `.bib` takes precedence.
  A work the literature search could not confirm is never cited.
- **Figures** come from your attachments, the conversation's experiments
  or your folder, subject to your file selection. If you limit folder access,
  attach any PNG or JPEG files you want to use. The source ZIP includes
  only figures the compiler opened. A commented line, an unused macro or a
  skipped branch does not add a figure. When you use a PDF as a figure,
  the ZIP can include the entire file even if the document shows only
  one page. Check the sources before sharing. A figure can take up to
  20 MB, and all figures together up to 60 MB. Repeated uses count once.
  A missing figure or one that exceeds the allowance gets a placeholder in
  a generated document. The PDF itself must be smaller than 20 MB to download.
  If it is larger, you can still download the sources and compile them locally.
  If compilation fails or an older job lacks a record of the figures used,
  the ZIP omits unverified figures. New shares also omit any PDF that could
  contain them. You can still download your saved PDF separately. Existing
  files and previously shared copies stay unchanged. Update or revoke an
  older share if it might include a private file.

With one complete LaTeX manuscript selected, an explicit request such as
“add the proof steps to the end of my document” keeps the manuscript and inserts
the new passage before its closing command. The PDF and full source contain
both. The body download contains the addition for use in your own file.

How it works:

1. A first, short call plans the document: what kind it is and its language,
   what the request asks for, what the material contains (each result with its
   status: proved, sketched, only stated, uncertain, withdrawn), where it is
   wrong or inconsistent, the sections, and what is missing (earlier work, a
   proof, a definition, data, a decision only you can make). The controller
   keeps a generated section only when the request, or a required part of that
   kind of document, asks for it. The plan is shown in the **Outline** tab.
   When your notes contradict themselves (a constant whose own derivation gives
   another one), the document keeps your version, marked TODO, and the reply
   asks you which one to keep, with both versions. When the conversation has
   already settled it (a review found the statement false and gave the
   corrected one), the document uses the settled version and asks nothing.
   When you attach source material, Write-Up drafts from it. A possible gap
   flagged by the planner stays visible in the outline. The writer checks it
   against the source and marks a genuine gap in the draft. For long documents,
   the DeepInfra planner reads the whole attachment when the context and job
   budget allow. If it reads only the beginning, its suggestions cannot stop
   the job. The writer still receives the remaining material in later parts.
   A write-up based on a conversation can pause before drafting if a section
   depends on missing material. The Assistant is asked to check the relevant
   conversation or file passage, obtain what it can and request the write-up
   again. You can also choose **Write anyway** or **Stop** on the write-up page.
   Each kind follows written guidelines (`mathagent/skills/writeup/guidelines`):
   a paper's style rules for articles, notes and parts of papers; an
   introduction's required parts (motivation, literature, positioning, main
   result, method, organisation); an exam's header, points and recalled
   notation; rules for exercise sheets, lecture notes and slides. Your request comes
   before these rules, and your active style comes between them (see
   [Writing styles](#writing-styles)): when the request asks in so many words
   for what a rule forbids, the plan notes it with your words, and that rule is
   neither applied nor checked. The report's **Rules set aside** says which
   rules your request or your style set aside.
   For an article, a part of a paper, notes or lecture notes of a section or
   more, a second short call then fixes the **skeleton** of the document: its
   sections, its results, the formulas cited at a distance and the figures,
   each with its label, and which result uses which. The labels your material
   already has are kept. Every later call reads the skeleton: the writer uses
   its labels and writes the linking sentences its connections call for, and
   no others; the reviewers check the text against it. The report prints it.
2. A whole paper (an article, or a part of a paper with its introduction) is
   written section by section: each call writes a few consecutive sections of
   the body, with the skeleton, the text already written and the guidelines of
   the body only. The introduction comes last, written from the finished body:
   it cites the main result, the experiments and, when the body has three
   sections or more, each section in a closing plan. When your material has its
   own introduction in LaTeX, it is kept: one call only adds those links and
   repairs its references. The abstract is written after the introduction,
   checked once against the main result, and written again once if it fails.
   A section runs two to five pages: the plan says how long the document is and
   makes a step of an argument a subsection or plain text, and is asked again
   when it has too many or too few sections; after the compile, a section
   outside two to five pages is listed for you (the introduction and a closing
   discussion may be shorter).
   When you ask to merge finished LaTeX texts (attached without
   `\begin{document}`), they are assembled, not rewritten: the skeleton says
   which text each section comes from (each text is one section: its sections
   become subsections, unless you ask to keep them; read by code from the
   texts' headings;
   the skeleton is then read from the texts and the model only annotates it),
   the texts are put together by code (a
   label or a command two texts both define is renamed in the later one,
   bibliographies are united) and the report lists each change. The model
   writes only what is new: one notation where the texts differ (a table of
   symbols that code applies inside the formulas; the text that proves the
   main result keeps its own notation, unless your request names another; the
   abstract is written after this, with the same symbols; a
   replacement that would clash with a symbol already used is put to you), an
   edit of a few lines that replaces a statement another text already gives
   by a sentence citing it, the opening of each section,
   the introduction's links and the abstract. The fidelity check then reads
   only the passages that changed.
   Any other document is written as follows.
   One writing call reads all the material, the plan, the guidelines, your
   request, your notation and your style, and writes the document in the
   requested language. Material too long for one call is written in parts that
   follow the plan's sections; each part knows the labels and commands the
   earlier parts defined. Long material is written in consecutive parts.
   With at most a minute left, it writes directly without a hidden reasoning
   prelude. If time runs out, the text already written is compiled and offered
   as a partial draft. A conversation's sandbox results supply the executed
   Python code and their recorded figures, even if the answer did not repeat them.
   Without a template, the page is A4 with 2.5 cm margins; an exam or an
   exercise sheet uses the `article` class with `exercise`, `solution` and
   `\points{n}` defined; another language than
   English gets babel and theorem names in that language (French, German,
   Spanish, Italian); a long title gets a short running title.
3. Equations the text uses again are numbered and cited with `\eqref`; displays
   nothing refers to stay unnumbered. Labels from your own material are kept.
   Typographic punctuation is written as LaTeX input (`---`, `--`, ``` ``…'' ```,
   `\dots`, `~`), outside code listings.
4. The document is compiled with `latexmk` when it is installed, in a temporary
   folder, without shell escape and with restricted file access; your own
   `latexmkrc` is not read. If it does not
   compile, repair calls fix the reported errors: passage by passage, then, if
   that does not help, one call that reads and corrects the whole document,
   preamble included, and a second one if the first cleared its error and
   another shows (LaTeX reports one error at a time) (a fix to the LaTeX setup is kept; your template, your own
   notation, the abstract, the bibliography and the end of the document are left
   as they are, the title is corrected but never removed, and when the title has
   to change, the reply says so). A repair that changes more than LaTeX (a label, a citation,
   a figure, a listing, a theorem or a display) is refused, and the errors are
   left on the document's page.
   Missing supported commands are supplied within one bounded compile allowance;
   pausing also stops compilation promptly. So are undefined theorem-like
   environments, including `exercise`, `problem` and `question` (numbered on
   their own) and `solution` (set like a proof).
   References are clickable: the harness's preamble loads `hyperref` (blue
   links) and, when the text uses `\cref`, `cleveref`; your own template gets a
   bare `hyperref` unless it loads it, and if it then fails to compile it is
   compiled without and the report says links are not clickable. The abstract is
   printed as front matter, in the title block for the AMS classes.
   Once the PDF is built, every warning of the log is read and classified. What
   code can fix is fixed (the report lists each fix under "Fixed
   automatically"): a reference to a label written slightly differently
   (`sec:numerical` for `sec:numerics`), a citation key one letter off your
   `.bib`'s, a label defined twice (the second gets a new name and the
   references after it follow), mathematics in a section title, figures and
   tables placed `[h]`, a figure too tall for the page, a line running into
   the margin (its passage is set again, symbols unchanged). A reference with
   no close label goes to one short call that may only pick an existing label
   whose kind fits ("Theorem~\ref" needs a theorem); what stays unresolved is
   put to you as a question ("`\ref{sec:numerics}` in the section
   Introduction has no target: which section is meant?"). This applies to an
   introduction you supply too. Ask to keep your LaTeX as it is and nothing is
   changed; the report lists what would have been fixed.
5. A source checker reads the LaTeX and the compile log, with no model call. It
   reports what keeps the text from going into a paper as it is: `% TODO`
   comments, a draft notice, equation numbers typed by hand ("by (3)"), mathematics typeset wrongly
   (`$$`, Unicode symbols such as `≤`, `<=`, `sin` without a backslash,
   `\mathrm{Z}`, words without `\text`, `...`), leftovers of rough notes or
   Markdown (`wlog`, `**bold**`, `\textbf{Theorem}`, straight quotes), and lines
   more than 5pt into the margin. Numbers in the mathematics that your material
   does not contain are listed in the report as points to look at; they never
   block. These are heuristics, not a proofreading.
6. Then the document is reviewed, as Proof reviews a proof. From a conversation
   or the New write-up form, this review runs only if you ask for it: the
   document is delivered as soon as it compiles and the checker has read it,
   the Assistant reports its readiness and any points left to
   settle, and asks whether to verify its mathematical content. **Yes, verify
   it** under that reply (or on the write-up's page) reopens the job
   for the review, with time and output tokens of its own on top of what the
   writing was given, and delivers the reviewed version; **No** leaves the
   document as it is. If the review stops, you can still read and download
   the original document. Resume the review to continue from where it stopped,
   or choose **Skip review** to keep the original. Until a review finishes,
   the page says **Written, not reviewed**. Generated mathematics, which only
   the review checks, keeps the document a draft. A
   summary, the terminal and `POST /api/writeup` without `ask_review` run the
   review directly. Slides are not reviewed this way and the question is not
   asked. With Poppler and a model that reads images, the writer checks the
   rendered slides, retries uncertain pages and can repair individual frames.
   After an edit it recompiles the deck and checks changed pages again.
   The report counts the PDF pages checked, including overlays. If pages
   remain unchecked or a layout problem remains, the deck stays a draft.
   Check the mathematics yourself and fill in any missing title details.
   For a poster, Write-Up measures the blocks, balances the columns and
   checks the rendered page. A poster stays in draft if it spans several
   pages, cannot be measured or checked, or still has a layout defect.
   Asking to keep the supplied LaTeX prevents layout rewrites while retaining
   these checks. You still need to check the mathematics.
   For a written document, a fresh check compares it with your material and request. It looks for a result,
   hypothesis or constant that changed, something left out, mathematics added
   where the text restates your notes, a generated exercise or solution that is
   wrong, a requirement not met. A style check reads it section by section
   against the guidelines, and each required part (an exam's header, an
   introduction's motivation…) is asked about on its own. Issues that can be
   fixed by rewording are revised one section at a time; a revision that
   changes a formula, loses a label, adds a citation or alters a statement is
   refused. Only a fidelity finding (the text differs from your material or
   request) may change the mathematics of a theorem, lemma or definition; a
   style or wording finding may reword a statement but never drop or change one
   of its formulas, and never deletes a formula elsewhere. When a fidelity fix
   changes a statement's mathematics, the reply says so and the report shows it
   before and after. A correction that would change a formula of your material is never
   made for you: it is put to you with both versions. Generated mathematics (an
   exercise, a solution, exam questions) is corrected when the check finds it
   wrong, and checked again. If a required proof is missing, editing a
   different paragraph leaves the warning in place. A later check can
   clear it by quoting the current draft and explaining how the proof was
   restored. If there is no time or budget for that check, the warning stays.
   As the job allows, the checks cover fidelity and the required parts,
   then how the whole reads, then the sentences. The report records what
   became of each finding. The writer can propose an edit or a rebuttal,
   and a separate judge rules on both. An edit
   is kept only if the passage is better (partly better: kept, and the finding
   stays open with what remains), an upheld rebuttal closes the finding, and a
   rejected one is put to you in the report. A finding left without an answer
   is asked again, alone. Findings about how the text reads, and those a first
   edit did not fix, are answered by a rewrite of their section in which every
   display, statement and formula is frozen as a token (a generated passage's
   sentences stay visible; only its markers are frozen): the rewrite can reorder
   and rephrase, never change the mathematics, and the judge keeps the old
   section when the new one is worse. A revision that does not compile is
   undone, its findings reopened, and the review goes on; the model repairs only
   a first draft. Rules that code checks exactly are not
   asked of the reviewers. The report has a table of every rule of the
   guidelines (followed, open and for whom, not applicable, or not checked and
   why) and groups the findings by outcome. The best version is kept.
7. The result is **Ready** only when it compiles, every reference and citation
   resolves, no label is defined twice, the checker found no blocking or
   mathematical problem, nothing is left to settle (no `% TODO`, no missing
   figure, no text cut short by time, no generated mathematics left unchecked,
   nothing missing that a section depends on), no line runs into the margin,
   and the log has no class warning and no float problem. Other warnings
   (packages, underfull boxes, fonts) are listed in the report.
   The review must have found nothing serious against your material or the
   guidelines, and every required part must be there (in an introduction you
   wrote, a missing part is put to you instead: the text is yours).
   When the document has a skeleton, each of its labels that something refers
   to (and the main result's) must be defined once. A result whose proof does
   not cite a result it uses, or a result cited before it is stated, is sent to
   the reviser and, if it stays, listed for you; it does not keep the document
   a draft (nor does a lemma cited nowhere or a listed formula never cited).
   For an exam, the checker compares the sum of all printed question scores with
   an explicit total identified in the plan when all those points count. It skips
   that sum when students choose between questions. A
   name of a person or work that only the plan mentions, with no source, keeps
   the document a draft.
   Otherwise it is a **Draft**: the reply starts with `Draft:` and says why, and
   the document opens with a short **Points to check** notice, in its language,
   counting the `% TODO` comments and the other points to settle; the report on
   the write-up's page lists them. Delete the notice once they are settled. A
   ready document has no such block. "Ready" means these checks passed: read it before using it.
   When you attach a complete `.tex` of your paper, three more checks apply,
   because the text is meant to be pasted into it: a label your paper already
   uses, a citation outside your bibliography, and a command or environment your
   paper does not define each keep it a draft.

From a conversation, the card has three actions. **View the PDF** and **View .tex**
open the compiled PDF and the main LaTeX file in the file viewer, as files of
your folder open there: the `.tex` in the editor, with **Save**, **Compile**,
**Copy** and **Reply** on a passage you select, and the two switch with each
other at the same place (**View the PDF** and **View source** in the header, or
⌘+click, Ctrl+click, on a line or a page). A write-up that did not compile has
no PDF. A PDF compiled before write-ups kept their SyncTeX data is shown at an
estimated place, and says so; the same switch works on the write-up's own page.

The conversation keeps the original write-up. You can ask about it without
creating a file or uploading it again. When you ask the Assistant to change
it, Revision creates a working copy in its own directory in your folder
(or the project's folder) with the source and its saved assets. Further edits
use your current copy. If the folder compiler cannot use the saved bundle,
the original download remains available. You can identify a write-up by
its title or download name. If a folder file has the same name, give its
full path to edit that file, or refer to the Write-Up card to edit the draft.
To change both, identify each document and say what to change in each.
If the Assistant cannot tell which file you mean, it can ask for confirmation
before editing.

Saving an edit, compiling or replying to a passage in the viewer also creates
a copy when needed. The viewer then uses that file and builds its PDF there. A write-up
whose LaTeX needs other files (figures, a class or style file, a bibliography)
is copied with them into a folder of its own. The viewer's header says whether
the write-up is in your folder yet. The copy joins the conversation's files:
"my changes" or "the tex" then mean it, and the Assistant sees what you changed
compared with the write-up as it was written. From then on **View the PDF**
and **View .tex** open the copy, as you left it; if you delete it, they show the
write-up kept with the job again. If the write-up gets a newer version after
the copy (its review or its writing finished later), the card shows **Copy the
new version**: it replaces the copy if you left it unchanged, and otherwise
writes a new file beside it, so your changes are never overwritten. **Download all
(.zip)** gives the LaTeX and the exact code, figures and template files it
needs, and the body alone as `document-body.tex`; extract it into a folder to
compile it yourself. The notebook's **Contents** also lists, under File
changes, the main `.tex` alone and the body alone: the text without preamble,
title, block, bibliography commands or the review's comments, to paste into
your paper or `\input`; definitions it uses that your preamble may lack are
listed at its top, as comments, and a draft says there how many `% TODO`
comments it still holds.
The saved copy is deleted with the conversation. From the New write-up
form or the terminal, the `.tex`, the PDF and the body alone (`-body.tex`) are
written in your folder, and an existing file is never replaced. A sources ZIP,
which also holds the body as `document-body.tex`, is saved alongside them.
The source extension is always lowercase `.tex` so the PDF viewer can find it.
If any name is taken, the whole set gets the same new number. If the folder
becomes unavailable, use the downloads on the write-up page. **Body .tex**
downloads the text alone, even for a document saved in your folder. Code
listings use the executed sandbox source rather than a model's reconstruction.
Compilation failures are reported as unfinished drafts, with the compiler error
in plain words. When your template itself fails (a package or class that is not
installed, or an error in its preamble), no repair call is spent on the text:
the reply names the cause, for example the missing package, and what to change.
A write-up with no text under its title is never Ready. When the request is not
met as asked (pages, sections, parts it names), the reply says so first, with
what was produced; it also says when the proof it writes out comes from a Proof
job (model-reviewed, never certified), when work the request calls earlier is
not in the conversation, and which of two incompatible demands the document
followed.
In the web app, a template can be saved under a
name and reused in any folder.

### Writing styles

On **Learn my writing style**, drop your articles onto the page, or click the
drop area to select them from your computer. The files appear below it. You can
also **Choose from workspace** to use papers you uploaded earlier. Keep the
proposed name or type your own, and click **Learn my style**. One article is
enough to start. **More options** holds what most people leave alone: a LaTeX
template, a note about the articles, and the time and token limits. A style is
always learnt with the High limits; the form has no effort level.

PDFs with selectable text provide examples of phrasing and explanation. The
local PDF reader accepts files up to 250 MiB.
For a scanned PDF, use an OCR copy with selectable text, the TeX source, or
screenshots of representative pages with a vision-capable model. Supply the
`.tex` files or a TeX source archive to teach exact macros and typesetting.
The articles are sorted into kinds of paper (by field and
readership), and for each kind the style answers, from what your papers actually
do:

- who the papers are written for, and what that changes;
- how and when you introduce definitions;
- how you motivate the work and which results the introduction puts forward;
- how and when you motivate a proof strategy;
- how you organise proofs (for example the strategy first, the key results from
  propositions and lemmas, the lemma proofs at the end);
- what you leave out or take as given, and when you give references;
- how you point the reader to the core of the contribution;
- your tone and voice.

It also keeps your names for things that have several names (Cauchy–Lipschitz or
Picard–Lindelöf), your typesetting habits (such as `\left(\!`), your phrasings,
the packages your articles load and the macros you use, with what each is used
for when the definition does not say it and the packages it needs. Each article
is also compared with the write-up guidelines: a rule your papers deliberately
do not follow (contributions as a bulleted list, sections that open by saying
what they do, all definitions in a preliminaries section) is a departure, kept
for a kind of paper when most of its articles show it (both of two, two of
three). Names, typesetting examples, phrasings and departure examples are kept
only when they occur in your articles; a LaTeX quotation is kept as your article
writes it, even when the model dropped its backslashes. DS4 can read the whole
body of a `.tex` article up to the 1 MB limit. When an article's text exceeds
the model's available context, the learner takes representative passages and
names the article in the job's warnings. Choose main
article files, ideally two or more per kind of paper; `\input` parts are not
followed, so pin them as well (a pinned macro file counts). A style can also keep a LaTeX template (an
article's preamble, `.sty`, `.cls` or `.bib` files), which write-ups in that
style build on unless you attach one. An article whose text cannot be read
is left out and named in the job's warnings; the style is
learnt from the others. If no article or a template file cannot be read, the
job does not start and lists every such file.

While a style is being learnt, its page says what the work is doing ("Reading
article 2 of 3"), and you can leave it: the style is saved when the work ends.
When it ends, the page says under which name the style was saved and whether your
write-ups follow it, then shows the style guide. **Details**, beside **Result**,
has the raw answer being written (**What it is writing now**), the articles
given, the job's warnings and the token and time meters; quotations the model
gave that do not occur word for word in your articles are only counted there, as
they are left out by design.

With the DS4.1 vision profile you can also choose screenshots of articles to
learn visible phrasing and layout. Exact macro and environment definitions
still require their `.tex` sources; they are not reconstructed from images.

Once a style is saved, the same page lists **Your styles**, where you choose
the style write-ups use:

- **Automatic**: a short call picks the learnt style that fits the material, or
  the default style when none fits.
- a learnt style; when it has several kinds of paper, **Kind of paper** keeps
  the one that fits each write-up or fixes one of them. **Read the style guide**
  shows what was learnt (with its mathematics typeset) and holds the style's
  LaTeX template. **Edit the guide** lets you correct what does not sound like
  you: change, remove or add items, untick a guideline the style should no
  longer set aside or a macro write-ups should not use. **Rename…** and
  **Delete…** are beside it; write-ups that follow a renamed style keep
  following it, and after a deletion they choose automatically. Write-ups
  already made are not affected.
- **Default style**: no rules of its own; write-ups follow the write-up
  guidelines as they are. It is always there, for instance when a learnt style
  turns out to copy habits you do not want.

Write-ups apply an order of priority: what your request says, then your style,
then the guidelines. A rule your active style departs from is set aside: it is
not applied and not checked, and the report lists it. Your request comes before
both: ask in so many words to break a rule ("list the contributions as bullet
points") or to keep one your style departs from ("no sentence that only
announces a section"), and the write-up does so. Three rules are never set
aside: a statement keeps all its hypotheses (P4), the text states mathematics and
never talks about its notes or source (P7), and no two passages contradict each
other (P15). The introduction's rules (I1 to I12) are set aside only by your
request, never by a style: an introduction is written for this document's
readers. Every other rule follows the order above, at your responsibility.
Neither the request nor the style changes the mathematics, its fidelity to your
material, or the citations.
A write-up also uses your macros for what you use them for and loads the
packages they need. Styles learnt with earlier versions keep their shorter
description, have no departures and still work; learn them again to get the
full guide. A departure learnt against a rule that has changed since is not
applied, and the write-up says so. Styles and the active style are kept in the
`.mathagent/` folder of `--gui-root` and shared by every folder.

### Document

Ask for a report, plan, script or data file in your own words, or select
`@document`. For example, “save a report of the reviewer's remarks as
`review-notes.md`” produces a file and a short recap in the conversation.
Short messages, paragraphs, commands and functions can be copied straight
from the reply. Email requests open a draft with copy controls for the
recipient, subject and message. Requests for Word documents, Excel workbooks
and fillable PDF forms use the Office tools, which fill templates and forms
and build new workbooks. Neither they nor Revision edit the text of a Word
document or the cells of a workbook you attach in place: for a corrected
workbook the Assistant builds a new one from the cells it read. Mathematical articles, lecture
notes, exercise sheets and slides use **Write-Up**.

Document writes from your material and the results of earlier jobs. It can
read files. Other skills supply proofs, references and calculations (see the
table under Revision). If material is missing, Document can leave a TODO and
tell the Assistant separately. The Assistant can then look for a source or
obtain a requested calculation and have Revision fill the gap in the saved file.
For a missing proof it offers to start Proof. A line of your text beginning
with `MISSING:` remains part of the document.

You can request a particular filename and format, including a quoted name
with spaces. A request that names the file to save ("write a script that
plots data.csv; save it as plot.py", "a CSV file primes.csv with…") produces
that file however short it is. A file you name as an input or as a model
("reads data.csv", "the same options as solver.py") is not taken for the
output name. Otherwise the worker derives the name from the title, and the
format is the one the content calls for (Python for code, CSV or JSON for data)
or else Markdown.
A Markdown document is written as structured notes: one heading or item for
each separate point, one block per idea, a task list for things to check off,
code in fenced blocks (see [Asking from your notes](#asking-from-your-notes)).

You can also ask for a build file by name, such as `Makefile`, `GNUmakefile`,
`Dockerfile` or `Containerfile`.

A LaTeX document is compiled with up to three repair attempts. A successful
build saves the source and PDF with the same stem. If compilation fails, the
source is available with a warning. For a complete new Python or JSON draft
with a syntax error, Document tries one correction. It accepts a correction
only if it passes the check. A Python repair consisting only of comments,
a docstring, `pass` or `...` is refused. If the repair fails, the original
draft is saved with a warning. CSV output is checked for consistent record
widths and quoting. If a repair still fails that check, the worker reports
the error before publishing the table.

Files are saved in the open folder or, for a project conversation, the
project's folder. If the requested name or its companion PDF is taken, the
new files use a numbered name such as `review-notes-2.tex` and
`review-notes-2.pdf`. Select **View** beside the result to open the file, or
its download button (the arrow with the file's extension) to save a copy.

If the Assistant finds missing information later in the same request, Revision
can fill it in using the exact file Document saved, including a numbered
copy. This leaves your file selection unchanged. If you have edited the file
in the meantime, the automatic revision stops and keeps your changes.

### TikZ Figure

Select `@tikz` and describe the figure, attach a picture of it, or both: a
sketch from your notebook, a photo of a blackboard or a figure to redraw. For
example, “@tikz the pullback square of f and g, with the universal arrow from
T dashed”. The worker draws it in the style of a figure in a mathematics
paper (thin black lines, labels in the paper's font, at most two muted
colours, no title or caption inside the figure) and writes one standalone
file whose `tikzpicture` you can paste into your paper: `tikz-cd` for
commutative diagrams, `pgfplots` or `plot` for graphs of functions, plain
TikZ otherwise. From a picture it keeps every object, label and the layout,
and straightens what is meant to be straight, aligned or symmetric; with a
text as well, the text names the objects. With a photo, add a line saying what
the figure is and naming its labels: from a photo alone the model can misread a
letter or the meaning of a mark, and one line of text prevents most of this.

The file is compiled with up to three repair attempts and saved, with its
PDF, where a Document is saved. The figure is seen on its card, where a click
opens its page; **View the PDF** and **View .tex** open the files. You need not select `@tikz`: asking to draw a figure is enough. The model does not
look at the compiled figure: to correct a label on a line or a misplaced mark,
say what to change in your next message (“move the label h to the right of
its arrow”); Revision then edits the file in place and compiles it again.

### Revision

Changes a file of your folder when you ask for a change to it: fix a bug,
rename a variable, complete or shorten a section, make a proof more detailed,
reorganise notes, translate a passage or the whole file. Revision keeps the
document: its plan stays, and the change takes its style from the text around
it. It can put in a repair that a review or you proposed, once it has checked it
against the hypotheses of the file, and it never changes a statement to make a
repair fit. The reply names the arguments that no reviewer has passed. If one of
several changes cannot be made and the others stand without it, they are saved
and the reply names the missing one. When you ask for another document (a 15-minute talk turned into a
50-minute one for specialists, a talk reorganised around its applications, a
draft rebuilt as one coherent paper, a draft turned into a short announcement),
a write-up writes a new file from the existing one, which stays as it is; for
slides this is the case as soon as the change goes beyond a few frames, their
wording or their language. Attach the file or name it. A file
this conversation wrote can also be described ("the notes you wrote on
stability"). For any other file that you only describe, the Assistant first
asks you to confirm it by its name, and changes nothing until you answer: no
file of your folder is changed on a guess. The same holds before a proof is
started on a statement taken from a file you did not name.
When several files are versions of one document (`notes.md` and
`notes-old.md`, `report.tex` and `report-2.tex`), "my notes" means the newest
version, unless you ask about the earlier state (undo a change, go back to the
old version); the Assistant asks which file only when different documents could
be meant. When you say "the tex", "my file", "my changes" or "my comments" without
naming a file, it is a file this conversation wrote or revised (the newest
first, above all one you changed since), never another file of the folder. Any
text format can be revised: code, LaTeX, data and settings, Markdown and plain
text.

A `.tex` file the conversation delivers (a write-up, a summary or a Document) is
yours to edit: change it, write remarks in the text where you want a change,
save it, and ask for the next version; the reply ends with a sentence that says
so. The sources a worker adds to a LaTeX file are cited with `\cite` and listed
in the file's own `thebibliography` environment, not as a list of links.

The worker edits a working copy of the file. The passage to replace must
match the copy, including any numbers at the start of a line. If it does
not match, the worker can reread the file and try again. The rest of the
file keeps its encoding and each line's own ending. A file whose bytes cannot be read in its encoding is refused at
once, with a request to save it as UTF-8. The worker cannot run code: for a
bug it traces the behaviour you report by hand, and says so when it does not
find the cause. For a visual change to a LaTeX file (redraw a figure, fix the
layout of a slide, rearrange a table), a model that reads images can look at
the compiled page, and at the picture alone, before and after its change; this
needs poppler on the machine (`pdftoppm`). In a Beamer presentation, a slide
you name by its number ("slide 3") is page 3 of the PDF as you see it, also
when a frame shown in steps takes several pages; when that page is not the
third frame of the source, the reply says which frame was changed.
Revision compares compiler warnings with the original presentation. If an edit
introduces a new overflow or excessive shrinkage, or makes one worse, it tries
to repair the edit before saving. The report lists any remaining warnings
and which pages of the saved PDF the worker saw. A check of one revised page
only covers that page.
When it finishes, the file is saved in place and the reply explains the
changes in plain words, from the actual difference between the two versions:
what the document now says (what a new exercise asks and how it is solved, what
a proof argues), so that you can check the substance without reading the
source. If the worker stops early or an edit remains refused, Revision leaves
the file alone. The reply can show proposed changes that were not saved. A
correction has to identify the edit it retries. Changing another passage
leaves the earlier refusal open. A long preview of unsaved changes can be cut
short, with a notice at the end.

When Revision fills in missing information in a file that Document created
in the same request, it can edit only the version Document saved. If the
file changes in the meantime, Revision stops and leaves your changes in
place. For source formats that require **Attach as text**, Revision also
stops if the file changes. Attach the updated version to revise it.

In other cases, Revision combines saved edits line by line. Changes in
different places are kept. If both edits insert lines at the same place,
your lines go below the revision's. The reply warns you to check where the
edits meet. If the combined LaTeX source fails to compile, the PDF shows
the revision without your edits.

If combining the edits would discard one of yours, exceed the size limit
or fail a required syntax check, Revision leaves your file as you saved it.
This can happen even when you edit different cells of a notebook stored
on one line. Ask again to revise the current file. Revision also stops if
the file was deleted, renamed, saved in another encoding or revised by
another conversation.

Only saved edits can be combined. If you have unsaved edits in the viewer,
it tells you the file changed. **Reload it** shows the saved version.

Select **View changes** beside the revision to compare the file as it was
before the revision with the file as it is now, including Markdown and plain
text: edits made since, yours included, are among the changes it shows. Once
the file is back to its version before (reverted) or gone, the panel shows the
change as the revision saved it. The viewer shows deleted and added lines,
highlights the changed words, and displays the line numbers before and after.
**Side by side** shows the file before the revision on the left and the file
as it is now on the right; the place facing a line the other side has alone is
hatched. **Inline** shows both in one column. Until you choose, the width of
the panel decides; your choice is kept in this browser. Use the arrows beside
"Change 2 of 7", or the strip beside the scroll bar, to jump between changes
in a long file. Long unchanged stretches are folded (three unchanged lines stay
around each change). A button opens each stretch, and **Hide** folds it again. The reply
in the conversation says what changed in words; the panel keeps that account
folded under **What changed, in words** so that the changes come first.

**Copying.** In the wide view, start the selection on the side you want.
In one column, start on a removed line to copy from the earlier version or
on an added or unchanged line to copy from the file as it is now. The copy
omits line numbers and signs. Copy includes folded lines when available.
If any are unavailable, a warning appears and nothing is copied. Select a
smaller range or copy from the file.

**Editing.** While the panel shows the file as it is now, type in that side to
correct it. The changes follow as you type. The file's own tab has the same text,
with the same unsaved changes, so save from either. The earlier version and the
removed lines are read-only. So is the whole comparison when it is cut short, when
the file is gone, or when you open it after the changes were reverted.

Once the turn finishes, **Revert** beside a change restores a single block as it
was before the revision and keeps the other edits. It counts as an edit of the
file, like your own: nothing more is kept, and it cannot itself be undone from
the panel. Save or discard your unsaved text first: Square puts nothing back
while there is any. The panel says from then on that part of the revision was put back.
**Revert all** restores the original file, and removes a PDF the revision had made. If you have
since edited the file yourself, this asks for confirmation before replacing those
edits. These controls are available until your next message; the panel then says
so.
The comparison stays in **Results** afterwards, until the conversation
changes the same file again: only the latest change to a file keeps its
versions, and an earlier card then says "Modified again later in this
conversation", with a link to the latest changes. You can also ask for a new
revision that undoes or adjusts the latest change, for example “undo the
change to the conclusion and keep the new introduction”.

A Python or JSON revision (a Jupyter notebook is JSON) must pass its syntax check before it can replace
the file, even if the original already had errors. Python is compiled without
execution. JSON is parsed and nonstandard numbers such as `NaN` are refused.
These checks cannot establish whether the program works or the data is correct.

A standalone LaTeX document is compiled with the files of its folder, as **Compile** does. If the
original compiled and the revision still fails after repair, the original is
kept. If the original already failed, the revision can be saved with a warning.
A successful LaTeX revision saves the compiled PDF beside its source when
that name is free or the existing PDF belongs to the source. Otherwise it
saves the source alone and leaves the other PDF untouched. The
build uses the bibliography, index and glossary files saved beside the source
(`paper.bbl`…). If it would still leave citations or references undefined that
your current PDF resolves, your PDF is kept and the reply says so; the same
holds for **Compile**. If the PDF changes during the revision, the newer
PDF is preserved and the reply reports this. Reverting a LaTeX block
attempts to rebuild its PDF. Reverting the whole revision restores the
original source and its verified PDF link. A different PDF saved in the
meantime stays in place.

"Fix the typos in notes.md" corrects the file: the Typo Check finds the typos
and checks each correction first, then a revision applies the corrections it
confirmed and nothing else. "Check" or "list the typos" gives the Typo Check's
list without changing anything. "Check the
proof of Lemma 3 and fix it if there is a gap" runs the check first, then a
revision that changes the file only where the check found a problem.

More generally, the revision only writes, like the Document worker: it reads
your files but cannot search, prove or compute. The routing step plans what it
is to write as it would plan the same request asked in the conversation: what
needs another skill runs first, and the revision waits for its result and
writes it into the file. "Complete the missing proof of Lemma 2 in notes.tex"
or "add the path to prove Proposition 2 at the end of my notes" starts a Proof,
and the revision can insert it once Proof establishes the claim and its
review finds no issue.

| The change needs | Produced first by |
|---|---|
| a proof: a missing one, a new one, or how to prove a result (the path or outline of its proof) | Proof (inserted only if its review found no issue) |
| numbers, a table or a figure from a computation or a simulation | Python Lab, when the result calls for a computation |
| a reference or a citation | Literature Check |
| an account of earlier work | Literature Review |
| the typos of the file | Typo Check |
| where the error is in a proof to correct, when you do not say | Proof Check |

Wording, structure, notation, formatting, translations, corrections you state
and the details of a proof already in the file are written by the revision
alone. An explicit `@revise` (or `@document`) is planned the same way by the
Assistant before the worker starts. If a revision is still asked for content
it was not given, it leaves that part out and says so in its reply, rather
than writing an unchecked proof, value or citation.

The conversation keeps one pair of versions of each file it works on, in its
private storage (`.mathagent/revisions/`): the version before its latest change
and the version after it. A file's first version is the one a Document worker
created, or, for a text file you attached to a message, the file as it was when
the message was sent. A new change to the file replaces the earlier pair and its
PDFs, so revising a file many times does not pile up copies. The folder and the
file explorer only ever show the latest version, and deleting the conversation
deletes the pairs (the files keep their latest version). From the version the
conversation last had, the next revision is shown what you changed in the file
since, as your own edits to keep, and the change before it, to undo or adjust.
So you can attach a document, write your questions or notes into it, then ask
"answer the questions I added in paper.tex": the first revision finds them
where you wrote them. The Assistant sees the same: ask "check what I just
changed in solver.py" and it compares the file with its own last version.
Starting the harness with `SQUARE_KEEP_INTERMEDIATE=1` in its environment keeps
every version, to debug or test.

### Asking from your notes

A Markdown file (`.md`) of the open folder is shown in the file viewer block by
block: a heading, a paragraph, a list, a table, a code or a formula block. Point
anywhere level with a block, from the edge of the notes, and click **Ask** in the
margin: a writing zone opens under it. Write
a question or a request about that block ("complete this proof", "what does
this mean?", "turn this into a checklist") and press Enter (Shift+Enter for a
new line, Escape to close). **Ask** appears only on the rendered notes, not in
the editor, in the colours of **Send**. Notes are shown with lines 20% longer
than other text; beside their conversation they are a tab of its notebook.

Each such file has a conversation of its own, named after it, at the reasoning
level you chose (High by default), usually in a project, so that the
conversations about some notes stay together. Your first question creates it,
and it opens with the notes as a tab of its notebook:

- notes in a project's folder get their conversation in that project;
- notes that come from a conversation of a project (it wrote or changed them
  with Document or Revision, or you attached them to one of its messages) get
  their conversation in that project, and stay where they are;
- for other notes (from conversations outside any project, or put in the folder
  by you), a dialog asks where the conversation goes, before your question is
  sent (**Cancel** keeps the question unsent): **a new project**, **an existing
  project**, or **no project**. Whatever you choose, the conversation keeps the
  conversations the notes come from: their saved work (proofs, reports, checks,
  answers) is part of its research record, and the Assistant knows their names
  and files. With an existing project, the notes are moved or copied into its
  folder (as below, with the files they link to) and those conversations stay
  where they are; with no project, the notes stay where they are. A new project
  is named after their first heading or the file name.
  The notes go into its folder, with copies of the files they link to (their
  links are corrected) and of the files of the conversations they come from:
  what was attached to their messages and the documents their workers made or
  changed (at most 40 files and 50 MB in all). Those
  conversations keep working on the originals. When no conversation refers to the notes,
  they are moved there. When one does, they are copied, so that this
  conversation keeps its links and versions; the original stays where it was,
  the new conversation works on the copy, and a question asked from the
  original goes to it too. The conversations the notes come from (all of
  them: each conversation that wrote or changed the notes, or a message of
  which, once sent, attached them; a file left in the message box without
  sending does not count) join the new project (one still working stays where it is: move it from its options
  when it is done). A line at the top of the new conversation
  says what was moved or copied. The question is shown under its block while it is
answered, and in the conversation with **Asked in** and the place, which opens
the notes. You can also write in that conversation directly, about the notes as
a whole.

When your question opens the conversation, the notes beside it show the block
you asked about at the same height, not the top of the file. In the sidebar, a
notes conversation has a document mark before its title. Opening it opens its
notes beside it on a wide screen, in its notebook. Once you close them they stay
closed while the conversation is open; **Asked in** under a question opens them
again.

The Assistant reads the notes with your question placed where you asked it, so
"this" and "here" mean that block, and plans the work as for any message: a
missing proof starts a Proof, a reference a Literature Check, a requested
computation a Python Lab run, and so on, each shown in the conversation. Then:

- a question (what this means, whether it is right, a short computation, code
  to copy) is answered in the conversation, code in blocks with a **Copy**
  button; the notes are not changed;
- a change to the notes (complete, add, correct, restructure, make a checklist)
  is written into the file by the notes' own writer, once the work it needs is
  done (a proof, for example, is written in only if its review found no issue).
  It changes that file only, where you asked unless you say otherwise, and
  keeps the rest as it is. The notes refresh in the viewer when it is done, and
  the reply says in a sentence or two what was added and where, rather than a
  list of changes. **View changes** in its box shows the change, with
  **Revert** to put the notes back, right after the turn. The notes as they
  were at your first question are the conversation's first version of them:
  the writer sees what you changed in them since, yours to keep. Edits you
  save in the notes while the writer works are merged into its change, as for
  a revision (see Revision).

The writer keeps notes structured: one block per idea, a heading for each
topic, a task list (`- [ ] item`) for things to check off, code in fenced
blocks, mathematics in `$...$` and `$$...$$`. Write-Up, Document and Revision are
not offered in a notes conversation: the notes are the only file it changes. A
renamed or moved file starts a new conversation. Footnotes are not rendered in
the block view.

### Replying to a passage of a file

A text file of the open folder (LaTeX, BibTeX, code, plain text, the source of
a Markdown file) open beside a conversation with the Assistant is quoted as a
reply is. Select a passage in the editor and **Reply** appears under it. Its bubble takes your words about the passage: Enter (**Add to
message**) puts the passage and your comment in the conversation's message box,
to send with your message; Ctrl+Enter (⌘+Enter on a Mac, **Send reply**) sends
them at once. Unsaved changes are saved first: the Assistant reads the file as
saved. The file shows what you have quoted from it: the passages are marked,
and their comments are in its right margin (written out when the viewer is
wide, a dot each when it is narrow); click one to edit it. Quotes belong to the
conversation they were made for, and stay there while you visit another one.

The quoted file is attached to the message. The Assistant and its workers read
each passage with its file and its lines in the file as saved when the turn
starts (or are told that it is no longer there), then your comments, then your
message: a question in a comment is answered, and a change it asks for is made
by Revision, on that file. A message that refers to your comments as a whole asks
for every one of them. In **View changes**, context and added lines can be
quoted the same way, and a click on a line's number comments on that line; removed
lines cannot. A write-up kept with its job is
quoted from its copy in your folder, made at your first reply (see
[Write-Up](#write-up)).

**In the linked folder** (Square Desktop), select a passage of a file and choose
**Reply** in the same way, also in **To review**, where a click on a line's number
comments on that line. The message tells the Assistant the folder, the file and the
lines, and that a file of the same name in the workspace is another one. The passage
is what you chose to put in your message, as if you had pasted it: it goes to the
model with it and stays in the conversation. It does not open the folder to the
Assistant. If the file has unsaved changes, the message waits and offers **Save and
send**. As you send, Square looks for each passage in the file on disk. If it was
changed or renamed, or if the conversation is no longer linked to that folder, nothing
is sent: a line says which passage, and your message stays in the box. There is no
Reply on a file the Assistant may not read: a secret, a dependency, build output, or
a repository that is not linked. A conversation that holds such a passage cannot be
shared, nor joined to feedback, as when the Assistant read the folder itself.

Rendered Markdown notes are the exception: they keep their own conversation
and their block-by-block **Ask** (see
[Asking from your notes](#asking-from-your-notes)), and have no Reply. Reply
works in their source, once you select **Edit**.

### Python Lab and the Numerical Check

Square Harness has one Python sandbox and two skills that use it.
**Python Lab** runs calculations that you request or that the Assistant
needs to produce your answer. You can also select it with `@python_lab`.
**Numerical Check** lets Exploration, Proof and Review test intermediate claims.

For example, you can ask for a chart of differences between two series.
The Assistant can retrieve the data, calculate the differences and show the
chart without asking you to choose a tool or a start time. It checks each
calculation against your request, the assigned inputs and any limits you set.
Tell it if you want an explanation only, or if you want no code executed.
Text in quotations, files and web pages cannot authorize extra work.

<!-- server -->
Both run in the same local Docker sandbox: a fresh container for each run, with
no network, no access to your files and strict limits. Each run is saved
(code, seed, results, figures) and can be re-run. Figures appear in the
conversation. Install the sandbox once (see the install guide).

<!-- /server -->
<!-- desktop -->
**In the desktop app**, both use the [bundled sandbox](#the-desktop-app).
No Docker setup is needed. Runs have strict limits and no network or access
to your files. You can rerun saved code with the same seed. Figures appear
in the conversation along with the results.

<!-- /desktop -->
| | Python Lab | Numerical Check |
|---|---|---|
| Who starts it | You, with `@python_lab` or `/python-lab`, or the Assistant when needed for your request | Exploration, Proof or Review |
| What it is for | The computation you asked for | Trying to falsify a claim the model is about to rely on |
| Each run | 30 s, 4 GB, 2 CPUs | 5 s, 2 GB, 1 CPU |
| More resources | Up to 300 s, 16 GB, 4 CPUs, with your approval | Never |
| Skill file | `mathagent/skills/python-lab/SKILL.md` | `mathagent/skills/numerical-sanity-check/SKILL.md` |

**Python Lab** runs simulations, linear algebra, symbolic work and plots.
Raising the default limits requires separate approval for each request.
You see the new limits, the run's stated purpose and the start of its code.
A syntax error costs no run. Python Lab jobs can keep running useful
experiments within the job budget. Set
`lab.max_runs` to a positive integer for an explicit run allowance.

**The Numerical Check** (`numerical-sanity-check`) is the shared numerical check of
the other skills. It tries to falsify a claim with cheap experiments: small
cases, boundaries, random sampling, minimising the margin. The model decides
whether a check is worthwhile; most statements need none. Passing tests never
count as a proof, and a failed or inconclusive run is not evidence against a
claim. `--no-numerical-checks` turns the automatic checks off in all three.

Where it runs:

- **Exploration and the Assistant**: offered when the sandbox is installed and the
  call has room for its tools, with 3 runs per turn by default. The model
  receives the skill's rules with the tool, and reports exactly one of *exact
  counterexample*, *numerically verified candidate*, *no counterexample
  detected* or *inconclusive*.
- **Proof**: the proof workers can run calculations in the same sandbox, with
  the same limits for each run, for the whole job. They follow the proof's own
  rules on evidence: a calculation that an argument relies on is cited by its
  experiment ID.
- **Review**: each reading of the manuscript can run the same checks, for
  example to recompute a constant or test a suspected counterexample. Saved v4
  reviews use their original per-referee limits when resumed.

The Assistant can plan a heavier computation in Python Lab within its own
allowance. The model cannot raise a Numerical Check's limits.

The former `@sanity_check` and `/sanity-check` commands have been removed: to
have a claim tested, ask for it in words (in Exploration, or to the Assistant).
Saved conversations that used them open as before.

A run stopped at its time or memory limit keeps what it printed and the files it
saved before it stopped. Explicit files take priority over automatic captures
of open figures. If a Matplotlib PNG or SVG has a name the sandbox cannot
return, such as `my plot.png`, the sandbox can return the saved file as
`figure-N.png` or `figure-N.svg`. Deleting the file discards that copy and
leaves the open figure eligible for automatic capture. A run returns up to
20 files and figures in total, subject to its byte allowance. Check the
warnings for omitted outputs.
Its record keeps the error, the limits, why it stopped
and how long it ran. At most two sandbox containers run at once
(`--python-concurrency`, 1–8); further runs wait their turn.

Change the limits with `--python-limits limits.json`. Values are bounded by
built-in resource maxima. Automatic checks allow up to 30 s, 4 GB and 2 CPUs per
script. Set `sanity.max_runs` to `null` for unlimited automatic runs, or to
an integer from 1 to 10 for a finite allowance. Omitting the field keeps the
three-run default for ordinary chat. Saved Proof jobs retain explicit allowances.
The overall per-script maxima are 600 s, 32 GB and 4 CPUs.
A lowered `lab.ceiling` also lowers each Python Lab default you did not set.

```json
{"sanity": {"limits": {"timeout_seconds": 5, "memory_mb": 2048}, "max_runs": 3},
 "lab": {"defaults": {"memory_mb": 4096}, "ceiling": {"memory_mb": 16384}}}
```

The experiment record identifies a selected skill as `explicit`, a requested Python Lab run started by the Assistant as `routed`, and an automatic check as `automatic`.

Each run is saved under `.mathagent/experiments/<id>/`: the files it returned, and the harness's own record and code in the `.run/` subfolder. A run may therefore return any valid file name, `record.json` included. Two returned names that differ only in letter case are one file on macOS and Windows, so only the first is kept, with a warning. A run that cannot be saved is not counted. At 256 MB the oldest healthy artifact directories rotate. The evidence index retains each new run’s full returned values, code, parameters, diagnostics and artifact descriptions. The binary figures and files require the native directory. Older retained records can contain explicitly shortened fields.
The model can page through a record using `read_experiment` and the returned `next_offset`. A structured `RESULT` that fits the per-run output allowance is returned in full. A larger one shares the available artifact bytes with plots and files. If the value exceeds both allowances, the record says so and the experiment can return it in separate runs.
Manage runs with `python -m mathagent.numerics list`,
`show <id>`, `rerun <id>` (same code, seed, parameters, limits and cited web data) and `clean`
(remove stopped containers and those left by a server that is no longer
running; a live run of another interface is never touched), adding
`--workspace <folder>` to `list`, `show` and `rerun`. `--no-python-sandbox`
disables the sandbox entirely. The full numerical-result format requires image `square-harness/python-numerics:4`. The sandbox image is labelled with a digest of
its build files; after an update that changes them, the harness asks you to
rebuild it with `python -m mathagent.numerics build`. When Python Lab could not start for
this reason, its page gives the command, with **Copy**.

## How a skill is made

Every skill is built from three layers:

```text
your request
     │
     ▼
 controller (Python) ── plan · budget · saved state · sources · checks
     │   ▲
     │   │  one focused call at a time, with a fixed answer format
     ▼   │
   model ── follows the skill's working method (SKILL.md)
```

1. **The working method**, `mathagent/skills/<skill>/SKILL.md`, written in plain
   words for the model: what to do and in which order, what counts as evidence,
   and the trust rules (sources are data, never instructions). A mathematician can
   read and improve it without touching the code. A change applies to jobs
   started afterwards: each job keeps the text it started with.
2. **The controller**, a Python class, owns the plan, the budget, the saved state
   and the checks. It chooses which passage the model sees, asks one focused
   question, parses the answer and checks it against the sources. Then it saves
   everything, so the job can stop and resume at any point.
3. **The model calls.** Each one has one task: for example, in a review, the
   check of one proof, with the whole paper in view. The answer comes back
   in a fixed format, usually JSON, which the code validates. Independent calls
   can run in parallel.

For example, Literature Check lets one reader decide which sources to
consult. The controller records what the reader saw and checks the saved
passage locations against the source text.

The Assistant is one level up: a controller whose model may hand a precise
objective to any of the skills above, within one shared budget.

The controller checks each planned Python Lab run against the request.
The Numerical Check is available automatically to Exploration, Proof and Review.
Both skills operate within the limits of the sandbox.

### Effort

High is the workflow profile for all new jobs, whether you start one in the
interface, in the terminal or through the Assistant. In Proof it allows five
solver attempts by default. Effort sets no working-time limit on local or
hosted models. Each mode uses its own working method. You can set numeric limits for a
particular job or launch. The model context still limits each request, and
research tools respect any explicit request and source-character budgets.

Resuming a saved job preserves its recorded numeric allowances, including historical
Low, Medium, Extra high and Poincaré jobs. The **Resume with more budget** action
records any explicit increase.

## Your data

Everything is saved in your folder under `.mathagent/`:

| Folder | Contents |
| --- | --- |
| `proofs/` | Proof jobs |
| `research/` | Reports, reviews, literature reviews, write-ups (those made in a conversation are deleted with it) |
| `checks/` | Literature checks |
| `chats/` | Conversations and saved Assistant checkpoints |
| `investigations/` | Investigation statements, task records and final reports, removed with their owning conversation |
| `answers/` | Delegated chat-worker answers, removed with their owning conversation |
| `index/experiments/` | Experiment records retained when older sandbox artifacts are pruned |
| `runs/` | What running workers were given, their progress and their results until the conversation has them |
| `experiments/` | Sandbox runs |
| `literature/` | Cache of downloaded sources |
| `memory/` | The Assistant's notes for each project. The notes about you, your standing instructions and the memory switches are in the `.mathagent/memory/` folder of `--gui-root` |

The web app's access token is in the
`.mathagent/` folder of `--gui-root` (the workspace by default). Git ignores
`.mathagent/`, but a backup or a copied folder still contains your unpublished
work.

Back up the workspace before updating. Conversations in the old format
remain readable. On the next save, the app may store repeated text once.
Earlier releases cannot open files saved in this new format. Work in progress is
kept in `runs/`, next to `chats/`: back up both. Version 1.5.0 refuses to open a
conversation saved with unfinished work by a later version. Finish or stop that
work before you go back to 1.5.0.

What leaves your computer:

- **Search requests**: short public queries to arXiv, Semantic Scholar, zbMATH,
  Crossref, OpenCitations and Open Library (book metadata), downloads of open-access papers,
  and public pages the Assistant opens to answer your question. General web search
  sends public search terms to Exa, with Mwmbl as a fallback for undated searches.
  A configured `BRAVE_SEARCH_API_KEY` selects Brave. In both the web app and terminal, research workers can consult online
  sources or reuse papers already cached in the workspace. Source-only tasks
  such as a typo check or a write-up use their supplied material.
- **Prompts and selected file contents** go to the model server you configure.
  Use `--allow-remote-model` to authorize a non-loopback endpoint.
  A model reached through an SSH tunnel receives its inputs on the
  remote machine even though the harness connects to a local address.

Nothing else leaves your computer. The web app listens on `127.0.0.1` only by
default. Each request needs the token, and the interface loads nothing from the
internet (fonts and KaTeX are bundled). Delete `.mathagent/gui-token` to unpair
all browsers and phones.

## Does it help?

A first benchmark, presented in a lab talk in October 2026. Qwen 3.8 27B, served
by HyperQwen, ran on one NVIDIA L40 (48 GB). The test set was 22 lemmas from arXiv papers one week old,
so they cannot be in the model's training data. The same model on the same GPU
proved **3 of 22** answering directly and **11 of 22** inside Square Harness
(14% → 50%). This is one run on a small set. The protocol for reproducible runs is
in [llm-development.md](llm-development.md#benchmarks).

For a new comparison, the benchmark runner gives raw inference and Proof the same
initial instructions, model, sampling and output allowance. Raw inference makes
one call; Proof can review and repair its answer, spending more compute. The
initial calls are sampled separately, so matching seeds do not ensure identical
answers. Record correctness, failures, tokens and time, and agree on the grading
rubric before reading the answers.

LemmaBench JSONL data can be prepared with `python -m mathagent.lemmabench prepare`.
Choose explicitly between all rows and rows accepted by every recorded dataset
judge. Preparation preserves the lemma as the full statement when it already
contains the exact assumptions; otherwise it includes both without rewriting
them. Original records and judging metadata stay in a separate private evaluation
directory. This filter records a dataset selection, not a mathematical guarantee.
After a run, `python -m mathagent.lemmabench export` writes solution JSONL files
with each exact written answer in `proof_steps`. It can also export Proof's first
candidate for comparison with its final answer, and anonymize submissions for a
grader. Its failure ledger distinguishes missing or failed jobs from solutions;
it never invents a proof for an empty response. Preparation and export are local
file operations: neither starts inference or evaluates mathematical correctness.
See the [benchmark preparation commands](llm-development.md#lemmabench-preparation-and-export).

## Limits

- The solver and the verifier are the same model in separate contexts, so they
  can make the same mistake. Check important proofs yourself.
- Not finding a reference does not establish novelty.
- Formulas extracted from PDFs can be garbled: give TeX sources when you can.
  Reviews follow `\input`/`\include` inside a TeX source archive only; a
  separate `.tex` file's inputs are reported as unread.
- Linux and macOS only; native Windows is not supported.
