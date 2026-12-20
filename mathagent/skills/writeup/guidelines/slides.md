# Style guidelines: slides

Evaluate the presentation against the user's plan, intended outcome, audience, duration and occasion.
Use the following as editorial guidance where compatible with that brief.

- B1 [reader] Opening. Establish the topic and give listeners a reason to follow the argument.
- B2 [reader] Message. Make the intended takeaways clear for this audience.
- B3 [reader] Progression. Arrange the material around the purpose of the talk and respect the approved order.
- B4 [style] Concepts. Explain unfamiliar terms and notation before relying on them.
- B5 [style] Headline. Give each frame an informative title, preserving any titles the user supplied.
- B6 [style] Links. Make transitions clear through the order, wording and visuals.
- B7 [style] Statements. Keep each claim faithful to its source. Identify simplifications and special cases.
- B8 [style] Proof. Choose an appropriate depth of argument for the audience, duration and requested focus.
- B9 [style] Pictures. A picture shows what words cannot: the geometry of the setting, the shape of a function, a
  comparison that surprises. Most main frames have one, but none is drawn to fill a frame: a frame whose point is a
  formula, a statement or a few numbers needs no drawing. A picture is large (it fills its column or the width of
  the frame) and drawn as the design specifies, by the TikZ skill's rules (sober, exact, positions computed); its
  labels touch neither each other nor the lines, each thing is labelled once, and its labels are the words and
  symbols of the frame's text. A plot is the graph of the function it is labelled with, or it is not drawn. The
  picture of the setting may come back on a later frame, the same drawing with what that frame adds marked on it;
  any other figure of the paper appears on one frame only.
- B10 [style] Layout. Give the main point visual priority and keep supporting material readable at presentation size.
- B11 [style] Colour. Colour carries meaning, the same through the whole talk. A key term (one to three words) is in
  the accent colour (`\key`) where it is defined or first used. The point of a frame, what the audience must remember from it, is alerted
  (`\alert`): a few words, one short line, or one term or symbol inside a formula (the exponent that changes, the constant that matters), once on a
  frame. An object drawn in a colour in a picture may keep that colour where the text or a formula names it. Colour
  never covers a whole formula, a displayed equation or more than one short line.
- B12 [style] Title frame. The title, the speaker, the co-authors, their institutions, the event with its place and
  date, and the logos; what is not known is a visible placeholder in square brackets, never invented.
- B13 [style] References. Credit results and figures clearly without obstructing the content.
- B14 [reader] Timing. Allow time to explain each frame. Respect explicit timing and frame constraints.
- B15 [reader] Orientation. Help listeners follow the structure when they need it.
- B16 [style] Shown again. A frame that uses an earlier result, definition, formula or picture shows it again,
  shortened if it can be; it never sends the audience back ("as on slide 4", "by Theorem 2", "by (3)").
- B17 [style] Names, not numbers. A result is called by a name that says what it does ("the comparison theorem", "the
  main estimate"), or by its authors and year when it is someone else's; never by a number. Its block carries that
  name: `\begin{theorem}[Main estimate]`.
- B18 [style] One symbol, one meaning. A letter stands for one thing in the whole talk. Two symbols that are said
  alike (φ and Φ, k and K) never stand on one frame for different things: one of them is called by its name in words.
- B19 [style] Legibility. Choose a pace and visual density the audience can follow.
- B20 [reader] Flexibility. Identify optional material where useful for the speaker.
- B21 [reader] Conclusion. End with a clear account of what was established and what remains open where relevant.
- B22 [reader] Only the paper. Every notion, name, claim and interpretation in the talk is the paper's own. A concept,
  an analogy presented as mathematics or a reading of a formula that the paper does not contain is left out, even
  when it seems true.
- B23 [style] Wording. Use precise language. Preserve mathematical symbols when they carry meaning.
- B24 [style] Nothing idle. Every line of a frame says something the audience would miss if it were erased. No line
  repeats in words what the picture, the formula or another line of the frame already shows, and none only announces
  that something depends on, governs or measures something without saying how ("at a rate that depends on the
  dimension"): say how, or cut the line. No main frame is left half empty, and none is padded to look full: its picture or its formula is set
  larger, or it gets the picture that shows its point.
