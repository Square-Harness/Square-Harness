C and C++ are not compiled or run in this harness: never present an output or a timing as obtained, and do not say
the code compiles; say it was read, not compiled, and give the command the user can run.

Arithmetic and floating point
1. Integer division truncates toward zero (`1/2` is 0, `n/2*h` loses the fraction): convert an operand to floating
   point before dividing.
2. Signed integer overflow is undefined behaviour (index products such as `n*n*n` in `int` for large grids): use a
   wider type (`std::size_t`, `long long`).
3. Reading an uninitialised local variable is undefined behaviour: initialise sums, counters and arrays.
4. An unsuffixed literal such as `0.1` is `double`, `0.1f` is `float`; in a mixed expression the `float` is converted
   to `double`, but storing the result in a `float`, or accumulating in a `float`, loses precision: accumulate sums
   in `double` (or wider).
5. Do not compare floating-point values with `==`: test `fabs(a - b) <= atol + rtol * fmax(fabs(a), fabs(b))`, with
   tolerances chosen for the problem.
6. `-ffast-math` assumes there is no NaN or infinity (so NaN checks can be optimised away) and lets the compiler
   reassociate, which destroys compensated (Kahan) summation: do not use it for code that relies on either.
7. Floating-point addition is not associative: rewriting `(a + b) + c` as `a + (b + c)` changes results.
8. Do not use a floating-point variable as a loop counter: loop on an integer `i` and compute `x = x0 + i*h`.
9. In C, `abs` takes an `int`: `abs(x)` on a `double` truncates `x` (compilers only warn): use `fabs`. In C++,
   include `<cmath>` and call `std::abs`.
10. Loop over the storage order: the last index fastest for C arrays (row-major), the first for Eigen matrices
    (column-major by default).
11. BLAS and LAPACK (Fortran interface) expect column-major matrices, and a C array is row-major: pass the transpose,
    or call LAPACKE with `LAPACK_ROW_MAJOR` (the same layout for every array argument).

Random numbers and threads
12. `rand()` has one global state shared by all threads and is a poor generator: use `<random>` engines.
13. A `<random>` engine (or distribution) shared between threads is a data race: give each thread its own engine,
    with distinct seeds or streams; the same seed in every thread or MPI rank gives correlated samples.

Eigen
14. Do not store an Eigen expression in `auto` (`auto C = A*B;`): it keeps references, is re-evaluated at each use
    and can dangle; use the matrix type or `.eval()`.
15. Aliasing: `m = m.transpose();` and overlapping block assignments give wrong results; use `transposeInPlace()`
    or `.eval()`. `noalias()` on a product whose result appears on the right-hand side is wrong.
16. `Matrix::Random()` and `setRandom()` call `std::rand()`: not thread-safe and not seedable per thread.

OpenMP and MPI
17. Variables declared outside a parallel region are shared: a temporary or counter declared outside the loop is a
    data race; declare it inside the loop or make it `private`.
18. Accumulate with `reduction(+:sum)`, not `sum += ...` on a shared variable; `atomic` protects only the next
    statement.
19. `private` copies start uninitialised; use `firstprivate` to copy the value in.
20. A reduction combines values in an unspecified order: results differ in the last bits between runs and thread
    counts, so compare with a tolerance, not bitwise; when bitwise reproducibility is required, use a fixed
    summation order or a reproducible summation (ReproBLAS).
21. Every MPI rank must call the same collectives in the same order: an early return or exception on one rank
    deadlocks the others.

## Sources

Checked on 2026-12-09 in the files at the commits given; every rule is a paraphrase, no line is copied. Research
notes: `.local/code-skills/etat-de-l-art/regles-langages-cpp-freefem.md`. No agent skill found for Eigen, and none
for numerical C/C++ beyond generic style guides; the sources are mostly primary documentation.

Licences: SEI CERT C/C++ (github.com/cmu-sei/secure-coding-standards @ 73a0dc3, text CC BY 4.0); cppreference
(CC-BY-SA 3.0 / GFDL, fetched 2026-12-09); GCC manual "Optimize Options" (GFDL 1.3); D. Goldberg, "What every computer
scientist should know about floating-point arithmetic", 1991 (© ACM, cited only); Eigen doc (gitlab.com/libeigen/eigen
@ 498ea5e, master, MPL-2.0; not checked against the 3.4 release); OpenMP 5.2 specification §5.5.6 (openmp.org);
OpenMP/Examples @ c9c9483 (BSD-style); LLNL/hpc-tutorials @ 7f3e199 (MIT); FEniCS/dolfinx AGENTS.md @ e490009
(LGPL-3.0); e-eight/scicomp-skills @ 2401c9f (MIT); LAPACKE user guide (netlib.org/lapack/lapacke.html, fetched
2026-12-09, BSD-style LAPACK licence).

Scientific references (metadata checked on Crossref or the publisher's page, 2026-12-09):
- D. Goldberg, 1991, "What Every Computer Scientist Should Know About Floating-Point Arithmetic", ACM Computing
  Surveys 23(1):5-48, doi:10.1145/103162.103163.
- J. Demmel, W. Ahrens, H. D. Nguyen, 2016, "Efficient Reproducible Floating Point Summation and BLAS", technical
  report UCB/EECS-2016-121, UC Berkeley (abstract read on the EECS page).

- Opening paragraph: idea from machine-made/fortran-lsp, skill `fortran` @ 5d96e9fd (MIT), "never claim it compiles
  without compiling"; rewritten.
- 1: cppreference language/operator_arithmetic ("truncated towards zero"); CERT FLP06-C
  (`4.sei-cert-c-coding-standard/08.recommendations/10.floating-point-flp/8.flp06-c.md:14-16`).
- 2: cppreference operator_arithmetic; CERT INT32-C (`.../03.rules/12.integers-int/4.int32-c.md:15`).
- 3: cppreference language/default_initialization; CERT EXP53-CPP
  (`5.sei-cert-cpp-coding-standard/3.rules/07.expressions-exp/05.exp53-cpp.md:11`), EXP33-C.
- 4: cppreference language/floating_literal; cppreference c/language/conversion, "Usual arithmetic conversions" (if
  one operand is `double`, the other is converted to `double`); Goldberg, section "Optimizers" (accumulate in higher
  precision). Rewritten 2026-12-09: the earlier wording ("mixing them silently lowers precision") was wrong, since
  the mixed expression is computed in `double`.
- 5: CERT FLP00-C (`.../08.recommendations/10.floating-point-flp/2.flp00-c.md:49-99`). The written test (sum of an
  absolute and a relative tolerance) is **our formulation**, not a line of the source; `fabs` and `fmax` are from
  `<math.h>`.
- 6: GCC manual, `-ffast-math` enables `-ffinite-math-only` (assume no NaNs or infinities) and `-fassociative-math`
  ("cannot be used on code that relies on rounding behavior"); Goldberg, discussion after Theorem 8 (an optimizer
  turns Kahan's correction into 0). "NaN checks can be optimised away" is a consequence of `-ffinite-math-only`,
  not a sentence of the manual.
- 7: CERT FLP01-C (`.../10.floating-point-flp/3.flp01-c.md:10-16`).
- 8: CERT FLP30-C (`.../03.rules/10.floating-point-flp/2.flp30-c.md:13`). The integer-counter form is the remedy
  given there.
- 9: cppreference c/numeric/math/abs (`int abs(int n)` in `<stdlib.h>`), c/numeric/math/fabs,
  cpp/numeric/math/fabs (`std::abs` overloads for `float`, `double`, `long double` in `<cmath>`). Executed:
  `double x = -2.7; abs(x)` in a C file, `gcc -std=c11` with Apple clang 21.0.0: compiles with a `-Wabsolute-value`
  warning, prints `2`.
- 10: Eigen `doc/StorageOrders.dox:77-83` (column-major default, traversal order). Row-major layout of C arrays:
  language definition; **no pitfall page found**.
- 11: LAPACKE user guide, section "Array Arguments" (an extra `matrix_layout` argument, `LAPACK_ROW_MAJOR` or
  `LAPACK_COL_MAJOR`; all array inputs of a routine must use the same ordering). Column-major storage of the Fortran
  routines: only implied by the guide (row-major "may require more memory and time" because the routine has to
  transpose); it follows from Fortran's array storage order, **no page states the pitfall**.
- 12: CERT CON33-C (`.../03.rules/05.concurrency-con/05.con33-c.md:14,20`); CERT MSC50-CPP
  (`5.sei-cert-cpp-coding-standard/3.rules/11.miscellaneous-msc/6.msc50-cpp.md`). Left out: CERT MSC51-CPP (seed
  from `random_device`), a security rule that conflicts with reproducibility.
- 13: **no source states it outright**: derived from the C++ standard, [res.on.data.races] (non-const member such as
  `operator()`) with [intro.races] (a data race is undefined behaviour). Correlated seeds: e-eight/scicomp-skills
  `skills/numerics-review/SKILL.md:57-62`.
- 14: Eigen `doc/Pitfalls.dox:31-79`.
- 15: Eigen `doc/TopicAliasing.dox:5-10, 27-47, 130-151, 154-234`.
- 16: Eigen `doc/TopicMultithreading.dox:82-98` (master).
- 17: LLNL/hpc-tutorials `openmp/data_scope.md:13`, `openmp/exercise3.md:93-95`.
- 18: OpenMP/Examples `synchronization/atomic.tex:10-19`, `data_environment/reduction.tex:52-63`.
- 19: LLNL/hpc-tutorials `openmp/private_clause.md:30`.
- 20: OpenMP 5.2 §5.5.6 ("the order in which values are combined [is] unspecified … bitwise-identical results are not
  guaranteed"); Demmel, Ahrens, Nguyen 2016 (dynamic scheduling and non-associativity make sums irreproducible; a
  reproducible summation and the ReproBLAS library). Not reused: LLNL `reduction_clause.md` saying reduction lists
  cannot be arrays (outdated).
- 21: FEniCS/dolfinx `AGENTS.md:214-223`; e-eight/scicomp-skills `skills/numerics-review/SKILL.md:81-84`.
