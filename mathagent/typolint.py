# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Typos a program can find: the model-free part of the typo check.

A model that reads a paper misses about half of its small slips, and the ones below it misses most often are
the ones a rule finds every time: "the \\cref{alg:x}" (printed "the Algorithm 1"), a display that ends with
\\cdot where a period was meant, a comma before a new sentence, "allows to conclude", "component wise", a word
typed twice, two spellings of one term. Each rule here is meant to be right almost always, so its findings need
no second opinion; what needs judgement (most grammar, every formula) is left to the model.

lint(lines) works on the numbered lines of one source. Findings have the fields of a reading comment
(start_line, end_line, quote, kind, importance, comment, suggestion) plus `rule`, and `lines` when the finding
is a pattern that occurs in several places.

The rules that do not depend on the language (displays, paragraph ends, labels, two spellings of one term, two fonts
for one object) run on every paper; the rules on words are English and run on the lines in English only, so each line
is given its language first (`languages`). No other language has rules on words: its text is read by the models and
by LanguageTool. Spelling is not decided here: `unknown_words` lists the words no
dictionary knows, and a model judges them with the paper in front (typocheck), since a name, a term of the field and
a slip look alike to a dictionary. `engine_text` is the source as a grammar engine reads it (languagetool).
"""

import bisect
from collections import Counter
import re
import shutil
import subprocess
import unicodedata

from . import manuscript, texcheck

DISPLAY_ENVS = ('equation', 'align', 'gather', 'multline', 'eqnarray', 'flalign', 'alignat', 'displaymath')
OPAQUE_ENVS = ('tikzpicture', 'thebibliography', 'filecontents')
LABEL = r'(?<!\\)\\label\s*(?:\[[^\]\n]*\]\s*)?\{([^{}]*)\}'
OTHER_SOURCES = re.compile(r'\\(?:input|include|subfile|(?:sub)?(?:import|inputfrom|includefrom)|externaldocument)\b')
REF_COMMANDS = r'(?:eq|c|C|auto|page|name|v|V)?ref|[cC]refrange|label|cite[a-zA-Z]*\*?|nocite|input|include|' \
               r'includegraphics|bibliography|bibliographystyle|usepackage|url|hypertarget|begin|end|texttt|verb|path|' \
               r'newcommand|renewcommand|providecommand|DeclareMathOperator|color|textcolor|vspace|hspace'
# Commands whose arguments (optional and in braces) are layout or definitions, never prose of the paper.
LAYOUT_COMMANDS = (r'pagestyle|thispagestyle|fancyhead|fancyfoot|fancyhf|[lcr]head|[lcr]foot|setlength|addtolength|'
                   r'setcounter|addtocounter|numberwithin|theoremstyle|linespread|fontsize|rule|definecolor|hypersetup|'
                   r'graphicspath|captionsetup|setstretch|titleformat|titlespacing|lstset|tikzset|pgfplotsset|newgeometry|'
                   r'geometry|setlist|newlist|newcommand|renewcommand|providecommand|DeclareMathOperator|newenvironment|'
                   r'renewenvironment|newtheorem|setbeamertemplate|usetheme|bibliographystyle|crefname|Crefname|'
                   r'fancypagestyle|def|gdef|edef|let')
REPEATS = 3  # from this many identical remarks, one remark lists the places
OPEN, FILL, CLOSE, ARG = '\u27e6', '\u00b7', '\u27e7', '\u2022'  # math is masked as ⟦···⟧, arguments as •••

# Rules whose suggestion is the corrected words (not an instruction such as "Add a period.").
WORD_RULES = {'phrase', 'article', 'doubled-word', 'lowercase-sentence-start', 'capital-in-parenthesis'}

# Printed names of theorem-like environments when the source has no \newtheorem for them.
ENV_KINDS = {'theorem': 'Theorem', 'thm': 'Theorem', 'theo': 'Theorem', 'lemma': 'Lemma', 'lem': 'Lemma',
             'proposition': 'Proposition', 'prop': 'Proposition', 'corollary': 'Corollary', 'cor': 'Corollary',
             'coro': 'Corollary', 'definition': 'Definition', 'defi': 'Definition', 'defn': 'Definition',
             'remark': 'Remark', 'rem': 'Remark', 'rema': 'Remark', 'rmk': 'Remark', 'example': 'Example',
             'algorithm': 'Algorithm', 'figure': 'Figure', 'table': 'Table', 'assumption': 'Assumption',
             'hypothesis': 'Hypothesis', 'conjecture': 'Conjecture', 'claim': 'Claim'}
REF_WORDS = ('Theorem', 'Lemma', 'Proposition', 'Corollary', 'Definition', 'Remark', 'Section', 'Figure', 'Table',
             'Algorithm', 'Appendix', 'Example', 'Assumption', 'Conjecture', 'Claim')
ABBREVIATIONS = {'e', 'g', 'i', 'cf', 'resp', 'etc', 'al', 'vs', 'fig', 'figs', 'eq', 'eqs', 'a', 's', 'w', 'r', 't',
                 'p', 'pp', 'no', 'vol', 'ed', 'eds', 'thm', 'prop', 'sect', 'sec', 'approx', 'const', 'st', 'ch',
                 'th', 'lem', 'cor', 'def', 'rem', 'ex', 'viz', 'ca', 'dr', 'prof', 'mr', 'ms', 'n', 'b', 'd', 'h'}

# The words the typo check accepts as written when the user has not changed them (Personalization, "Typo check:
# words to keep"): terms of mathematics that dictionaries lack. One line per initial letter.
DEFAULT_WORDS = """\
adjoint adjointness affine annuli ansatz argmax argmin asymptotics autonomous
bijection bijective bijectivity bilinear boundedness
cadlag cardinality coercive coercivity cofinite cokernel colimit commutator compactness conormal convexity coprime countably covariance cumulant
definedness diffeomorphic diffeomorphism discretization discretisation disjointness
eigen eigencouple eigenfunction eigenfunctions eigengap eigenmode eigenpair eigenspace eigenvalue eigenvalues eigenvector eigenvectors embeddings entropic equicontinuous ergodic ergodicity extrema
foci functor functorial
generically geodesic geodesics
holomorphic homeomorphism homogenization homotopy hyperball hyperbolic hypercube hyperplane hypersurface hypoelliptic hypoellipticity
infimum injective injectivity integrability integrable integrand integrands invertibility invertible isometry isomorphism isotropic
laplacian lemmata lipschitz loci
maxima measurability minima moduli mesoscopic metastability metastable metastabilities monotonicity multiindex
nondegenerate nonnegative nonlinear nonlocal nontrivial nonzero numerics
orthonormal
parametrisation parametrization parametrix pointwise polytope positivity posteriori precompact priori prefactor preimage pseudocode pushforward
quasimode quasimodes
radii resolvent rescaled rescaling
scalings semiclassical semidefinite semigroup semigroups semilinear sesquilinear smoothness sobolev solvability stochastically subadditive subcritical subdomain subharmonic sublinear submanifold submartingale subsequence subsingular subsolution supremum surjective surjectivity symplectic
tensorial timestep topologies tori
unsummed
variational
wavelet wellposedness
"""

# Languages: babel and polyglossia names, display names, and the short words that tell a language when the source
# declares none.
BABEL = {'english': 'en', 'american': 'en', 'usenglish': 'en', 'british': 'en', 'ukenglish': 'en', 'canadian': 'en',
         'australian': 'en', 'newzealand': 'en', 'french': 'fr', 'francais': 'fr', 'frenchb': 'fr', 'acadian': 'fr',
         'canadien': 'fr', 'german': 'de', 'ngerman': 'de', 'austrian': 'de', 'naustrian': 'de', 'swissgerman': 'de',
         'nswissgerman': 'de', 'spanish': 'es', 'italian': 'it', 'portuguese': 'pt', 'portuges': 'pt', 'brazilian': 'pt',
         'brazil': 'pt', 'dutch': 'nl', 'polish': 'pl', 'russian': 'ru', 'ukrainian': 'uk', 'catalan': 'ca',
         'swedish': 'sv', 'danish': 'da', 'greek': 'el', 'romanian': 'ro', 'slovak': 'sk', 'slovene': 'sl',
         'slovenian': 'sl', 'galician': 'gl', 'irish': 'ga', 'esperanto': 'eo', 'persian': 'fa', 'breton': 'br',
         'asturian': 'ast', 'belarusian': 'be', 'japanese': 'ja', 'chinese': 'zh', 'arabic': 'ar', 'tamil': 'ta',
         'czech': 'cs', 'finnish': 'fi', 'magyar': 'hu', 'hungarian': 'hu', 'turkish': 'tr', 'norsk': 'nb',
         'norwegian': 'nb', 'nynorsk': 'nn', 'croatian': 'hr', 'serbian': 'sr', 'latin': 'la', 'lithuanian': 'lt',
         'latvian': 'lv', 'estonian': 'et', 'bulgarian': 'bg', 'hebrew': 'he', 'icelandic': 'is', 'welsh': 'cy',
         'basque': 'eu', 'korean': 'ko', 'vietnamese': 'vi', 'indonesian': 'id', 'hindi': 'hi', 'thai': 'th'}
LANGUAGE_NAMES = {'en': 'English', 'fr': 'French', 'de': 'German', 'es': 'Spanish', 'it': 'Italian', 'pt': 'Portuguese',
                  'nl': 'Dutch', 'pl': 'Polish', 'ru': 'Russian', 'uk': 'Ukrainian', 'ca': 'Catalan', 'sv': 'Swedish',
                  'da': 'Danish', 'el': 'Greek', 'ro': 'Romanian', 'sk': 'Slovak', 'sl': 'Slovenian', 'gl': 'Galician',
                  'ga': 'Irish', 'eo': 'Esperanto', 'fa': 'Persian', 'br': 'Breton', 'ast': 'Asturian',
                  'be': 'Belarusian', 'ja': 'Japanese', 'zh': 'Chinese', 'ar': 'Arabic', 'ta': 'Tamil', 'cs': 'Czech',
                  'fi': 'Finnish', 'hu': 'Hungarian', 'tr': 'Turkish', 'nb': 'Norwegian', 'nn': 'Norwegian', 'hr': 'Croatian',
                  'sr': 'Serbian', 'la': 'Latin', 'lt': 'Lithuanian', 'lv': 'Latvian', 'et': 'Estonian', 'bg': 'Bulgarian',
                  'he': 'Hebrew', 'is': 'Icelandic', 'cy': 'Welsh', 'eu': 'Basque', 'ko': 'Korean', 'vi': 'Vietnamese',
                  'id': 'Indonesian', 'hi': 'Hindi', 'th': 'Thai'}
STOPWORDS = {'en': set('the of and is that we for with this are be by it as an which from'.split()),
             'fr': set('le les des est et une que dans pour nous sur pas par qui du au cette sont'.split()),
             'de': set('der die das und ist nicht mit sich ein eine den dem zu auf für wir'.split()),
             'es': set('el los las del una por para con es como al su sobre entre'.split()),
             'it': set('il gli della che una per con è non sono dei delle nella si'.split()),
             'pt': set('os das dos uma não para com por é como são ao entre'.split()),
             'nl': set('het een van en is dat niet met voor zijn op te wij'.split())}

# -ise / -ize: words that only look like a British spelling.
NOT_BRITISH = re.compile(r'(?:wise|[^aeiou]rise|arise|raise|praise|precise|concise|exercise|promise|premise|'
                         r'comprise|surprise|advise|devise|revise|supervise|improvise|disguise|expertise|franchise|'
                         r'paradise|treatise|noise|poise|demise|incise|excise|despise|otherwise|merchandise|compromise|advertise|'
                         r'surmise|televise|bruise|cruise|guise|chastise)[sd]?$|'
                         r'(?:aris|rais|prais|[^aeiou]ris|^ris|promis|advis|devis|revis|supervis|exercis|compromis|advertis|'
                         r'disguis|nois|pois|despis|bruis|cruis)(?:ing|ed)$')
BRITISH_PAIRS = (('behaviour', 'behavior'), ('neighbour', 'neighbor'), ('colour', 'color'), ('favour', 'favor'),
                 ('centre', 'center'), ('modelling', 'modeling'), ('modelled', 'modeled'), ('labelled', 'labeled'),
                 ('labelling', 'labeling'), ('analyse', 'analyze'), ('analysed', 'analyzed'), ('fulfil', 'fulfill'))

PHRASES = (
    (r'\b(allow|allows|allowing|permit|permits|permitting|enable|enables|enabling)\s+to\s+(?!be\b)([a-z]+)', 'grammar', 'typo',
     '"{0} to {1}" has no object: in English one allows someone to do something.', '{0} us to {1}'),
    (r'\bat\s+the\s+(first|second|leading|lowest|next)\s+order\b', 'grammar', 'typo',
     '"at the {0} order" is not idiomatic.', 'at {0} order'),
    (r'\b(component|point|piece|pair|element|entry|coordinate|term|row|column)\s+wise\b', 'typo', 'typo',
     '"{0} wise" is one word.', '{0}wise'),
    (r'\bnon\s+([a-z]{3,})\b', 'typo', 'typo', '"non" is a prefix, not a word.', 'non-{0}'),
    (r'\b(denote|denotes|denoted|denoting)\s+(\u27e6[^\u27e7]*\u27e7)\s+(the|a|an)\b', 'grammar', 'typo',
     'One denotes an object by a symbol: "by" is missing.', None),
    (r'(?:(?<=[.;:]\s)|(?<=[.;:]\n)|\b(?:then|hence|thus|therefore|so|and)\s+)([Ii]t)\s+exists\s+(a|an|some|\u27e6)', 'grammar', 'typo',
     '"it exists" for "there exists".', None),
    (r'\bthere\s+exists\s+(two|three|four|several|many|infinitely\s+many|finitely\s+many|constants|positive\s+constants)\b',
     'grammar', 'typo', '"there exists" with a plural.', 'there exist {0}'),
    (r'\b(first|second|third|higher|leading|lower|zeroth)\s+order\s+(asymptotic|asymptotics|expansion|expansions|term|terms|'
     r'approximation|correction|corrections|condition|conditions|derivative|derivatives|operator|scheme|method|accuracy|'
     r'differential|elliptic|system|optimality)\b', 'typo', 'typo', 'A compound adjective before a noun takes a hyphen.', '{0}-order {1}'),
    (r'\binformations\b', 'grammar', 'typo', '"information" has no plural.', 'information'),
    (r'\b(depend|depends|depending|depended)\s+of\b', 'grammar', 'typo', 'One depends on something.', '{0} on'),
    (r'\bin\s+function\s+of\b', 'grammar', 'typo', '"in function of" is not English.', 'as a function of'),
    (r'\bthe\s+same\s+(\w+\s+)?than\b', 'grammar', 'typo', '"the same … than" for "the same … as".', None),
    (r'\bsimilar\s+(\w+\s+)?as\b', 'grammar', 'suggestion', '"similar … as" for "similar to".', None),
    (r'\bmore\s+(easier|simpler|larger|smaller|better|higher|lower|faster|weaker|stronger)\b', 'grammar', 'typo',
     'Double comparative.', '{0}'),
    (r'\ban\s+other\b', 'typo', 'typo', '"another" is one word.', 'another'),
    (r'\bin\s+the\s+contrary\b', 'grammar', 'typo', '"in the contrary" for "on the contrary".', 'on the contrary'),
    (r'\b(?:we|us|to)\s+precise\b', 'grammar', 'typo', '"precise" is not a verb.', None),
    (r'\bin\s+a\s+(first|second)\s+time\b', 'grammar', 'typo', '"in a {0} time" is not English.', None),
    (r'\b(LHS|RHS|l\.h\.s\.?|r\.h\.s\.?)(?![\w}])', 'clarity', 'suggestion', 'Abbreviation in running text.',
     lambda m: 'left-hand side' if m.group(1).lower().startswith('l') else 'right-hand side'),
)


def _distance_one(a, b):
    """True when b is a from one insertion, deletion, substitution or transposition."""
    if a == b or abs(len(a) - len(b)) > 1:
        return False
    i = 0
    while i < min(len(a), len(b)) and a[i] == b[i]:
        i += 1
    if len(a) == len(b):
        return a[i + 1:] == b[i + 1:] or (a[i:i + 2] == b[i:i + 2][::-1] and a[i + 2:] == b[i + 2:])
    longer, shorter = (a, b) if len(a) > len(b) else (b, a)
    return longer[i + 1:] == shorter[i:]


class _Source:
    """The source with comments blanked (raw) and with math and non-prose arguments masked (prose): the two
    strings have the length of the original, so an offset in one is an offset in the other."""

    def __init__(self, lines, tex=True):
        text = '\n'.join(manuscript._active_tex(lines, keep_definitions=True) if tex else lines)
        self.tex = tex
        self.starts = [0]
        for line in lines:
            self.starts.append(self.starts[-1] + len(line) + 1)
        if tex:
            # Declarations can describe labels and references without executing them.
            self.definitions = []
            text = texcheck.mask_definitions(text, self.definitions)
            self.original = '\n'.join(lines) if self.definitions else text
        self.raw = text
        prose = list(text)
        self.displays = []

        def blank(a, b, first, fill, last):
            for i in range(a, b):
                if prose[i] != '\n':
                    prose[i] = fill
            if b - a >= 2:
                for i, mark in ((a, first), (b - 1, last)):
                    if prose[i] != '\n':
                        prose[i] = mark

        if tex:
            # Language and theorem declarations still need the active preamble.
            begin = max(0, text.find(r'\begin{document}'))
            self.preamble = text[:begin]
            blank(0, begin, ARG, ARG, ARG)
            self.body = ''.join(prose) if begin else text
            for env in OPAQUE_ENVS:
                for m in re.finditer(r'\\begin\{%s\*?\}.*?\\end\{%s\*?\}' % (env, env), text, re.S):
                    blank(m.start(), m.end(), ARG, ARG, ARG)
        if not tex:
            # Markdown: code, HTML comments, link targets and addresses are not prose.
            for m in re.finditer(r'(?ms)^(`{3,}|~{3,}).*?^\1|<!--.*?-->|`[^`\n]+`|\]\([^)\n]*\)|<?https?://[^\s>)]+>?', text):
                blank(m.start(), m.end(), ARG, ARG, ARG)
        # Markdown manuscripts can also contain delimited formulas and LaTeX references.
        pattern = (r'\\begin\{(%s)(\*?)\}.*?\\end\{\1\2\}|\\\[.*?\\\]|(?<!\\)\$\$.*?(?<!\\)\$\$'
                   % '|'.join(DISPLAY_ENVS))
        for m in re.finditer(pattern, text, re.S):
            if prose[m.start()] not in (ARG, FILL, OPEN):
                blank(m.start(), m.end(), OPEN, FILL, CLOSE)
                self.displays.append((m.start(), m.end()))
        masked = ''.join(prose)
        for m in re.finditer(r'\\\((?:[^\n]|\n(?!\s*\n))*?\\\)|(?<![\\$])\$(?!\$)(?:[^$\n]|\\\$|\n(?!\s*\n))+?(?<!\\)\$', masked):
            if FILL not in m.group() and ARG not in m.group():
                blank(m.start(), m.end(), OPEN, FILL, CLOSE)
        masked = ''.join(prose)
        for m in re.finditer(r'\\(?:%s)\s*(?:\[[^\]\n]*\]\s*)*\{([^{}]*)\}' % REF_COMMANDS, masked):
            blank(m.start(1), m.end(1), ARG, ARG, ARG)
        if tex:
            # The arguments of an environment after its name ({english} of otherlanguage, a tabular's columns), the
            # language of \selectlanguage and \foreignlanguage, and the arguments of layout commands are not prose.
            masked = ''.join(prose)
            for m in re.finditer(r'\\makeatletter\b.*?(?:\\makeatother\b|$)', masked, re.S):  # package internals
                blank(m.start(), m.end(), ARG, ARG, ARG)
            masked = ''.join(prose)
            for m in re.finditer(r'\\(?:%s)\*?((?:\s*\\[a-zA-Z@]+)?(?:\s*#\d)*(?:\s*\[[^\]\n]*\]|\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})+)'
                                 % LAYOUT_COMMANDS, masked):
                blank(m.start(1), m.end(1), ARG, ARG, ARG)
            masked = ''.join(prose)
            for m in re.finditer(r'\\begin\{[^{}\n]*\}((?:\s*\{(?:[^{}\n]|\{[^{}\n]*\})*\})+)|\\(?:selectlanguage|foreignlanguage)\s*(\{[^{}\n]*\})', masked):
                group = 1 if m.group(1) else 2
                blank(m.start(group), m.end(group), ARG, ARG, ARG)
        self.prose = ''.join(prose)

    def line(self, offset):
        return bisect.bisect_right(self.starts, offset)

    def context_start(self, start, end):
        """A prose quote may start just after a formula, never halfway through one."""
        if self.prose[start] in (FILL, CLOSE):
            close = self.prose.find(CLOSE, start, end)
            if start <= close < end - 1:
                return close + 1
        return start

    def finding(self, a, b, kind, importance, comment, suggestion, rule):
        # A rule's replacement is for the full match, including words on the next line.
        first, last = self.line(a), self.line(max(a, b - 1))
        return {'start_line': first, 'end_line': last, 'quote': self.raw[a:b],
                'column': a - self.starts[first - 1] + 1, 'end_column': b - self.starts[last - 1] + 1,
                'kind': kind, 'importance': importance, 'comment': comment, 'suggestion': suggestion or '',
                'rule': rule}


def _phrases(src):
    for pattern, kind, importance, comment, suggestion in PHRASES:
        for m in re.finditer(pattern, src.prose):
            groups = [' '.join(g.split()) for g in m.groups('')]
            fix = suggestion(m) if callable(suggestion) else suggestion.format(*groups) if suggestion else ''
            yield src.finding(m.start(), m.end(), kind, importance, comment.format(*groups), fix, 'phrase')


def _vowel_sound(word):
    w = word.lower()
    if re.match(r'(?:hour|honest|hono|heir)', w):
        return True
    if re.match(r'(?:uni(?!mp|nt|nf|nh|ns|nv|d[^i]|ll|rr)|use|usu|uti|ubi|ura|uro|uto|eu|ewe|one\b|once\b|one-)', w):
        return False
    return w[0] in 'aeiou'


def _articles(src):
    for m in re.finditer(r'\b([Aa]n?)\s+([A-Za-z][a-z]{2,})\b', src.prose):
        article, word = m.group(1), m.group(2)
        if word[0].isupper() or word[0] == 'h' or src.prose[m.end():m.end() + 1] == '.':
            continue  # a name (an Euler scheme), "an historic", an abbreviation read letter by letter
        vowel = _vowel_sound(word)
        if (article.lower() == 'a') == vowel:
            fix = ('an' if vowel else 'a') if article[0].islower() else ('An' if vowel else 'A')
            yield src.finding(m.start(), m.end(), 'grammar', 'typo', f'"{article} {word}": wrong article.',
                              f'{fix} {word}', 'article')


def _doubled(src):
    for m in re.finditer(r'\b([A-Za-z]{2,})\s+\1\b', src.prose):
        if m.group(1).lower() not in {'that', 'had'} and '\n\n' not in m.group():
            yield src.finding(m.start(), m.end(), 'typo', 'typo', f'"{m.group(1)}" is written twice.', m.group(1), 'doubled-word')


LOWER = 'a-zß-öø-ÿœ'


def _spacing(src):
    for m in re.finditer(r'(?<=[\w\u27e7}])[ \t]+([,;.])(?=\s)', src.prose):
        if '&' not in src.raw[src.starts[src.line(m.start()) - 1]:m.start()]:
            start = max(m.start() - 20, src.starts[src.line(m.start()) - 1])
            yield src.finding(src.context_start(start, m.end()), m.end(), 'typo', 'typo',
                              f'Space before "{m.group(1)}".', '', 'space-before-punctuation')
    for m in re.finditer(r'(?<=[a-z0-9,\u27e7}])\s*\((See|Cf\.?)\b', src.prose):
        yield src.finding(m.start(1) - 1, m.end(), 'typo', 'typo', f'"{m.group(1)}" is capitalised in the middle of a sentence.',
                          '(' + m.group(1).lower(), 'capital-in-parenthesis')
    for m in re.finditer(r'\b([A-Za-z]+)([.!?])[ \t]*\n?[ \t]*([a-z]{2,})\b', src.prose):
        if m.group(2) == '.' and (m.group(1).lower() in ABBREVIATIONS or len(m.group(1)) == 1
                                  or src.prose[m.start() - 1:m.start()] == '.'):
            continue
        if m.group(3) in {'e', 'g', 'i', 'cf', 'resp', 'etc'} or src.prose[m.end():m.end() + 1] == '.':
            continue
        yield src.finding(m.start(3), m.end(), 'typo', 'typo', 'A sentence starts with a lowercase letter.',
                          m.group(3).capitalize(), 'lowercase-sentence-start')


_PEEL = re.compile(r'(?:\s+|' + LABEL + r'|\\(?:nonumber|notag|qedhere)\b|\\end\{[a-zA-Z*]+\}|\\right\s*[.)\]|]|\\right\\[a-zA-Z}|]+'
                   r'|\\\]|\$\$|\\,|\\;|\\quad|\\qquad|\\!|~|\\\\(?:\[[^\]]*\])?)')
_THEOREM_END = r'\\end\{|\\begin\{(?!%s|itemize|enumerate|cases|aligned)|\\(?:sub)*section|\\paragraph|\\item\b|\\qed' % '|'.join(DISPLAY_ENVS)


def _display_ends(src):
    """What each display ends with and what follows it: (start, end, tail, offset of the tail, next)."""
    out = []
    for a, b in src.displays:
        body = src.raw[a:b]
        # Find the trailing run in one forward scan. A suffix search for
        # whitespace before a closing command retries from every space.
        start = end = 0
        for match in _PEEL.finditer(body):
            if match.start() != end:
                start = match.start()
            end = match.end()
        if end == len(body):
            body = body[:start]
        after = src.prose[b:b + 400]
        m = re.match(r'(\s*)(?:\\(?:noindent|indent|par|medskip|smallskip|bigskip)\b\s*)*', after)
        rest = after[m.end():]
        if re.match(r'[A-ZÀ-ÖØ-Þ][%s]+\b' % LOWER, rest):
            nxt = 'capital'
        elif re.match(r'[%s]+\b' % LOWER, rest):
            nxt = 'lower'
        elif re.match(_THEOREM_END, rest) or not rest.strip():
            nxt = 'end'
        else:
            nxt = 'other'
        out.append((a, b, body, a + len(body), nxt))
    return out


def _displays(src):
    ends = _display_ends(src)
    punctuated = sum(1 for *_, body, _, _ in ends if body.endswith(('.', ',', ';', ':')))
    habit = len(ends) >= 8 and punctuated >= 0.6 * len(ends)  # the authors punctuate their displays
    for a, b, body, tail, nxt in ends:
        # Quote the payload ending, not a lone opening delimiter.
        opening = body.find('}') + 1 if body.startswith(r'\begin') else 2
        at = max(a + opening, tail - 40, src.raw.rfind('\n', a, tail) + 1)
        if at >= tail:
            continue
        if re.search(r'\\cdot$', body):
            yield src.finding(tail - 5, tail, 'typo', 'typo', 'The display ends with \\cdot, printed as a centred dot: '
                              'a period or a comma was meant.', '.' if nxt in ('capital', 'end') else ',', 'display-cdot')
        elif body.endswith(',') and nxt == 'capital':
            yield src.finding(at, tail, 'typo', 'typo', 'The display ends with a comma but a new sentence follows.',
                              'End the display with a period.', 'display-comma')
        elif body.endswith('.') and not body.endswith(('\\dots.', '...')) and nxt == 'lower':
            word = re.match(r'\s*(?:\\\w+\s*)*([%s]+)' % LOWER, src.prose[b:b + 400]).group(1)
            yield src.finding(at, tail, 'typo', 'typo', f'The display ends with a period but the sentence goes on ("{word} …").',
                              'End the display with a comma, or start the next sentence with a capital.', 'display-period')
        elif habit and nxt in ('capital', 'end') and not body.endswith(('.', ',', ';', ':', '?')):
            yield src.finding(at, tail, 'typo', 'typo', 'The display ends a sentence without a period.',
                              'Add a period.', 'display-no-period')


def _paragraph_ends(src):
    """A paragraph of prose that stops without a period, before a blank line or the start of a proof."""
    for m in re.finditer(r'^([^\n]*(?:[^\W_]|[\u2022\u27e7])\}?)[ \t]*\n(?=[ \t]*\n\s*(\S[^\n]*)|[ \t]*\\begin\{proof\})', src.prose, re.M):
        line, nxt = m.group(1), m.group(2) or '\\begin{proof}'
        stripped = line.strip()
        if (stripped.startswith(('\\', ARG, OPEN, '&')) or len(re.findall(r'[^\W\d_]{2,}', line)) < 6
                or re.match(r'\\begin\{(?:%s)|\\\[|\$\$|[%s]|\\item|%s|%s' % ('|'.join(DISPLAY_ENVS), LOWER, OPEN, ARG), nxt)
                or line.count('{') != line.count('}') or re.search(r'\\(?:caption|title|author|section|subsection|item)\b', line)):
            continue
        # A long terminal formula can occupy the entire quote window. Anchor in the preceding prose.
        end = line.rfind(OPEN) if line.endswith(CLOSE) and OPEN not in line[-60:] else len(line)
        if end <= 0:
            continue
        stop = m.start(1) + end
        start = max(stop - 60, m.start(1) + len(line) - len(line.lstrip()))
        yield src.finding(src.context_start(start, stop), stop, 'typo', 'typo',
                          'The paragraph ends without a period.', 'Add a period.', 'paragraph-no-period')


def _cref_articles(src, kinds):
    for m in re.finditer(r'\b([Tt]he|[Aa]n?)\s+\\[cC]ref\{([^},]*)\}', src.body):
        if src.prose[m.start()] in (ARG, FILL, OPEN):
            continue
        label = m.group(2).strip()
        kind = kinds.get(label)
        if kind == 'Equation' or (kind is None and re.match(r'eqn?\b|eq[:_.]', label)):
            continue
        printed = f'{m.group(1)} {kind} 1' if kind else f'{m.group(1)} Theorem 1'
        yield src.finding(m.start(), m.end(), 'cross_reference', 'typo',
                          f'\\cref prints the name of what it refers to, so this reads "{printed}".',
                          f'Remove "{m.group(1)}".', 'article-before-cref')


def label_kinds(text, extra=''):
    """Printed kind of every \\label of a source: the theorem-like environment or sectioning command it sits in.
    extra is more source (a preamble or style file) where \\newtheorem may be declared."""
    names = dict(ENV_KINDS)
    for m in re.finditer(r'\\newtheorem\*?\{(\w+)\}(?:\[\w+\])?\{([^}]*)\}', extra + '\n' + text):
        names[m.group(1)] = m.group(2).strip()
    kinds, stack, last_heading = {}, [], None
    token = re.compile(r'\\begin\{(\w+)\*?\}|\\end\{(\w+)\*?\}|\\((?:sub)*section|chapter|appendix)\b|' + LABEL)
    appendix = False
    for m in token.finditer(text):
        if m.group(1):
            stack.append((m.group(1), m.start()))
        elif m.group(2):
            while stack and stack.pop()[0] != m.group(2):
                pass
        elif m.group(3):
            appendix = appendix or m.group(3) == 'appendix'
            last_heading = m.end()
        else:
            label = m.group(4).strip()
            env = next((e for e, _ in reversed(stack) if e in names or e in DISPLAY_ENVS), None)
            if env in DISPLAY_ENVS:
                kind = 'Equation'
            elif env:
                kind = names[env]
            elif last_heading is not None and m.start() - last_heading < 300:
                kind = 'Appendix' if appendix else 'Section'
            else:
                kind = None
            kinds.setdefault(label, kind)
    return kinds


_ARGUMENT = re.compile(r'\s*(\\[A-Za-z@]+|\\.|[^\s}\\])')
_OPTION = re.compile(r'\s*\[([^\]]*)\]')
_REFERENCE = re.compile(r'(?<!\\)\\((?:eq|c|C|auto|page)?ref)\*?\s*\{([^{}\\#]*)\}')


def _label_arguments(text, start, count, default, params):
    """Read simple positional arguments only. Leave computed or delimited parameters unresolved."""
    args = {}
    if params and not re.fullmatch(r'\s*(?:#[1-9])*', params):
        return args
    if default is not None:
        option = _OPTION.match(text, start)
        args['#1'] = option[1] if option else default
        if option:
            start = option.end()
    while len(args) < count:
        group = _ARGUMENT.match(text, start)
        if not group:
            break
        if group[1] == '{':
            start = texcheck.argument_end(text, group.start(1))
            if start is None:
                break
            value = text[group.end():start - 1]
        else:
            value, start = group[1], group.end()
        args[f'#{len(args) + 1}'] = value
    return args


def _label_value(key, args, longest):
    """Literal key or known prefix. Stop before repeated parameters could outgrow every reference."""
    value = ''
    for i, part in enumerate(key):
        chunk = args.get(part, part)
        if not value:
            chunk = chunk.lstrip()
        if i == len(key) - 1:
            chunk = chunk.rstrip()
        unknown = re.search(r'[\\#{}]', chunk)
        if unknown:
            return value + chunk[:unknown.start()], True
        if len(value) + len(chunk) > longest:
            return None, False
        value += chunk
    return value, False


def _macro_calls(src, declarations):
    """Follow calls, forwarding whole arguments only. No replacement text is expanded."""
    if not any(r'\label' in body or _REFERENCE.search(body) or OTHER_SOURCES.search(body)
               for _, body, *_ in src.definitions):
        return
    macros = {}
    for index, (name, body, default, params, offset) in enumerate(src.definitions):
        active = '\n'.join(manuscript._active_tex(body.split('\n')))
        count = max((int(n) for n in re.findall(r'#([1-9])', active)), default=0)
        macros.setdefault(name, []).append((index, active, offset, count, default, params))
    pending, visited = [(src.raw, {}), (declarations, {})], set()
    while pending:
        text, parent = pending.pop()
        for call in re.finditer(r'(?<!\\)\\[A-Za-z@]+', text):
            for index, body, offset, count, default, params in macros.get(call[0], ()):
                args = _label_arguments(text, call.end(), count, default, params)
                # Only tokens in the source can be forwarded. Repeated calls and cycles terminate.
                args = {key: parent.get(value, value) for key, value in args.items()}
                state = index, tuple(args.values())
                if state in visited:
                    continue
                visited.add(state)
                pending.append((body, args))
                yield body, offset, args


def _missing_labels(calls, missing):
    """Discard references that an invoked definition might supply."""
    longest = max(map(len, missing))
    for body, uses in calls.items():
        for label in re.findall(LABEL, body):
            key = tuple(filter(None, re.split(r'(#[1-9])', label.strip())))
            for args in uses:
                value, partial = _label_value(key, args, longest)
                if partial:
                    missing = {label for label in missing if not label.startswith(value)}
                else:
                    missing.discard(value)
                if not missing:
                    return missing
    return missing


def _labels(src, kinds, complete, declarations):
    seen = {}
    for m in re.finditer(LABEL, src.body):
        label = m.group(1).strip()
        if not label or re.search(r'[\\#]', label):
            continue
        if label in seen:
            finding = src.finding(m.start(), m.end(), 'cross_reference', 'error',
                                  f'The label "{label}" is defined twice (first on line {seen[label]}): references to it are ambiguous.',
                                  'Rename one of the two labels.', 'duplicate-label')
            finding['first_line'] = seen[label]
            yield finding
        else:
            seen[label] = src.line(m.start())
    passages, calls = {0: src.body}, {}
    for body, offset, args in _macro_calls(src, declarations):
        if offset is not None:
            passages[offset] = body  # Report a literal reference once at the original definition.
        if OTHER_SOURCES.search(body):
            complete = False
        if r'\label' in body:
            calls.setdefault(body, []).append(args)
    referenced, unresolved = set(), []
    for offset, text in passages.items():
        for m in _REFERENCE.finditer(text):
            for key in m[2].split(',') if m[1] in ('cref', 'Cref') else [m[2]]:
                label = key.strip()
                if not label:
                    continue
                referenced.add(label)
                if complete and label not in seen:
                    unresolved.append((label, offset + m.start(), offset + m.end()))
    if unresolved:
        missing = _missing_labels(calls, referenced - seen.keys())
        for label, start, end in unresolved:
            if label in missing:
                finding = src.finding(start, end, 'cross_reference', 'error',
                                      f'No matching \\label was found for "{label}" in the checked source.', '', 'undefined-reference')
                finding['quote'] = src.original[start:end]
                yield finding
    for x, y in src.displays:  # a label on a display without a number: its reference prints another number, or "??"
        body = src.raw[x:y]
        head = re.match(r'\\begin\{(\w+)(\*?)\}', body)
        if (head is None or head.group(2) or head.group(1) == 'displaymath') and '\\tag' not in body:
            for m in re.finditer(LABEL, body):
                if m.group(1).strip() in referenced:
                    yield src.finding(x + m.start(), x + m.end(), 'cross_reference', 'error',
                                      f'The label "{m.group(1).strip()}" is on a display without a number, and it is referenced: '
                                      'the reference does not print this display\'s number.',
                                      'Number the display (for instance equation instead of equation*), or give it a \\tag.',
                                      'label-unnumbered')
    for m in re.finditer(r'\b(%s)s?[~ ]+\\ref\{([^},]*)\}' % '|'.join(REF_WORDS), src.body):
        word, kind = m.group(1), kinds.get(m.group(2).strip())
        if kind and kind in REF_WORDS and kind != word and {kind, word} != {'Section', 'Appendix'}:
            yield src.finding(m.start(), m.end(), 'cross_reference', 'error',
                              f'This reference is called a {word}, but the label is on a {kind}.',
                              m.group().replace(word, kind, 1), 'reference-kind')


def _places(src, offsets):
    locations = []
    for o in offsets:
        line = src.line(o)
        locations.append([line, o - src.starts[line - 1] + 1])
    lines = sorted({line for line, _ in locations})
    places = {'lines': lines}
    if len(locations) > 1:
        places.update(times=len(locations), locations=locations)
    return places


def _pattern(src, offsets, minority, majority, comment, kind='typo'):
    finding = src.finding(offsets[0], offsets[0] + len(minority), kind, 'suggestion',
                          comment + f' "{minority}".', majority, 'variant')
    finding.update(_places(src, offsets), replacement=True)
    return finding


def _variants(src):
    """Two spellings of one term, two fonts for one object: in any language."""
    words = {}
    for m in re.finditer(r"[^\W\d_]+(?:-[^\W\d_]+)*", src.prose):
        words.setdefault(m.group().lower(), []).append(m.start())
    # One term hyphenated here and written as one word there.
    for word, places in sorted(words.items()):
        if '-' in word and word.count('-') == 1 and word.replace('-', '') in words and all(len(p) > 2 for p in word.split('-')):
            closed = word.replace('-', '')
            few, many, offsets = (word, closed, places) if len(places) <= len(words[closed]) else (closed, word, words[closed])
            # Only the hyphen varies. Keep the case of each source spelling.
            forms = {}
            for o in offsets:
                forms.setdefault(src.raw[o:o + len(few)], []).append(o)
            split = word.index('-')
            for form, at in forms.items():
                fix = form.replace('-', '') if '-' in form else form[:split] + '-' + form[split:]
                yield _pattern(src, at, form, fix, f'Two spellings of one term: "{many}" ({len(words[many])} times) and')
    # One letter applied to the same object in two fonts (D(L) and \mathcal{D}(L)).
    plain, styled = {}, {}
    argument = r'\s*\(\s*(\\[a-zA-Z]+(?:\{[^{}]*\})?)'
    for m in re.finditer(r'\\math(cal|bb|scr|frak|bf|rm)\{([A-Za-z])\}' + argument, src.raw):
        styled.setdefault((m.group(2), m.group(3)), []).append((m.start(), m.group(1)))
    for m in re.finditer(r'(?<![\\a-zA-Z{_^])([A-Z])' + argument, src.raw):
        if src.prose[m.start()] in (FILL, OPEN):
            plain.setdefault((m.group(1), m.group(2)), []).append(m.start())
    for key in sorted(set(plain) & set(styled)):
        offsets = plain[key] if len(plain[key]) <= len(styled[key]) else [o for o, _ in styled[key]]
        font = styled[key][0][1]
        few = key[0] if offsets is plain[key] else f'\\math{font}{{{key[0]}}}'
        many = f'\\math{font}{{{key[0]}}}' if offsets is plain[key] else key[0]
        finding = src.finding(offsets[0], offsets[0] + len(few) + 1, 'notation', 'suggestion',
                              f'Two notations for the same object: {few}({key[1]}…) and {many}({key[1]}…).',
                              f'Use {many} throughout.', 'variant')
        finding.update(_places(src, offsets))
        yield finding


def _english_variants(src, keep):
    """British and American spellings in one paper, a name with and without its final s, "Theorem 2" and
    "theorem 2"."""
    words = {}
    for m in re.finditer(r"[A-Za-z]+(?:-[A-Za-z]+)*", src.prose):
        # Unlike a single correction, one variant finding can name several different spellings.
        if m.group().casefold() not in keep:
            words.setdefault(m.group().lower(), []).append(m.start())
    # British and American spellings of the same paper.
    british, american = {}, {}
    for word, places in words.items():
        m = re.match(r'(\w{3,}?)i([sz])(e|es|ed|ing|ation|ations)$', word)
        if m and not (m.group(2) == 's' and NOT_BRITISH.search(word)):
            if m.group(2) == 's':
                british[word] = places
            elif m.group(2) == 'z':
                american[word] = places
    for uk, us in BRITISH_PAIRS:
        for word, places in words.items():
            if word.startswith(uk) and not word.startswith(us):
                british[word] = places
            elif word.startswith(us) and not (uk.startswith(us) and word.startswith(uk)):
                american[word] = places
    if british and american:
        few, many, name = (british, american, 'British') if sum(map(len, british.values())) <= sum(map(len, american.values())) \
            else (american, british, 'American')
        offsets = sorted(o for places in few.values() for o in places)
        first = next(word for word, at in few.items() if at[0] == offsets[0])
        finding = src.finding(offsets[0], offsets[0] + len(first), 'typo', 'suggestion',
                              f'The paper mixes British and American spellings. These are {name} forms ({", ".join(sorted(few))}). '
                              f'The other spelling is used {sum(map(len, many.values()))} times.',
                              'Use one spelling throughout.', 'variant')
        finding.update(_places(src, offsets))
        yield finding
    # A capitalised name with and without its final s ("Walk on Sphere", "Walk on Spheres").
    names = {}
    for m in re.finditer(r'\b[A-Z][a-z]+(?:[ \t]+(?:on|of|in|for|and|the))+[ \t]+[A-Z][a-z]+\b', src.prose):
        name = ' '.join(m.group().split())
        names.setdefault(re.sub(r's$', '', name.lower()), {}).setdefault(name, []).append(m)
    for forms in names.values():
        if len(forms) == 2:
            (few, matches), (many, others) = sorted(forms.items(), key=lambda kv: len(kv[1]))
            if len(others) > len(matches):
                spellings = {}
                for m in matches:
                    spellings.setdefault(m.group(), []).append(m.start())
                for form, at in spellings.items():
                    fix = form + 's' if len(few) < len(many) else form[:-1]
                    yield _pattern(src, at, form, fix, f'Two forms of one name: "{many}" ({len(others)} times) and')
    # "Theorem 2" and "theorem 2".
    for word in REF_WORDS:
        upper = [m.start() for m in re.finditer(r'\b%s[~ ]+(?:\\(?:eq)?ref\b|\d)' % word, src.raw)]
        lower = [m.start() for m in re.finditer(r'(?<![.!?]\s)(?<![.!?]\n)\b%s[~ ]+(?:\\(?:eq)?ref\b|\d)' % word.lower(), src.raw)]
        if lower and len(upper) >= 2 * len(lower):
            yield _pattern(src, lower, word.lower(), word, f'"{word}" is capitalised before a number {len(upper)} times, but not')


# -- languages ----------------------------------------------------------------------------------------------------

def detect_language(text):
    """The language of a text from its script or its most frequent short words; None when unsure."""
    letters = re.findall(r'[^\W\d_]', text)
    if len(letters) < 40:
        return None
    if sum('\u0400' <= c <= '\u04ff' for c in letters) > len(letters) / 2:
        return 'uk' if sum(c in 'іїєґІЇЄҐ' for c in letters) * 200 > len(letters) else 'ru'
    if sum('\u0370' <= c <= '\u03ff' for c in letters) > len(letters) / 2:
        return 'el'
    words = re.findall(r'[^\W\d_]+', text.lower())
    scores = sorted(((sum(w in stop for w in words), code) for code, stop in STOPWORDS.items()), reverse=True)
    (best, code), (second, _) = scores[0], scores[1]
    return code if best >= max(4, 0.06 * len(words)) and best >= 1.5 * second else None


def declared_language(text, tex=True):
    """The main language a source declares: polyglossia's default language, babel's main (last) option, the class
    options babel reads; Markdown front matter's `lang`. None when it declares none the typo check knows."""
    if not tex:
        m = re.match(r'\ufeff?---[ \t]*\n(.*?)\n---', text, re.S)
        lang = m and re.search(r'(?m)^\s*(?:lang|language)\s*:\s*["\']?([A-Za-z]{2,3})\b', m.group(1))
        return lang.group(1).lower() if lang else None
    begin = text.find('\\begin{document}')
    head = re.sub(r'(?<!\\)%[^\n]*', '', text[:begin] if begin >= 0 else text[:20000])
    m = re.search(r'\\set(?:default|main)language\s*(?:\[[^\]]*\])?\s*\{\s*(\w+)\s*\}', head)
    if m and m.group(1).lower() in BABEL:
        return BABEL[m.group(1).lower()]
    for pattern in (r'\\usepackage\s*\[([^\]]*)\]\s*\{babel\}', r'\\documentclass\s*\[([^\]]*)\]'):
        for m in reversed(list(re.finditer(pattern, head))):
            options = [o.strip().lower() for o in m.group(1).split(',')]
            main = [o.split('=', 1)[1] for o in options if o.startswith('main=')]
            known = [BABEL[o] for o in main + options[::-1] if o in BABEL]
            if known:
                return known[0]
    return None


def languages(lines, tex=True):
    """(main language, language of each line): what the source declares, switched by \\selectlanguage and the
    otherlanguage environment, else what its words show; a paragraph whose words clearly show another language (an
    abstract in English in a French thesis) is in that one. The main language is None when nothing tells it."""
    src = _Source(lines, tex)
    main = declared_language('\n'.join(lines), tex) or detect_language(engine_text(src))
    out = [main] * len(lines)
    if tex:
        stack, current = [], main
        token = re.compile(r'\\selectlanguage\s*\{\s*(\w+)\s*\}|\\begin\{otherlanguage\*?\}\s*\{\s*(\w+)\s*\}|\\end\{otherlanguage\*?\}')
        changes = []
        for m in token.finditer(src.raw):
            if m.group(1):
                current = BABEL.get(m.group(1).lower(), current)
            elif m.group(2):
                stack.append(current)
                current = BABEL.get(m.group(2).lower(), current)
            else:
                current = stack.pop() if stack else main
            changes.append((src.line(m.start()), current))
        for line, code in changes:
            out[line - 1:] = [code] * (len(lines) - line + 1)
    text = engine_text(src)
    paragraph = []
    for n in range(1, len(lines) + 2):
        line = text[src.starts[n - 1]:src.starts[n] - 1] if n <= len(lines) else ''
        if line.strip():
            paragraph.append(n)
            continue
        if paragraph:
            found = detect_language(text[src.starts[paragraph[0] - 1]:src.starts[paragraph[-1]]])
            if found and found != out[paragraph[0] - 1] and len(re.findall(r'[^\W\d_]{2,}', text[src.starts[paragraph[0] - 1]:src.starts[paragraph[-1]]])) >= 25:
                for k in paragraph:
                    out[k - 1] = found
            paragraph = []
    return main, out


# -- paragraphs -------------------------------------------------------------------------------------------------

# LaTeX and Markdown that start a new unit of text, and that end one: a line of prose after them is not the next
# line of the same paragraph. (Source structure, not language.)
_TEX_OPENS = re.compile(r'\s*(?:\\(?:begin|end|item|bibitem|(?:sub)*section|(?:sub)?paragraph|chapter|part|caption|title|author|date|'
                        r'maketitle|label|noindent|par|medskip|smallskip|bigskip|bibliography|printbibliography|appendix)\b|\\\[|\$\$)')
_TEX_CLOSES = re.compile(r'(?:\\\]|\$\$|\\end\{[^{}]*\}|\\\\(?:\[[^\]]*\])?|\\par)\s*$'
                         r'|^\s*\\(?:(?:sub)*section|(?:sub)?paragraph|chapter|part|caption|title|author|date|maketitle|begin|end)\b')
_MD_OPENS = re.compile(r'\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```|~~~|\$\$)')
_MD_CLOSES = re.compile(r'^\s*(?:#{1,6}\s|\||```|~~~)|\$\$\s*$|  $')


def paragraphs(lines, tex=True):
    """[(first line, last line)] covering every line: the lines of one paragraph of prose are one entry, any other
    line (blank, markup alone, a line of a display, a comment) is its own. A sentence wrapped over several source lines
    is then read whole: read line by line, an agreement across a line break was missed in most readings."""
    src = _Source(lines, tex)
    text = engine_text(src)
    marks = {OPEN, FILL, CLOSE, ARG}
    opens, closes = (_TEX_OPENS, _TEX_CLOSES) if tex else (_MD_OPENS, _MD_CLOSES)

    def prose(n):  # the line holds words to read, and is not the inside of a display or of masked markup
        masked = src.prose[src.starts[n - 1]:src.starts[n] - 1]
        return (re.search(r'[^\W\d_]{2,}', text[src.starts[n - 1]:src.starts[n] - 1]) is not None
                and (masked.strip()[:1] not in (FILL, CLOSE) or any(c not in marks and not c.isspace() for c in masked)))
    out = []
    for n in range(1, len(lines) + 1):
        if (out and n > 1 and prose(n) and prose(n - 1) and not opens.match(lines[n - 1]) and not closes.search(lines[n - 2])
                and src.prose[src.starts[n - 1] - 2:src.starts[n - 1] - 1] not in (FILL,)):
            out[-1] = (out[-1][0], n)
        else:
            out.append((n, n))
    return out


# -- what a grammar engine and a dictionary read --------------------------------------------------------------------

_CITED = re.compile(r'\\(?:eq|c|C|auto|page|name|v|V)?ref\*?\s*\{[^{}\n]*\}|\\[cC]refrange\s*\{[^{}\n]*\}\s*\{[^{}\n]*\}'
                    r'|(\\cite[a-zA-Z]*\*?\s*(?:\[[^\]\n]*\]\s*)*\{[^{}\n]*\})')


def engine_text(src):
    """The source as a grammar engine or a dictionary reads it, character for character, so that an offset in it is
    an offset in the source: the prose kept; a formula read as "X" (a display keeps its last punctuation); a
    reference read as "1"; a citation, commands, braces, masked arguments and comments read as spaces."""
    out = list(src.prose)

    def spaces(a, b):
        for i in range(a, b):
            if out[i] != '\n':
                out[i] = ' '
    if src.tex:
        for m in _CITED.finditer(src.raw):
            if src.prose[m.start()] not in (FILL, OPEN, ARG):
                spaces(m.start(), m.end())
                if not m.group(1):  # "Theorem 1" reads as a sentence; a citation is left out
                    out[m.start()] = '1'
    ends = {a: body[-1] for a, _, body, _, _ in _display_ends(src) if body.endswith(('.', ',', ';', ':'))}
    for m in re.finditer('%s[%s\n]*%s|%s+' % (OPEN, FILL, CLOSE, FILL), src.prose):
        spaces(m.start(), m.end())
        out[m.start()] = 'X'
        if m.start() in ends and m.start() + 1 < m.end() and out[m.start() + 1] != '\n':
            out[m.start() + 1] = ends[m.start()]
    text = ''.join(out)
    pattern = (r'\\[a-zA-Z@]+\*?|\\[%&$#_]|\\[^a-zA-Z\s]|[{}~' + ARG + r"]|``|''") if src.tex else '[' + ARG + ']'
    for m in re.finditer(pattern, text):
        g = m.group()
        spaces(m.start(), m.end())
        if len(g) == 2 and g[0] == '\\' and g[1] in '%&$#_':
            out[m.start() + 1] = g[1]
        elif g in ('``', "''"):
            out[m.start() + (0 if g == '``' else 1)] = '"'
        elif g == '~':
            out[m.start()] = ' '
    return ''.join(out)


def engine_view(src):
    """(text, offsets): engine_text made compact for a grammar engine, and the source offset of each of its
    characters. The spaces that stand for markup are one space, or nothing before punctuation (a citation before a
    comma); a display is a word of its sentence ("telles que X pour tout"), not a paragraph break, which the engine
    read as a sentence start; a paragraph break is a blank line of the source."""
    full, raw = engine_text(src), src.raw
    text, offsets, i, n = [], [], 0, len(full)
    while i < n:
        if not full[i].isspace():
            text.append(full[i])
            offsets.append(i)
            i += 1
            continue
        j = i
        while j < n and full[j].isspace():
            j += 1
        if not text or j == n:
            i = j
            continue
        paragraph = re.search(r'\n[ \t]*\n', raw[i:j]) is not None
        if paragraph:
            text += ['\n', '\n']
            offsets += [i, i]
        elif not (full[j] in ',.;:!?)' and not raw[i:j].isspace()):
            text.append(' ')
            offsets.append(i)
        i = j
    return ''.join(text), offsets


def glued(src, offset, length):
    """True when a word touches LaTeX markup (Cl\\'ement read as "Cl" and "ement"): not a word of the text."""
    raw = src.raw
    before, after = raw[max(0, offset - 3):offset], raw[offset + length:offset + length + 1]
    return (after == '\\' or re.search(r'\\[^a-zA-Z\s]\{?$', before) is not None
            or re.search(r'\\[a-zA-Z]\{$', before) is not None or before.endswith('}') and re.search(r'\\[^\s]\{?[a-zA-Z]?\}$', raw[max(0, offset - 6):offset]) is not None)


def words(src, text=None):
    """{word: [offsets]} of the words of the prose (letters, with an inner apostrophe), markup and formulas left out."""
    text = text or engine_text(src)
    found = {}
    for m in re.finditer(r"[^\W\d_]+(?:['’][^\W\d_]+)*", text):
        if len(m.group()) >= 3 and not glued(src, m.start(), len(m.group())):
            found.setdefault(m.group(), []).append(m.start())
    return found


def keep_list(text):
    """(words, notes) of the "Typo Check: words to keep" setting: a line of words separated by spaces or commas
    lists words accepted as written; a sentence (it ends with a period, or has a colon, quotes or parentheses) is a
    note the typo check's models follow ('Keep "well-posedness" with its hyphen.')."""
    keep, notes = set(), []
    for line in (text if text is not None else DEFAULT_WORDS).splitlines():
        line = line.strip()
        if not line:
            continue
        if re.search(r'[.!?]$|[:"“”«»()]', line):
            notes.append(line)
        else:
            keep.update(w.casefold() for w in re.split(r'[\s,;]+', unicodedata.normalize('NFC', line)) if w)
    return keep, notes


def changes_kept(text, start, stop, replacement, keep):
    """Does replacing text[start:stop] change a spelling the user keeps? An edit may name just the hyphen
    in a compound, or include unchanged words around an article. Compare the affected terms in context."""
    if not keep:
        return False
    a, b = start, stop
    while a and not text[a - 1].isspace():
        a -= 1
    while b < len(text) and not text[b].isspace():
        b += 1

    def protected(fragment):
        fragment = unicodedata.normalize('NFC', fragment)
        # Match a whole compound as well as a saved word used within one.
        words = re.findall(r'\w+', fragment)
        words += re.findall(r'\w+(?:[-‐‑–]\w+)+', fragment)
        words += re.findall(r"[\w‐‑–-]+(?:['’][\w‐‑–-]+)+", fragment)
        return Counter(w for w in words if w.casefold() in keep)

    before = protected(text[a:b])
    return bool(before and before - protected(text[a:start] + replacement + text[stop:b]))


# Dictionaries of the system's hunspell or aspell for each language, tried in this order; a word is unknown only when
# every variant of its language misses it (British and American English, European and Brazilian Portuguese).
DICTIONARIES = {'en': ('en_US', 'en_GB'), 'fr': ('fr_FR', 'fr'), 'de': ('de_DE', 'de_AT', 'de_CH'), 'es': ('es_ES', 'es'),
                'it': ('it_IT', 'it'), 'pt': ('pt_PT', 'pt_BR'), 'nl': ('nl_NL', 'nl'), 'pl': ('pl_PL', 'pl'),
                'ru': ('ru_RU', 'ru'), 'uk': ('uk_UA', 'uk'), 'ca': ('ca_ES', 'ca'), 'sv': ('sv_SE', 'sv'),
                'da': ('da_DK', 'da'), 'ro': ('ro_RO', 'ro'), 'el': ('el_GR', 'el')}
HUNSPELL_DIRS = ('/usr/share/hunspell', '/usr/share/myspell', '/usr/share/myspell/dicts', '/usr/local/share/hunspell',
                 '/opt/homebrew/share/hunspell', '/Library/Spelling')


def _ispell_variants(language):
    """[(command, name)] of the installed spellers for a language: one per variant, hunspell before aspell."""
    from pathlib import Path
    out = []
    hunspell, aspell = shutil.which('hunspell'), shutil.which('aspell')
    aspell_dicts = set()
    if aspell:
        try:
            aspell_dicts = set(subprocess.run([aspell, 'dicts'], capture_output=True, text=True, timeout=20).stdout.split())
        except (OSError, subprocess.SubprocessError):
            pass
    for variant in DICTIONARIES.get(language, ()):
        if hunspell and any((Path(d) / (variant + '.dic')).is_file() for d in HUNSPELL_DIRS):
            out.append(([hunspell, '-a', '-i', 'utf-8', '-d', variant], variant))
        elif aspell and variant in aspell_dicts:
            out.append(([aspell, '-a', '--encoding=utf-8', '--lang=' + variant, '--sug-mode=fast'], variant))
    if language == 'en' or not out:
        return out
    return out[:1]  # one dictionary of a language other than English: its variants are mostly the same words


def speller(language):
    """The installed speller of a language as a function {word: suggestions} of a list of words (the words it does
    not know), or None when the system has no dictionary for it."""
    variants = _ispell_variants(language)
    if not variants:
        return None

    def check(found):
        out = None
        for command, _ in variants:
            done = subprocess.run(command, input='\n'.join('^' + w for w in found), capture_output=True, text=True, timeout=120)
            if done.returncode or not done.stdout.startswith('@'):
                continue
            unknown = {}
            for line in done.stdout.splitlines():
                if line.startswith('&'):
                    head, _, tail = line.partition(':')
                    unknown[head.split()[1]] = [g.strip() for g in tail.split(',') if g.strip()]
                elif line.startswith('#'):
                    unknown[line.split()[1]] = []
            out = unknown if out is None else {w: g for w, g in out.items() if w in unknown}
        return out or {}
    check.name = ' and '.join(name for _, name in variants)
    return check


def unknown_words(src, line_languages, keep, check_for, only=None):
    """The words no dictionary of their language knows, for the word check: ({(language, exact spelling): {'word',
    'language', 'places' (offsets), 'suggestions'}}, languages with no dictionary). check_for(language) gives the
    speller of a language or None; `only`: the languages to check. A word the user keeps, an all-capital
    abbreviation and a word glued to markup are not candidates."""
    by_language = {}
    for word, offsets in words(src).items():
        if word.casefold() in keep or (word.isupper() and len(word) > 1):
            continue
        for o in offsets:
            if changes_kept(src.raw, o, o + len(word), '', keep):
                continue
            code = line_languages[src.line(o) - 1]
            if only is None or code in only:
                by_language.setdefault(code, {}).setdefault(word, []).append(o)
    out, missing = {}, set()
    for code, found in by_language.items():
        check = check_for(code) if code else None
        if check is None:
            missing.add(code)
            continue
        for word, suggestions in check(sorted(found)).items():
            if word in found:
                entry = out.setdefault((code, word), {'word': word, 'language': code, 'places': [], 'suggestions': suggestions})
                entry['places'] += found[word]
    return out, missing


def lint(lines, *, tex=True, preamble='', complete=True, line_languages=None, group=True, keep=()):
    """Model-free typo findings for the numbered lines of one source, in the order of the text.

    tex: the lines are LaTeX source (else Markdown or plain text: the rules on words and the variants apply).
    preamble: more source in which theorem environments may be declared. complete: every \\label of the paper is in
    these lines (else undefined references are not reported). line_languages: the language of each line (from
    `languages`); the rules on words run on the lines of their language. group: the same slip found many times is one
    finding with its places (False: one finding per place, for a caller that judges each place).
    keep: spellings accepted as written (from keep_list)."""
    src = _Source(lines, tex)
    if line_languages is None:
        line_languages = languages(lines, tex)[1]
    in_language = lambda code, found: [f for f in found if line_languages[f['start_line'] - 1] == code]
    findings = []
    if 'en' in line_languages:  # the rules on words are English: they run on the lines in English, and on no other
        findings += in_language('en', list(_phrases(src)) + list(_articles(src)) + list(_doubled(src)) + list(_spacing(src))
                                + (list(_english_variants(src, keep)) if tex else []))
    if tex:
        declarations = '\n'.join(manuscript._active_tex(preamble.splitlines(), keep_definitions=True))
        packages = []
        declarations = texcheck.mask_definitions(declarations, packages)
        # Package offsets aren't manuscript locations.
        src.definitions.extend((*definition[:-1], None) for definition in packages)
        kinds = label_kinds(src.body, declarations + '\n' + src.preamble)
        complete = complete and not (OTHER_SOURCES.search(src.raw) or OTHER_SOURCES.search(declarations))
        findings += list(_displays(src)) + list(_paragraph_ends(src)) + in_language('en', list(_cref_articles(src, kinds)))
        findings += list(_labels(src, kinds, complete, declarations)) + list(_variants(src))
    seen, out, groups = set(), [], {}
    for finding in sorted(findings, key=lambda f: (f['start_line'], f['rule'])):
        if finding['rule'] in WORD_RULES or (finding['rule'] == 'variant' and finding['kind'] == 'typo'):
            start = src.starts[finding['start_line'] - 1] + finding['column'] - 1
            if changes_kept(src.raw, start, start + len(finding['quote']), finding['suggestion'], keep):
                continue
        key = (finding['start_line'], finding['column'], finding['rule'], finding['quote'])
        if key not in seen and finding['quote']:
            seen.add(key)
            out.append(finding)
            groups.setdefault((finding['rule'], finding['comment']), []).append(finding)
    for same in groups.values() if group else ():
        if len(same) >= REPEATS and 'lines' not in same[0]:  # the same slip many times is one remark with its places
            same[0]['lines'] = [f['start_line'] for f in same]
            same[0]['comment'] += f' {len(same)} times: lines {", ".join(str(f["start_line"]) for f in same)}.'
            out = [f for f in out if f not in same[1:]]
    return out
