Julia is not run in this harness: never present an output, a timing or a plot of Julia code as obtained; say the
code was read, not run, and give the check the user can run.

Core language
1. `A = B` does not copy an array: later changes through either name show in both; use `copy(B)`.
2. `B += x` builds a new array and rebinds `B` (other names keep the old array); `B .+= x` modifies in place.
3. Indexing starts at 1 and ranges include their end (`1:n` has n elements); the last element is `a[end]`.
4. Arrays are column-major: loop with the first index innermost. Generic code should use `eachindex` and `axes`
   rather than `1:length(a)`.
5. `Int` overflows silently (`2^64 == 0`): use `Int128`, `BigInt` or `Float64` for large values.
6. `/` of two integers returns a float; integer division is `div` or `÷`, which truncate toward zero (floor
   division is `fld`). Indexing with a float is an error.
7. `exp(A)`, `sqrt(A)`, `A^2` on a matrix are matrix functions; element-wise needs the dot (`exp.(A)`, `A.^2`).
8. `A'` is the conjugate transpose; `transpose(A)` does not conjugate (they differ for complex data).
9. A slice `a[1:5, :]` is a copy (writing to it leaves `a` unchanged); `view` or `@view` gives a view.
10. Arrays made with `undef` or `similar` hold arbitrary values: initialise them (`zeros`, `fill`).
11. `fill(x, n)` with a mutable `x` (`fill(zeros(3), n)`, `fill([], n)`) puts the same object in every slot:
    changing one changes all; build them with a comprehension `[zeros(3) for _ in 1:n]`.
12. `x ≈ 0` is the same as `x == 0` (default `atol = 0`): give an `atol` scaled to the problem.
13. `@inbounds` removes bounds checks: a wrong index then reads or writes memory silently.
14. Random numbers: pass an explicit RNG (`Xoshiro(seed)`); a seed reproduces the same stream only for the same
    sequence of calls and Julia minor version: save generated data, or use StableRNGs, when exact values matter.
    Do not share one RNG object between threads or tasks: create one per task, with distinct seeds.
15. Numerical red flags: one-pass variance `sum(x.^2)/n - mean(x)^2`, `1 - cos(x)` and `log(1 + x)` near zero
    (`log1p`), normal equations `(A'A) \ (A'b)` instead of `A \ b`.
16. `missing` propagates through arithmetic (`sum` of data with a `missing` is `missing`): use `skipmissing`.

Libraries
17. Statistics: `std` and `var` divide by n - 1 (`corrected = true`); `quantile` uses the same default definition as
    R and NumPy.
18. DifferentialEquations: default tolerances `abstol = 1e-6`, `reltol = 1e-3` are local, giving about 1-2 correct
    digits; set them for any quantitative claim, and check it by solving again with tolerances 10 to 100 times
    smaller and comparing. Check success with `SciMLBase.successful_retcode(sol)`.
19. [since DifferentialEquations v8, SciMLBase v3] `sol[i]` is linear indexing (a scalar); the state at step i is `sol.u[i]` or
    `sol[:, i]`. In an in-place model `f!(du, u, p, t)`, assign with `du .= ...` or `du[i] = ...`: `du = ...` is lost.
20. Plots.jl `heatmap(x, y, z)` wants `size(z) == (length(y), length(x))` (rows follow y); Makie's
    `heatmap(x, y, z)` wants `length(x) == size(z, 1)` (rows follow x). A square matrix is drawn transposed in one
    of them without any error.
21. Plots.jl: a matrix passed to `plot` gives one series per column.
22. DataFrames: `df.col` and `df[!, :col]` return the column itself (mutating it changes `df`); `df[:, :col]` copies.
23. CSV.jl: only empty fields are `missing` (give `missingstring = "NA"` for other codes); set `decimal` for a
    decimal comma. Without `types`, one stray value turns a numeric column into text: check `eltype` after reading.
    With `types`, a value that fails to parse becomes `missing` with only a warning (`strict = true` to fail).

## Sources

Checked on 2026-12-09 in the files at the commits given; every rule is a paraphrase, no line is copied. All sources
below are MIT. Research notes: `.local/code-skills/etat-de-l-art/regles-langages-julia.md`. Few agent skills cover
Julia numerics; most rules come from the official documentation. No `llms.txt` exists for Makie, Plots, the SciML
docs, DataFrames or CSV (checked: 404).

Commits: JuliaLang/julia @ f5e262f (manual `doc/src/manual/`, Base, stdlib); timholy/claude_config @ 03b3355;
JuliaStats/Statistics.jl @ 59c5fec; SciML/DiffEqDocs.jl @ b64d6b1; JuliaPlots/Plots.jl @ 0dd3079 (licence in
`Plots/LICENSE.md`); MakieOrg/Makie.jl @ b2ab9c3; JuliaData/DataFrames.jl @ f995e95; JuliaData/CSV.jl @ b9d8f5e
(v1.3.0); SciML/SciMLStyle @ f7a2fdd.

- Opening paragraph: idea from machine-made/fortran-lsp, skill `fortran` @ 5d96e9fd (MIT); rewritten.
- 1: manual `noteworthy-differences.md:10-11`.
- 2: `noteworthy-differences.md:235-238`.
- 3: `noteworthy-differences.md:217-222`.
- 4: `noteworthy-differences.md:232-234`; `performance-tips.md:1308` (column-major); timholy/claude_config
  `rules/julia-generic-indexing.md:1-49` (`eachindex`, `axes`).
- 5: `noteworthy-differences.md:248-250`; `faq.md:464-480`.
- 6: `noteworthy-differences.md:309-312`; `base/div.jl:3-11` (`div` truncates by default), `:154-156` (`fld`: largest
  integer less than or equal to `x / y`). The confusion was seen in fuyutarow/dotfiles `writing-julia` (no licence,
  not reused).
- 7: `noteworthy-differences.md:255-258`.
- 8: `noteworthy-differences.md:137-139, 259`.
- 9: `performance-tips.md:1187-1191`.
- 10: SciMLStyle `README.md:427-445`.
- 11: `base/array.jl:484-487, 497-503, 529` (`fill` docstring: every location is `===` to the value; use a
  comprehension for independent inner arrays). Executed with Julia 1.12.6: `v = fill(zeros(2), 3); v[1][1] = 7` gives
  `[[7.0, 0.0], [7.0, 0.0], [7.0, 0.0]]`.
- 12: `base/floatfuncs.jl:192-196` (`isapprox` docstring).
- 13: timholy/claude_config `rules/julia-inbounds.md:1-45`.
- 14: stdlib Random `docs/src/index.md:349-376` (section "Reproducibility"), `:21-23`; timholy/claude_config
  `skills/review-integration/SKILL.md:70` (`rand()` without a passed RNG); `:25-27` (use different RNG objects
  in different threads or tasks; the default RNG is per task since 1.7, thread-safe since 1.3).
- 15: timholy/claude_config `skills/review-integration/SKILL.md:141-152`.
- 16: manual `missing.md:12-20, 308-318`; `noteworthy-differences.md:197-200` (`skipmissing`).
- 17: Statistics.jl `src/Statistics.jl:437-460` (`std`, `corrected = true`), `:1082, 1102` (`quantile`).
- 18: DiffEqDocs `docs/src/basics/faq.md:398-408` (tolerances are local, global accuracy 1-2 digits below
  `reltol`), `:412-423` ("get a more exact solution" with smaller tolerances), `:484` (lower tolerances to show the
  methods converge to the same value); `docs/src/basics/solution.md:178-195` (retcodes). "Divide by 10 to 100 and
  compare" is **our wording** of that check. Not cited: L. F. Shampine, 2005, "Error Estimation and Control for
  ODEs", J. Sci. Comput. 25(1):3-16, doi:10.1007/s10915-004-4629-3 (metadata checked on Crossref, content not read).
- 19: DiffEqDocs `docs/src/basics/solution.md:21-27` (note "As of RecursiveArrayTools v4 / SciMLBase v3 /
  OrdinaryDiffEq v7 / DifferentialEquations v8", re-read 2026-12-09; `getting_started.md:255` still describes the
  old meaning: version-dependent); `docs/src/basics/problem.md:5-11` (in-place form mutates `du`). "`du = ...` is
  lost" is our inference from that page, **not stated in the docs**.
- 20: Plots.jl `PlotsBase/src/utils.jl:243-244` (stated only in an error message); Makie
  `Makie/src/basic_plots.jl:279-296` (heatmap docstring). The transposition when moving between the two: our
  inference from these two texts.
- 21: Plots.jl `docs/src/input_data.md:22-23`.
- 22: DataFrames `docs/src/man/getting_started.md:110-123`, `docs/src/lib/indexing.md:97-100`.
- 23: CSV.jl `docs/src/reading.md:132-145` (missing), `:153-154` (`decimal`), `:256-278, 385` (problems, `strict`),
  `:291-297` (inference widens a column's type when a later value needs it). Executed with CSV 1.3.0, Julia 1.12.6:
  `CSV.File(IOBuffer("a\n1\nx\n"))` gives a text column (`eltype` `DataStrings.DataString`); with `types=Int`, the
  values `[1, missing]` and one warning; with `strict=true`, a `CSV.ParseError`. Rewritten 2026-12-09: the earlier
  wording applied the `missing`-with-warning case to every read.
- No source found (not included): an official statement that `A \ b` should replace `inv(A) * b` (only the
  normal-equations item of rule 15); Float64 literals as a correctness issue.
