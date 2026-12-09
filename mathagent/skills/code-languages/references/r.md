R is not run in this harness: never present an output, a number or a plot of R code as obtained; say the code was
read, not run, and give the check the user can run.

Missing values and types
1. `mean`, `sum`, `sd`, `var`, `min`, `max` return NA when any value is NA (`na.rm = FALSE` by default); `x == NA`
   is NA: use `is.na(x)`.
2. `lm` and `glm` drop incomplete rows silently (`na.action = na.omit`): compare `nobs(fit)` with the rows given.
3. A factor converted with `as.numeric(f)` gives the level codes 1, 2, ...: use `as.numeric(as.character(f))` or
   `as.numeric(levels(f))[f]`. Indexing by a factor also uses the codes.
4. Do not compare doubles with `==`: use `isTRUE(all.equal(x, y))` or an explicit tolerance.

Vectors and indexing
5. `1:length(x)` is `c(1, 0)` for an empty `x`: use `seq_along(x)` or `seq_len(n)`.
6. `sample(x)` with a single number `x >= 1` samples `1:x`: use `x[sample.int(length(x))]`.
7. Arithmetic recycles the shorter vector, with a warning only when the lengths are not multiples.
8. `m[i, ]` with one index returns a vector, not a one-row matrix: add `drop = FALSE` when the shape matters.
9. `df$name` matches a prefix of a column name; `[["name"]]` is exact.
10. `T` and `F` are ordinary variables that code can overwrite: write `TRUE` and `FALSE`.
11. `apply` on a data frame first converts it with `as.matrix`: one non-numeric column turns every value into text;
    select the numeric columns first, or loop over the columns with `vapply`.
12. `ifelse` keeps the attributes of `test`, not those of `yes` and `no`: Dates come back as numbers and factors as
    codes; use `dplyr::if_else` (keeps the type) or assign by index.

Models
13. `glm` without `family` fits a Gaussian model (least squares): logistic regression needs `family = binomial`.
14. A binomial response given as proportions needs `weights` = number of trials, or `cbind(successes, failures)`.
15. `predict` on a glm returns the linear predictor (log-odds for logistic); probabilities need `type = "response"`.
16. `confint` on a glm profiles the likelihood; `confint.default` gives Wald intervals; on an lm, t intervals.
17. `anova(fit)` gives sequential (type I) sums of squares: in an unbalanced design they depend on the order of terms.
18. Factor coefficients are contrasts against the first level (treatment contrasts) unless contrasts are set.
19. `poly(x, k)` builds orthogonal polynomials by default: its coefficients are not those of `x`, `x^2`, ...; use
    `raw = TRUE` when the coefficients are to be read.

dplyr, ggplot2, reading data, data.table
20. [since dplyr v1.0.0] `summarise` on data grouped by several variables keeps the result grouped (drops only the last level) unless
    `.groups` is given.
21. A join repeats a row of `x` for every match in `y` (dplyr warns only for many-to-many [since dplyr v1.1.1]: set `relationship`), and
    NA keys match each other by default (`na_matches = "na"`). `merge` joins on every shared column name by default.
22. `filter` drops the rows where the condition is NA.
23. A constant inside `aes()` is mapped to a scale, not set: put fixed colours and sizes outside `aes()`.
24. `xlim`, `ylim` and scale `limits` remove the data outside them, so statistics (smooths, boxplots) change: zoom
    with `coord_cartesian`.
25. `read.csv` treats only the string "NA" as missing (`na.strings`); other codes turn a numeric column into text.
    readr guesses column types from the first rows: give `col_types` and check `problems()`.
26. data.table `:=` modifies the table in place, also a table passed to a function: `copy()` it first.

## Sources

Checked on 2026-12-09 by reading the files at the commits given (R help pages: wch/r-source mirror @ 2cd670e,
GPL-2/3; dplyr @ 819c99f, MIT; ggplot2 @ 58993d8, MIT; readr @ 238ea87, MIT; data.table @ 4b1c213, MPL-2.0). Every
rule is a paraphrase; no line is copied. Research notes: `.local/code-skills/etat-de-l-art/regles-langages-r.md`.
No agent skill for R covers statistical correctness: Posit's skills and prompts (posit-dev/skills @ da510d6, btw,
ellmer, chores, gander, ensure) cover packages, tests and style only.

- Opening paragraph (not run): idea from machine-made/fortran-lsp, skill `fortran` @ 5d96e9fd (MIT), "never claim
  it compiles without compiling"; rewritten for this harness.
- 1: base/man/sum.Rd:14, base/man/mean.Rd:11 (`na.rm = FALSE`); The R Inferno (P. Burns, 2011) §8.1.4; Advanced R
  2e §4.2.1.
- 2: stats/man/lm.Rd:51-52 ("factory-fresh default is na.omit"). No agent skill states it.
- 3: R FAQ §7.10; The R Inferno §8.2.1, §8.2.6.
- 4: R FAQ §7.31; base/man/Comparison.Rd:100-103.
- 5: base/man/seq.Rd:52-54; Advanced R 2e §5.3.1; also iremaydas/base-r-skill @ 061f27e SKILL.md:325 (MIT).
- 6: base/man/sample.Rd:36-40.
- 7: base/man/Arithmetic.Rd:49-52.
- 8: R FAQ §7.5; Advanced R 2e §4.2.5.
- 9: base/man/Extract.Rd:83-88; Advanced R 2e §4.3.2.
- 10: base/man/logical.Rd (details); data.table vignettes/datatable-faq.Rmd:467-500.
- 11: base/man/apply.Rd:32-34 (an object with a `dim` such as a data frame is coerced with `as.matrix`). The
  `vapply` alternative is ours.
- 12: base/man/ifelse.Rd:31-36 (the result has the attributes of `test`), :76-82 (example: "ifelse() strips
  attributes ... important when working with Dates and factors"); dplyr R/if-else.R:31-32, :48 (`if_else` keeps
  the common type of `true` and `false`).
- 13: stats/man/glm.Rd:22 (`family = gaussian` in the usage).
- 14: stats/man/glm.Rd:143-145.
- 15: stats/man/predict.glm.Rd:20-27.
- 16: stats/man/confint.Rd:41-56; doc/NEWS.4.Rd:3031-3036 (glm profiling moved from MASS to stats in R 4.4.0).
- 17: R FAQ §7.18.
- 18: stats/man/contrasts.Rd:34-35.
- 19: stats/man/poly.Rd:19-22 (orthogonal polynomials by default), :33 (`raw`).
- 20: dplyr R/summarise.R:44-58; NEWS.md:1115, :1199 (`.groups` added in dplyr 1.0.0).
- 21: dplyr R/join.R:29-49 (many-to-many warning, `relationship`); NEWS.md:311-346 (dplyr 1.1.1: the warning
  is now only for many-to-many, `relationship` added), :141-146 (`na_matches`); R for Data Science 2e
  §19.4.1; `merge`: base `?merge` (argument `by`).
- 22: dplyr R/filter.R:12-15.
- 23: ggplot2 R/docs-layer.R:85-91; ggplot2 book 3e §13.4.2.
- 24: ggplot2 R/scale-.R:54-56, R/limits.R:1-9.
- 25: utils/man/read.table.Rd:21, :124 (`na.strings = "NA"`); readr R/read_delim.R:31-34, :115-116.
- 26: data.table vignettes/datatable-reference-semantics.Rmd:285-330.
- Left out on purpose: iremaydas/base-r-skill modeling.md lines 35, 37, 46, 77 (wrong or doubtful: e.g. line 77
  says `se.fit` stays on the link scale with `type = "response"`, which is false).
