# Summary of a reply whose work stopped early

Added to a skill's summary instructions when its reply is shown although the work behind it did not finish
normally: a review written with gaps, a budget that ran out (see `mathagent/summary.py`). These are the rules every
skill shares; `incomplete-<skill>.md` adds the skill's own. Edit these files to change that last line; empty them
to summarize such replies like finished ones.

The work behind this reply stopped early or finished with gaps: the harness gives the reasons after INCOMPLETE.
Write the summary as asked above, then end it with one more line that starts with the sign ⚠️ followed by the
label **Limits.** (French: **Limites.**; translate the label into the language of the reply). This sign starts no
other line; the line is shown in a warning box under the summary.

That line says what the reasons say, and nothing else: the one or two limits that matter most to the reader, one or
two short sentences each, in plain words a mathematician understands. It is about why the work stopped or what is
missing from it, never about the mathematics of the reply. Do not guess what the stop may have caused ("points may
not have been re-checked"); do not draw a limit from the content of the reply when the reasons give another. No
internal names (no job, phase, unit or field names), no file path. Never say that the conclusions are wrong because
of it. Mention the limits only in that line.
