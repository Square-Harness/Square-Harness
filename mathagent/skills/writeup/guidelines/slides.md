# Style guidelines: slides

A talk given with a Beamer presentation; a frame is one slide. A talk is spoken to listeners who cannot go back a
page: it is not the paper read aloud, in its order, shortened, and it is not a list of results. The slides are what
the audience looks at while the speaker talks: they are not the speaker's text.

- B1 [reader] Opening. The first frame after the title is the opening, a frame of its own before the setting. The
  first frames start from something the audience already knows (a classical result, a
  familiar phenomenon or a concrete situation, as the paper's own abstract and introduction give it) and lead to the
  one question the talk answers, asked as a question, before any notation. They give the paper's own reason why its
  setting matters (its generality, its dimension, its regime), and say in a line each what was known and what was
  missing.
- B2 [reader] Message. The talk has one message, a sentence in the paper's own terms that the audience leaves with:
  the answer to the opening question. Every frame is there to make it understood and believed; what does not serve
  it is left out or kept as a backup frame.
- B3 [reader] Story. One story built around the main result, not the paper's whole story in its order: the opening
  and its question, the setting (one frame), the main concepts, the main theorem (early, right after the concepts),
  its explanation, the idea of the proof, the conclusion. Each step follows from the one before ("but",
  "therefore"), never by "and then": a frame is there because the one before it needs it, and the titles of the
  frames, read alone in their order, tell the story.
- B4 [style] Concepts. The few main concepts keep the paper's own names, used from their first frame on: a metaphor
  may explain a concept, never replace it. Each is brought in by the need it answers (what could not be said or
  computed without it) and then defined, precisely, in words, with its defining formula or property where it helps,
  and a picture: a frame that only defines is a glossary entry. The talk keeps only the concepts and symbols that the
  statement of the theorem uses. A symbol that would appear on one frame only is said in words, and no
  word is used before the frame that defines it. Every other technical word stays out.
- B5 [style] Headline. The title of a frame says what the frame is about, in at most eight words. A frame that
  defines, sets up or shows something is titled by the name of its subject ("Quasi-stationary distributions"); a
  frame that establishes a result or a finding states it ("Doubling the hole changes nothing in dimension two"), or
  asks the question it answers. A finding in a title is one the audience did not know before the frame, never
  something evident ("The exit time grows as the holes shrink"). Never an order to the audience ("Consider...",
  "Look at..."), never a "From X to Y" or "Two questions about..." frame, never the name of a section of the paper
  or a title that could head one of its preliminaries, never a word about the talk itself ("The message", "Keep this
  one sentence"), and no final full stop; only the last frame is headed Conclusion.
- B6 [style] Links. Most links from one frame to the next are said by the speaker, not written. On the few frames
  where the story turns (two to four in a talk), the slide shows the turn: the frame ends on the question the next
  one answers, or on the consequence the next one uses, in one short line (which may start with $\Rightarrow$).
  Never such a line at the end of every frame, and never an arrow left hanging at the end of a line.
- B7 [style] Statements. The main theorem stands in a theorem block on a frame of its own, as the paper states it,
  with long technical hypotheses said in a few words (and said to be shortened). Any other
  result on a main frame is said in words or in its simplest true form (a special case, said to be one), with at
  most one formula readable in five seconds. A formula shown is one the paper displays, as the paper writes it, or
  its special case, never a chain composed for the slide. The full statements, with all their hypotheses, are backup
  frames, one to a frame. Nothing states more than the material proves.
- B8 [style] The idea of the proof. The proof is shown by what would interest the audience: the observation or
  heuristic that makes its key object the natural thing to try, when the paper gives one (what a picture or a simple
  case shows), then how that object, by the paper's name for it, is related to what the theorem is about, in one or
  two frames for a talk of up to thirty minutes. Its construction, geometry, estimates and technical lemmas stay off
  the main frames, in words and in pictures; a list of techniques is no explanation.
- B9 [style] Pictures. A picture shows what words cannot: the geometry of the setting, the shape of a function, a
  comparison that surprises. Most main frames have one, but none is drawn to fill a frame: a frame whose point is a
  formula, a statement or a few numbers needs no drawing. A picture is large (it fills its column or the width of
  the frame) and drawn as the design specifies, by the TikZ skill's rules (sober, exact, positions computed); its
  labels touch neither each other nor the lines, each thing is labelled once, and its labels are the words and
  symbols of the frame's text. A plot is the graph of the function it is labelled with, or it is not drawn. The
  picture of the setting may come back on a later frame, the same drawing with what that frame adds marked on it;
  any other figure of the paper appears on one frame only.
- B10 [style] Built for its content. Each frame has one point, set apart so that it is seen first (a tinted box, bold
  or `\alert`), and at most three short lines that support it: fragments and short statements, not a paragraph and not
  the speaker's sentences ("we ask", "let us" and "now" are the speaker's). The form of the text follows what it
  says: a bold lead-in for a setting or a goal, a consequence after "so" or $\Rightarrow$, a question asked as a
  question, a list for three or four truly parallel items (on a few frames of the talk at most). The layout is chosen
  for what the frame holds: a large picture with a line or two, a picture beside the text, a formula alone and large
  with what it means under it, the theorem and one line that reads it, two pictures compared, a small table. No
  single form or layout is repeated on every frame. At most one block, whose title is a name in words
  (never a symbol alone, never empty), no small type except references, no wall of text.
- B11 [style] Colour. Colour carries meaning, the same through the whole talk. A key term (one to three words) is in
  the accent colour (`\key`) where it is defined or first used. The point of a frame, what the audience must remember from it, is alerted
  (`\alert`): a few words, one short line, or one term or symbol inside a formula (the exponent that changes, the constant that matters), once on a
  frame. An object drawn in a colour in a picture may keep that colour where the text or a formula names it. Colour
  never covers a whole formula, a displayed equation or more than one short line.
- B12 [style] Title frame. The title, the speaker, the co-authors, their institutions, the event with its place and
  date, and the logos; what is not known is a visible placeholder in square brackets, never invented.
- B13 [style] References. Cited on the frame that uses them, in small print and short: "[1] First author et al.,
  year". The works are numbered in the order the talk first cites them, whatever their numbers in the paper. At most
  two to a frame, none on the opening frames. Every reference line at the foot of a frame answers a mark [n] in the
  text of that frame.
- B14 [reader] Length. At most one frame for every two minutes (about ten for twenty minutes, fifteen for thirty),
  backup frames not counted, and fewer when the story needs fewer. No frame is there to reach a number: the setting
  takes one frame, and two frames that say one thing are one frame.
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
  during the questions. With them: two or three short lines that recall what the talk showed, the main picture of
  the talk shown again, and in one line the question the paper itself leaves open. There is no frame on what the result does not cover, and never a frame of "Questions?", "Thank
  you" or references; the last frames bring in no new word or notation.
- B22 [reader] Only the paper. Every notion, name, claim and interpretation in the talk is the paper's own. A concept,
  an analogy presented as mathematics or a reading of a formula that the paper does not contain is left out, even
  when it seems true.
- B23 [style] Plain wording. Slide text says things plainly, in the words of the field. No arrow or implication sign
  (→, ⇒, $\Rightarrow$) between words in the middle of a line or at its end (a line that draws a consequence may
  start with one, B6; arrows inside a formula are mathematics and stay), no em dash, no semicolon, no "•" or "|"
  between phrases: a sentence, a colon or a new line instead. No "not X but Y" or "it is not just X, it is Y". No
  slogan and no empty label ("Key insight", "The big picture", "A new perspective"), no inflated word where a plain
  one exists ("unlock", "landscape", "crucial", "powerful", "seamless", "holistic"). No list of three made for the
  rhythm: the items the frame needs, however many.
- B24 [style] Nothing idle. Every line of a frame says something the audience would miss if it were erased. No line
  repeats in words what the picture, the formula or another line of the frame already shows, and none only announces
  that something depends on, governs or measures something without saying how ("at a rate that depends on the
  dimension"): say how, or cut the line. No main frame is left half empty, and none is padded to look full: its picture or its formula is set
  larger, or it gets the picture that shows its point.
