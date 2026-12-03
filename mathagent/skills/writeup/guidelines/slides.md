# Style guidelines: slides

A talk given with a Beamer presentation; a frame is one slide. A talk is spoken to listeners who cannot go back a
page: it is not the paper read aloud, in its order, shortened, and it is not a list of results.

- B1 [reader] Opening. The first frames say, in plain words and pictures, what the problem is (a concrete
  situation), why it is interesting and why the work was done, before any notation.
- B2 [reader] Message. The talk has one message, a sentence in the paper's own terms that the audience leaves with.
  Every frame is there to make it understood and believed; what does not serve it is left out or kept as a backup
  frame.
- B3 [reader] Story. One story built around the main result, not the paper's whole story in its order: the
  motivation, the main concepts, the main theorem (early, right after the concepts), its explanation, the idea of the
  proof, the conclusion. Each step follows from the one before ("but", "therefore"), never by "and then".
- B4 [style] Concepts. The few main concepts keep the paper's own names, used from their first frame on: a metaphor
  may explain a concept, never replace it. Each is defined when it first appears, precisely, in words, with its
  defining formula or property where it helps, and a picture. Every other technical word stays out.
- B5 [style] Headline. The title of a frame says what the frame is about, in at most eight words. A frame that
  defines, sets up or shows something is titled by the name of its subject ("Quasi-stationary distributions"); a
  frame that establishes a result or a finding states it ("Doubling the hole changes nothing in dimension two"), or
  asks the question it answers. Never an order to the audience ("Consider...", "Look at..."), never a "From X to Y"
  or "Two questions about..." frame, never the name of a section of the paper, never a word about the talk itself
  ("The message", "Keep this one sentence"), and no final full stop; only the last frame is headed Conclusion.
- B6 [style] Spoken links. The link from one frame to the next is said by the speaker, not written: a frame ends with
  its content, never on a line that announces or leads to the next one.
- B7 [style] Statements. The main theorem stands in a theorem block on a frame of its own, as the paper states it,
  with long technical hypotheses said in a few words (and said to be shortened). Any other result on a main frame is
  said in words or in its simplest true form (a special case, said to be one), with at most one formula readable in
  five seconds. A formula shown is one the paper displays, as the paper writes it, never a chain composed for the
  slide. The full statements, with all their hypotheses, are backup frames, one to a frame. Nothing states more than
  the material proves.
- B8 [style] The idea of the proof. The proof is shown by what would interest the audience: how its key object, by
  the paper's name for it, is related to what the theorem is about, in one or two frames for a talk of up to thirty
  minutes. Its construction, geometry, estimates and technical lemmas stay off the main frames, in words and in
  pictures; a list of techniques is no explanation.
- B9 [style] Pictures. A picture shows what the frame says: drawn as the design specifies, large and labelled, beside
  its text. Most main frames have one; a drawing follows the TikZ skill's rules (sober, exact, positions computed), and
  a figure of the paper appears on one frame only. A picture that shows nothing is left out.
- B10 [style] Built, readable, full. A frame is a picture with two to four short statements, or one statement in a
  block with the statements around it; at most one block, no small type except references, no wall of text, no frame
  of two lonely lines. Slide text is written, not spoken: "we ask", "let us" and "now" are the speaker's. The
  statements are short lines, not bullets: a list is rare, for three or four truly parallel items, on a few frames of
  the talk at most.
- B11 [style] Colour. Colour is rare and never covers a whole formula, a displayed equation or a whole sentence. A key
  term (one to three words) is in the accent colour (`\key`) where it is defined or first used. The one thing that
  must be seen on the frame is alerted (`\alert`): a few words, or one term or symbol inside a formula, at most once
  on a frame.
- B12 [style] Title frame. The title, the speaker, the co-authors, their institutions, the event with its place and
  date, and the logos; what is not known is a visible placeholder in square brackets, never invented.
- B13 [style] References. Cited on the frame that uses them, in small print and short: "[1] First author et al.,
  year". The works are numbered in the order the talk first cites them, whatever their numbers in the paper. At most
  two to a frame, none on the opening frames.
- B14 [reader] Length. One frame for every two minutes (about ten for twenty minutes, fifteen for thirty), backup
  frames not counted.
- B15 [reader] No outline. No outline or plan frame: at the start of a talk a list of its parts tells the audience
  nothing, and the first two minutes belong to the opening.
- B16 [style] Shown again. A frame that uses an earlier result, definition, formula or picture shows it again,
  shortened if it can be; it never sends the audience back ("as on slide 4", "by Theorem 2", "by (3)").
- B17 [style] Names, not numbers. A result is called by a name that says what it does ("the comparison theorem", "the
  main estimate"), or by its authors and year when it is someone else's; never by a number. Its block carries that
  name: `\begin{theorem}[Main estimate]`.
- B18 [style] One symbol, one meaning. A letter stands for one thing in the whole talk. Two symbols that are said
  alike (φ and Φ, k and K) never stand on one frame for different things: one of them is called by its name in words.
- B19 [style] Whole frames. A frame appears whole: no `\pause` and no uncovering line by line, which leaves the last
  line on the screen for a few seconds. A frame too full to be shown at once is shortened, not split.
- B20 [reader] Room to stop early. The conclusion needs none of the frames before it: the speaker can jump to it from
  any frame when time runs out.
- B21 [reader] Conclusion. The last main frame, headed Conclusion, gives the one message and the reference of the
  presented paper (authors, title, identifier, year), which the opening frames do not cite; it stays on the screen
  during the questions. There is no frame on what the result does not cover, and never a frame of "Questions?",
  "Thank you" or references; the last frames bring in no new word or notation.
- B22 [reader] Only the paper. Every notion, name, claim and interpretation in the talk is the paper's own. A concept,
  an analogy presented as mathematics or a reading of a formula that the paper does not contain is left out, even
  when it seems true.
- B23 [style] Plain wording. Slide text says things plainly, in the words of the field. Between words and phrases:
  no arrow or implication sign (→, ⇒, $\Rightarrow$), no em dash, no semicolon, no "•" or "|": a sentence, a colon
  or a new line instead (arrows inside a formula are mathematics and stay). No "not X but Y" or "it is not just X,
  it is Y". No slogan and no empty label ("Key insight", "The big picture", "A new perspective"), no inflated word
  where a plain one exists ("unlock", "landscape", "crucial", "powerful", "seamless", "holistic"). No list of three
  made for the rhythm: the items the frame needs, however many.
