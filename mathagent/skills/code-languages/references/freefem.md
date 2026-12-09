FreeFEM is not run in this harness: never present a mesh, an error value or a plot as obtained; say the script was
read, not run, and give what the user can check. When asked whether a solver is right, give a manufactured-solution
test: an exact `u`, the matching `f` and boundary data, the error on 2 or 3 refined meshes, and the expected order.

1. A `macro` ends at the first `//`: end every macro with `//`, and do not put a `//` comment inside its body (use
   `/* */`). `NewMacro ... EndMacro` is documented as untested.
2. `square(n, m)` labels its sides 1 bottom, 2 right, 3 top, 4 left: a condition on the whole boundary needs
   `on(1, 2, 3, 4, ...)`; a missing label leaves a natural (Neumann) condition there. `label=` renumbers the sides.
   In 3D, `cube` (`load "msh3"`) keeps 1 to 4 for the faces y = 0, x = 1, y = 1, x = 0 and adds 5 (z = 0) and 6
   (z = 1): the whole boundary needs `on(1, 2, 3, 4, 5, 6, ...)`.
3. With `border` and `buildmesh`, the domain lies to the left of each oriented border; reverse a border with a
   negative number of points or by reversing its parameter. Border labels must be non-zero.
4. Do not write the bilinear and linear parts in the same integral (`int2d(Th)(u*v - f*v)` is not allowed): use two
   integrals.
5. Sign of the linear form: `problem` and `solve` solve `A u - b = 0`, so the source term is written with a minus
   (`- int2d(Th)(f*v)`); with `varf` and `matrix` the system is `A u = b`, so it takes a plus. Do not flip the sign of
   the value in `on(...)`.
6. `on(...)` imposes Dirichlet conditions by penalisation (`tgv` = 1e30 on the diagonal by default); when a matrix
   and its right-hand side come from `varf`, give them the same `tgv`.
7. `problem` only declares (solve it later by calling its name); `solve` declares and solves at once. List the
   unknowns first, then the test functions, every component of a vector element in order.
8. All the finite element spaces of one problem must have the same periodic conditions: otherwise the result is
   wrong without any message.
9. For a vector finite element function `[ux, uy]`, `ux[]` and `uy[]` are the same array of degrees of freedom.

## Sources

Checked on 2026-12-09 in FreeFem/FreeFem-doc @ 4f1ea80 (LGPL-3.0); every rule is a paraphrase, no line is copied.
Research notes: `.local/code-skills/etat-de-l-art/regles-langages-cpp-freefem.md`. **No agent skill or rule exists
for FreeFEM** except hanafsky/fem-skill (one line on `square` labels, `SKILL.md:207`; no LICENSE file, not reused).

- Opening paragraph: idea from machine-made/fortran-lsp, skill `fortran` @ 5d96e9fd (MIT); rewritten. Manufactured
  solutions: P. J. Roache, 2002, "Code Verification by the Method of Manufactured Solutions", Journal of Fluids
  Engineering 124(1):4-10, doi:10.1115/1.1436090 (metadata and abstract checked on Crossref, 2026-12-09: exact
  solutions built for the purpose, with systematic grid refinement). Limited to "when asked" on purpose: a test for
  every script would be noise.
- 1: `source/references/types.rst:286-298` ("Macro ends with //"), `:313-323` (NewMacro/EndMacro: "In developement -
  Not tested"); FreeFEM forum, community.freefem.org/t/2630, posts 4-5 (a `//` comment inside a macro ends it; use
  `/* */`). The lexer message seen in our corpus ("a macro end with // or EndMacro") comes from the FreeFEM sources.
- 2: `source/documentation/mesh-generation.rst:41-54` (labels shown in a figure), `:1284` (comment "1 bottom, 2 right,
  3 top, 4 left"), `:82-85` (`label=`); `:1607-1626` (`cube`, plugin `msh3`, default labels 1 y = 0, 2 x = 1, 3 y = 1, 4 x = 0,
  5 z = 0, 6 z = 1). Not included: the `Cube` function of the documentation's `Cube.idp` (`:1793-1831`) takes its
  labels from its argument, a different numbering; too rare to be worth a line. The Neumann consequence of a missing label: standard variational formulation,
  **no FreeFEM page states it**.
- 3: `mesh-generation.rst:165` (domain on the left of the oriented boundary), `:193` (labels must be non-zero).
- 4: `source/documentation/finite-element.rst:1610`.
- 5: `source/documentation/composite.rst:231-233`; forum community.freefem.org/t/3248 (keep the `on()` value).
- 6: `finite-element.rst:1576-1602` (tgv = 1e30, b = g·tgv; tgv = -1, -2, -10, -20 elimination variants),
  `:1979-1993`.
- 7: `finite-element.rst:1269-1282, 1407-1414`.
- 8: `finite-element.rst:1416-1422` ("No clean message is given and the result is unpredictable").
- 9: `finite-element.rst:1135`.
- Not included, no source: whether `1/2` is integer division in FreeFEM (the operator page only shows `1. / 2.`,
  `source/references/operators.rst:151-159`).
