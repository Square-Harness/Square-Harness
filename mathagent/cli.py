# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Copyright (c) 2026 Vincent Boulard, Louis Carillo, and contributors

"""Small terminal UI; optional Rich/prompt_toolkit, plain fallback without installs."""
import argparse
import copy
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import sys
import uuid
from urllib.parse import urlparse, quote

from .agent import Agent, AgentError, Ollama
from .backends import OpenAICompatible, create_client
from .call_policy import MIN_PROOF_REVIEW_TOKENS
from .api_profiles import API_PROFILES, create_profile_client, profile_class, resolve_api_profile
from .format_request import markdown_conversion_request
from .explore_samples import MAX_EXPLORE_SAMPLES
from .model_limits import DEFAULT_TEMPERATURE, MODEL_OUTPUT_TOKENS, apply_defaults, for_model, hosted_profile, UNLIMITED_SECONDS
from .prompts import FRESH_REVIEW, MODES, SANDBOX_MODES
from .numerics import BACKENDS, IMAGE, PythonSandbox, SandboxUnavailable
from . import skill_catalog
from .proof import ProofRunner
from .proof_support import complete_proof_evidence
from .ledger import ProofStore
from .tools import Workspace
from .literature import LiteratureTools, UNLIMITED_SOURCE
from .web import WebTools
from .litreview import ReviewRunner
from .refcheck import CheckRunner, nested_checker
from .research import ResearchRunner
from .review import runner_class as review_runner, runner_for_state, variant_for_state
from .writeup import WriteupRunner, delivery_folder
from . import __version__

# Never let model/file content inject terminal escape sequences.
def clean(text):
    return re.sub(r'[\x00-\x08\x0b-\x1f\x7f-\x9f]', '', str(text))


class UI:
    def __init__(self, show_thinking=False):
        self.console = self.session = self.spinner = None
        self.show_thinking = show_thinking
        self.thinking_chars = 0
        self.text_started = False
        try:
            from rich.console import Console
            from prompt_toolkit import PromptSession
            self.console = Console(highlight=False)
            if sys.stdin.isatty():
                self.session = PromptSession()
        except ImportError:
            pass

    def say(self, text):
        if self.console:
            self.console.print(clean(text), markup=False)
        else:
            print(clean(text), flush=True)

    def ask(self, prompt):
        return self.session.prompt(prompt) if self.session else input(prompt)

    def stop(self):
        if self.spinner:
            self.spinner.stop()
            self.spinner = None

    def approve(self, preview):
        self.stop()
        self.say('\n' + preview)
        try:
            return self.ask('Approve this action? [y/N] ').strip().lower() == 'y'
        except (KeyboardInterrupt, EOFError):
            return False

    def emit(self, kind, value):
        if kind == 'start':
            self.thinking_chars, self.text_started = 0, False
            if self.console and self.console.is_terminal:
                self.spinner = self.console.status('Waiting for model… Ctrl+C cancels')
                self.spinner.start()
            else:
                self.say('Waiting for model…')
        elif kind == 'thinking':
            self.thinking_chars += len(value)
            if self.show_thinking:
                self.stop()
                if self.thinking_chars == len(value):
                    self.say('\n[model thinking]')
                print(clean(value), end='', flush=True)
            elif self.spinner:
                self.spinner.update(f'Thinking… {self.thinking_chars:,} characters generated · Ctrl+C cancels')
        elif kind == 'text':
            self.stop()
            if not self.text_started:
                self.say('\n[answer]')
                self.text_started = True
            print(clean(value), end='', flush=True)
        elif kind == 'discard':
            self.stop()
            self.say('\n[Unfinished model response discarded.]')
        elif kind == 'end':
            self.stop()
            self.say('')
        elif kind != 'stage':  # what a private response is doing: the lines around it already say that work goes on
            self.stop()
            prefix = {'tool': '→ ', 'result': '  ', 'notice': 'Note: '}.get(kind, '')
            self.say(prefix + str(value))


HELP = '''Commands
  /prove [goal]                      Solve, verify, then repair if needed (default mode)
  /explore [query]                     Explore approaches and connections
  /check [result]                     Check a reference, locate a result or audit a bibliography
  /literature [topic]                 Saved bibliographical research and Markdown report
  /referee [task]                     Two readings of a linked paper or --research-file manuscript, then a combined review.
                                      /detailed_review is the same. Specify a focus or a target journal in the task.
  /typo_check [task]                  Typos and presentation of the --research-file manuscript, corrections checked
  /quick_review [statement + proof]   Is this proof correct? Verdict and located issues; or name a
                                      result of the --research-file manuscript, e.g. "Lemma 3.2"
  /explain [query]                     Explain a result, a passage or a whole paper from its source
  /writeup [instructions]             LaTeX write-up of --research-file notes in the --template-file style
  /convert-markdown                    Convert one Markdown --research-file to LaTeX locally
  /compile [id]                        Compile a saved write-up locally (default: last research job)
  /python-lab [request or code]       Run Python computations and plots in the sandbox
  /experiments                       List saved sandbox experiments
  /investigate <question>              Plan and run a bounded multi-mode investigation
  /investigations                     List saved investigations
  /investigate-resume <id>            Continue with the original statement and remaining budget
  /investigate-report <id>            Finish a paused investigation or read its completed report
  /researches                        List saved research/report jobs
  /research-report <id>               Read a saved Markdown report without inference
  /research-resume <id>               Resume a research job with its saved budgets
  /skills                            Show the built-in skills
  /resume [proof-id]                  Resume a saved proof with its remaining budget
  /proof-report [proof-id]            Read its saved report (works offline; /ledger alias)
  /record [all|id]                   Show the saved workspace, project or chat research record (offline)
  /proofs                            List saved proof jobs (works offline)
  /review                            Fresh-context critique of the last answer
  /think on|off                      Toggle chat reasoning; proof work always uses thinking
  /context N                         Change context allocation (e.g. 16384)
  /clear                             Clear conversation history
  /status                            Model, settings and latest token statistics
  /save transcript.json              Export history/settings inside workspace
  /paste                             Multiline input; finish with a line containing /end
  /help, /quit
Ctrl+C pauses proof work at its saved checkpoint; /resume continues it.
In ordinary chat, the unfinished turn is discarded. Approved actions remain.
Sandboxed Python (Docker or the desktop sandbox; no network or files): /python-lab, and automatic checks in Exploration, Proof and /review.
Unsandboxed Python is opt-in (--allow-python) and approved per call.
Manuscript writes require approval. Proof checkpoints save automatically in .mathagent/.
Proof status means model review, never formal verification.
Literature searches use online sources. You can specify the permitted sources in your request.
Proof can consult papers and request evidence.
Reports save automatically in .mathagent/research/; --output exports Markdown.
'''


COMMAND_ALIASES = {'/python-lab': 'python_lab'}
# Worker modes that are not terminal commands: Explore, Proof and /review run the sanity check themselves.
NOT_COMMANDS = ('sanity_check',)


def parser(*, desktop_provider=None):
    p = argparse.ArgumentParser(description='Square Harness: a small local mathematics agent', allow_abbrev=False)
    p.add_argument('--version', action='version', version='Square Harness ' + __version__)
    p.add_argument('--backend', choices=('ollama', 'openai', 'llamacpp'), default='ollama',
                   help='Model protocol: ollama, openai (vLLM), or llamacpp (with exact context checks)')
    profiles = API_PROFILES + ((desktop_provider.profile,) if desktop_provider else ())
    p.add_argument('--api-profile', choices=profiles, default=None,
                   help='OpenAI API dialect: default (vLLM), mlx, or a hosted provider (deepinfra, openrouter, mistral); '
                        'overrides SQUARE_OPENAI_PROFILE')
    p.add_argument('--model', default=None, help='Served model ID (default: qwen3.8:27b for Ollama; square-qwen for other servers)')
    p.add_argument('--workspace', type=Path, default=Path.cwd())
    p.add_argument('--host', default=None, help='Server URL (default: localhost:11434 for Ollama; localhost:8000 for other servers)')
    p.add_argument('--request-timeout', type=float, default=1800, help='Maximum seconds per model request')
    p.add_argument('--seed', type=int, help='Base sampling seed; saved proof jobs retain their original seed')
    p.add_argument('--temperature', type=float, default=DEFAULT_TEMPERATURE,
                   help='Sampling temperature for the Assistant and all workers (default: %(default)s)')
    p.add_argument('--top-p', type=float, default=0.95)
    p.add_argument('--ctx', type=int, default=40960)
    p.add_argument('--predict', type=int, default=4096,
                   help='Ordinary-chat output limit, including thinking; specialist workflows allocate output separately')
    p.add_argument('--specialist-output-tokens', type=int,
                   help='Optional explicit output cap per specialist model call, including thinking (default: phase and physical context)')
    p.add_argument('--max-rounds', type=int, help='Optional explicit maximum tool rounds per ordinary chat query')
    p.add_argument('--assistant-concurrency', type=int, default=2,
                   help='Simultaneous Assistant workers (1–5 for DS4, 1–4 for other OpenAI-compatible servers; other backends use 1)')
    p.add_argument('--assistant-tokens', type=int, help='Optional hard shared generated-token ceiling (default: no cumulative ceiling)')
    p.add_argument('--assistant-input-tokens', type=int, help='Optional hard shared input-token ceiling (default: no cumulative ceiling)')
    p.add_argument('--assistant-seconds', type=float, help='Hard shared active-time ceiling (default: no cumulative ceiling)')
    p.add_argument('--proof-rounds', type=int, default=5, help='Maximum proof attempts, including the initial solve and revisions')
    p.add_argument('--proof-tokens', type=int, help='Optional cumulative generated-token ceiling, including thinking and verification '
                   '(default: no cumulative ceiling)')
    p.add_argument('--proof-seconds', type=float, default=UNLIMITED_SECONDS, help='Optional total working time per proof')
    p.add_argument('--proof-call-seconds', type=float, default=10800,
                   help='DS4 per-call timeout in seconds (default: 10800)')
    p.add_argument('--proof-solve-tokens', type=int, default=32768,
                   help=f'Output ceiling for each full solve or revision, including thinking (default: 32768; hosted DS4 profiles: {MODEL_OUTPUT_TOKENS})')
    p.add_argument('--proof-verify-tokens', type=int, default=16384,
                   help=f'Output ceiling for each whole-proof review, including thinking (default: 16384; hosted DS4 profiles: {MODEL_OUTPUT_TOKENS})')
    p.add_argument('--proof-repair-tokens', type=int, default=None,
                   help='Output ceiling for each repair/later attempt, including thinking (default: solve tokens)')
    p.add_argument('--proof-min-solve-tokens', type=int, default=None,
                   help='Explicit useful output floor for solving, repair and continuation (default: 128; incomplete output is never accepted)')
    p.add_argument('--proof-verify-temperature', type=float, default=None,
                   help='Verifier sampling temperature (default: --temperature)')
    p.add_argument('--proof-file', action='append', default=[], metavar='PATH',
                   help='Pin a workspace theorem source, PDF or cached doc-ID; repeat for multiple sources')
    p.add_argument('--allow-remote-model', '--online', dest='allow_remote_model', action='store_true',
                   help='Allow prompts, attached source text and tool context to be sent to the remote model --host')
    p.add_argument('--research-file', action='append', default=[], metavar='PATH', help='Pin a local manuscript/source for a report; repeat for multiple files')
    p.add_argument('--template-file', action='append', default=[], metavar='PATH',
                   help='Write-Up template (.sty, .cls, .tex or .bib) whose macros and style must be used; repeatable')
    p.add_argument('--research-rounds', type=int, default=5, help='Maximum report rounds (default: 5, High).')
    p.add_argument('--research-tokens', type=int, help='Cumulative generated-token ceiling per report (default: no cumulative ceiling)')
    p.add_argument('--research-input-tokens', type=int, help='Optional cumulative input-token ceiling per report (default: no cumulative ceiling)')
    p.add_argument('--resume-add-seconds', type=float, default=0, help='Explicit additional working seconds for /resume and /research-resume, recorded in the job')
    p.add_argument('--resume-add-input-tokens', type=int, default=0,
                   help='Additional input tokens for a saved research job on /research-resume')
    p.add_argument('--resume-add-tokens', type=int, default=0, help='Explicit additional output tokens for /resume and /research-resume, recorded in the job')
    p.add_argument('--resume-add-rounds', type=int, default=0, help='Explicit additional proof attempts for /resume, recorded in the job')
    p.add_argument('--research-seconds', type=float, default=UNLIMITED_SECONDS, help='Optional total working time per report')
    p.add_argument('--research-requests', type=int, default=None, help='Maximum external HTTP requests per new report (default: no cumulative source-request limit)')
    p.add_argument('--research-chars', type=int, default=UNLIMITED_SOURCE, help='Maximum response characters for model-invoked literature tools (survey synthesis uses the input-token budget)')
    p.add_argument('--output', metavar='PATH', help='Export the research/referee Markdown report inside the workspace')
    p.add_argument('--mode', choices=[m for m in MODES if m not in NOT_COMMANDS], default='prove')
    p.add_argument('--no-think', action='store_true')
    p.add_argument('--show-thinking', action='store_true')
    p.add_argument('--allow-python', action='store_true', help='Offer unsandboxed Python with per-call approval')
    sandbox = p.add_argument_group('Python sandbox (Docker by default; see docs/guide.md)')
    sandbox.add_argument('--no-numerical-checks', action='store_true',
                         help='Do not offer automatic numerical sanity checks in chat (/python-lab remains)')
    sandbox.add_argument('--no-python-sandbox', action='store_true',
                         help='Disable the Python sandbox entirely (python-lab and numerical checks)')
    sandbox.add_argument('--python-backend', choices=BACKENDS,
                         help='Sandboxed Python backend. Servers always use Docker. In the terminal, local uses '
                              'sqh-sandbox (SQUARE_SANDBOX_HELPER). Default: SQUARE_NUMERICS_BACKEND, else docker')
    sandbox.add_argument('--python-image', metavar='TAG', help=f'Sandbox image (default: {IMAGE})')
    sandbox.add_argument('--python-limits', type=Path, metavar='FILE',
                         help='JSON file with sanity-check and python-lab limits, bounded by built-in maxima')
    sandbox.add_argument('--python-concurrency', type=int, default=2, metavar='N',
                         help='Sandbox containers running at once (1–8, default %(default)s); further runs wait their turn')
    p.add_argument('--gui', action='store_true', help='Serve the visual interface in your browser instead of the terminal prompt')
    p.add_argument('--gui-host', default='127.0.0.1',
                   help='Interface address (default: %(default)s); 0.0.0.0 lets phones on your network connect with the access token')
    p.add_argument('--gui-root', type=Path, metavar='PATH',
                   help='With --gui, folders at or below this one can be opened in the interface (default: the workspace)')
    p.add_argument('--gui-port', type=int, default=8765, help='Interface port; the next free port is used if taken (default: %(default)s)')
    # Older service definitions still pass these options. GUI capacity is now fixed.
    p.add_argument('--gui-concurrency', type=int, help=argparse.SUPPRESS)
    p.add_argument('--gui-model-concurrency', type=int, help=argparse.SUPPRESS)
    p.add_argument('--explore-literature', choices=('author', 'parallel', 'discovery', 'isolated', 'findings', 'evidence'),
                   help='Experimental literature research for explicitly selected online Exploration workers in the GUI. '
                        'Choose an author, reviewer, live discovery, isolated amendments, grouped findings or an evidence audit. Off by default.')
    p.add_argument('--explore-samples', type=int, default=1, metavar='N',
                   help='Independent Exploration readings of attached documents, combined by one more reading (1–5; '
                        'default: %(default)s). A conversation setting overrides it.')
    p.add_argument('--no-browser', action='store_true', help='With --gui, do not open a browser automatically')
    one_shot = p.add_mutually_exclusive_group()
    one_shot.add_argument('--prompt', help='Run one query or command and exit')
    one_shot.add_argument('--resume', nargs='?', const='', metavar='PROOF_ID',
                          help='Resume a saved proof and exit (default: latest active proof)')
    one_shot.add_argument('--research-resume', metavar='RESEARCH_ID', help='Resume a saved literature/referee job and exit')
    return p


def select_proof(workspace_root, proof_id=''):
    """Select an explicit job or the latest resumable job, then latest job."""
    if proof_id:
        return ProofStore.load(workspace_root, proof_id)
    jobs = sorted(ProofStore.list(workspace_root), key=lambda job: job.get('updated_at', ''), reverse=True)
    if not jobs:
        raise ValueError('No saved proof jobs in this workspace. Start one with /prove <goal>.')
    active = [job for job in jobs if job.get('status') in {'ready', 'active', 'running', 'waiting_for_evidence', 'paused', 'interrupted', 'error', 'pending'}]
    return ProofStore.load(workspace_root, (active or jobs)[0]['id'])


def show_ledger(ui, store):
    report = store.directory / 'report.md'
    ui.say(f'Proof {store.state["id"]} · {store.state["status"]}')
    if report.exists():
        ui.say(report.read_text(encoding='utf-8'))
    else:
        ui.say(json.dumps(store.state, ensure_ascii=False, indent=2))
    ui.say(f'Proof directory: {store.directory}')


def main(*, desktop_runtime=False, desktop_command=None, desktop_provider=None):
    from . import runtime
    p = parser(desktop_provider=desktop_provider)
    args = p.parse_args()
    try:
        runtime.configure(args, native=desktop_runtime, commands=desktop_command)
        if desktop_provider:
            from .api_profiles import register_desktop_provider
            if (args.api_profile != desktop_provider.profile or args.host is not None
                    or args.model not in (None, desktop_provider.default_model)):
                raise ValueError('The desktop endpoint and model must match the connected profile.')
            register_desktop_provider(desktop_provider)
            args.provider_id = desktop_provider.provider_id
    except ValueError as exc:
        p.error(str(exc))
    try:
        args.api_profile = resolve_api_profile(args.api_profile) if args.backend == 'openai' else (args.api_profile or 'default')
    except AgentError as exc:
        p.error(str(exc))
    if args.api_profile != 'default' and args.backend != 'openai':
        p.error('A non-default --api-profile requires --backend openai')
    remote_profile = profile_class(args.api_profile) if args.backend == 'openai' and hosted_profile(args.api_profile) else None
    args.host = args.host or (remote_profile.default_base_url() if remote_profile else
                              'http://localhost:11434' if args.backend == 'ollama' else 'http://localhost:8000')
    # The interface names a model nobody configured only once it answers (see the sidebar footer).
    args.model_default = args.model is None and not remote_profile
    args.model = args.model or (remote_profile.default_model if remote_profile else
                                'qwen3.8:27b' if args.backend == 'ollama' else 'square-qwen')
    apply_defaults(args, sys.argv[1:])
    if (not math.isfinite(args.temperature) or not 0 <= args.temperature <= 2
            or not math.isfinite(args.top_p) or not 0 < args.top_p <= 1
            or args.seed is not None and not 0 <= args.seed < 2 ** 31):
        p.error('Use temperature 0–2, top-p in (0, 1], and seed in [0, 2**31)')
    if not math.isfinite(args.request_timeout) or args.request_timeout <= 0:
        p.error('Request timeout must be finite and positive')
    if not math.isfinite(args.proof_call_seconds) or args.proof_call_seconds <= 0:
        p.error('Proof call seconds must be finite and positive')
    if args.gui_concurrency is not None or args.gui_model_concurrency is not None:
        print('The GUI now uses fixed parallel work limits. Legacy GUI concurrency flags are ignored.', file=sys.stderr)
    assistant_limit = 5 if remote_profile else 4
    if (not 1 <= args.assistant_concurrency <= assistant_limit
            or args.assistant_tokens is not None and args.assistant_tokens < 4096
            or args.assistant_input_tokens is not None and args.assistant_input_tokens < 4096
            or args.assistant_seconds is not None and (not math.isfinite(args.assistant_seconds) or args.assistant_seconds <= 0)):
        p.error(f'Use assistant-concurrency 1–{assistant_limit}, assistant token budgets >= 4096, and finite assistant-seconds > 0')
    if args.ctx < 2048 or not 128 <= args.predict < args.ctx - 1024 or (args.max_rounds is not None and args.max_rounds < 1):
        p.error('Use ctx >= 2048, 128 <= predict < ctx - 1024, and a positive explicit --max-rounds')
    if args.specialist_output_tokens is not None and args.specialist_output_tokens < 128:
        p.error('Use specialist-output-tokens >= 128')
    if not 0 <= args.resume_add_input_tokens <= (1 << 53) - 1:
        p.error('Use a nonnegative JSON-safe integer for resume-add-input-tokens')
    if not 0 <= args.resume_add_tokens <= (1 << 53) - 1 or not 0 <= args.resume_add_rounds <= (1 << 53) - 1:
        p.error('Use nonnegative JSON-safe integers for resume-add-tokens and resume-add-rounds')
    if (not 1 <= args.proof_rounds <= (1 << 53) - 1 or args.proof_tokens is not None and args.proof_tokens < 512
            or not math.isfinite(args.proof_seconds) or args.proof_seconds <= 0
            or args.proof_solve_tokens < 128 or args.proof_verify_tokens < 128):
        p.error('Use a positive JSON-safe proof-rounds value, proof-tokens >= 512, finite proof-seconds > 0, and solve/verify limits >= 128')
    if remote_profile and max(args.predict, args.proof_solve_tokens, args.proof_verify_tokens) > MODEL_OUTPUT_TOKENS:
        p.error(f'Hosted chat, solve and verify limits cannot exceed {MODEL_OUTPUT_TOKENS} output tokens')
    if args.proof_repair_tokens is not None and not 128 <= args.proof_repair_tokens <= args.proof_solve_tokens:
        p.error('--proof-repair-tokens must be between 128 and --proof-solve-tokens')
    if args.proof_min_solve_tokens is not None and not 128 <= args.proof_min_solve_tokens <= (args.proof_repair_tokens or args.proof_solve_tokens):
        p.error('--proof-min-solve-tokens must be between 128 and the repair allowance')
    if args.proof_verify_temperature is not None and (not math.isfinite(args.proof_verify_temperature)
                                                      or not 0 <= args.proof_verify_temperature <= 2):
        p.error('--proof-verify-temperature must be between 0 and 2')
    if not math.isfinite(args.resume_add_seconds) or not 0 <= args.resume_add_seconds <= (1 << 53) - 1:
        p.error('Use finite, nonnegative resume-add-seconds within the JSON-safe range')
    args.research_seconds_explicit = any(value.split('=')[0] == '--research-seconds' for value in sys.argv[1:])
    args.research_tokens_explicit = any(value.split('=')[0] == '--research-tokens' for value in sys.argv[1:])
    args.proof_rounds_explicit = any(value.split('=')[0] == '--proof-rounds' for value in sys.argv[1:])
    args.proof_seconds_explicit = any(value.split('=')[0] == '--proof-seconds' for value in sys.argv[1:])
    args.research_rounds_explicit = any(value == '--research-rounds' or value.startswith('--research-rounds=') for value in sys.argv[1:])
    if (not 1 <= args.research_rounds <= (1 << 53) - 1 or args.research_tokens is not None and args.research_tokens < 1024
            or args.research_input_tokens is not None and args.research_input_tokens < 2048 or not math.isfinite(args.research_seconds)
            or args.research_seconds <= 0 or args.research_requests is not None and not 0 <= args.research_requests <= UNLIMITED_SOURCE
            or not 1000 <= args.research_chars <= UNLIMITED_SOURCE):
        p.error('Use positive JSON-safe research-rounds, research-tokens >= 1024, research-input-tokens >= 2048, positive finite research-seconds, nonnegative research-requests, and research-chars >= 1000 (safe integers)')
    host = urlparse(args.host)
    if host.scheme not in {'http', 'https'} or not host.hostname or host.username is not None or host.query or host.fragment:
        p.error('--host must be an http(s) model URL without credentials, query or fragment')
    if not args.allow_remote_model:
        try:
            local_host = host.hostname == 'localhost' or ipaddress.ip_address(host.hostname).is_loopback
        except ValueError:
            local_host = False
        if not local_host:
            p.error('A remote model host requires --allow-remote-model')
    if not 1 <= args.python_concurrency <= 8:
        p.error('Use python-concurrency from 1 to 8')
    if not 1 <= args.explore_samples <= MAX_EXPLORE_SAMPLES:
        p.error(f'Use explore-samples from 1 to {MAX_EXPLORE_SAMPLES}')
    if args.gui:
        if args.prompt is not None or args.resume is not None or args.research_resume is not None or args.output:
            p.error('--gui cannot be combined with --prompt, --resume, --research-resume or --output')
        if not 0 <= args.gui_port <= 65535:
            p.error('--gui-port must be between 0 and 65535')
        from .gui import serve
        try:
            return serve(args, desktop_command=desktop_command)
        except (OSError, ValueError) as e:
            print(f'Error: {e}', file=sys.stderr)
            return 2
    ui = UI(args.show_thinking)
    try:
        literature = LiteratureTools(args.workspace,
            max_requests=args.research_requests if args.research_requests is not None else UNLIMITED_SOURCE, max_chars=args.research_chars)
        workspace = Workspace(args.workspace, ui.approve, args.allow_python, literature=literature)
        sandbox = PythonSandbox.from_args(args)
        client = (Ollama(args.host, timeout=args.request_timeout) if args.backend == 'ollama'
                  else create_profile_client(args.api_profile, args.host, timeout=args.request_timeout) if args.backend == 'openai'
                  else create_client('llamacpp', args.host, timeout=args.request_timeout))
        if args.api_profile == 'mistral':
            args.model = client.initial_model(args.model, client.catalog)
            args = for_model(args, *client.model_capacity(args.model))
        agent = Agent(client, workspace, args.model, args.ctx, args.predict,
                      not args.no_think, args.mode, args.max_rounds,
                      seed=args.seed, temperature=args.temperature, top_p=args.top_p)
        agent.document_output_cap = args.specialist_output_tokens
        # The terminal keeps and reads no notes. It reads a project's notebook when a request names that project.
        from . import memory
        from .gui import projects

        def notebooks():
            try:
                return projects.list_projects(workspace.root)
            except (OSError, ValueError):  # a folder whose `projects` entry is not the interface's: no notebook
                return []
        workspace.notes = memory.Memory(workspace.root, workspace.root, others=notebooks, notes=False)
        agent.project_context = workspace.notes.others_context()
    except (AgentError, OSError, ValueError) as e:
        ui.say(str(e))
        return 2
    ui.say(f'╭─ SQUARE HARNESS · v{__version__}\n│ {agent.model} · {args.host}\n'
           f'│ Workspace: {workspace.root}\n│ Context {agent.ctx} · max output {agent.predict} · mode {agent.mode}\n'
           '│ Research: online · proof: solve → verify → repair\n'
           '╰─ /help for commands · proof progress saved automatically · manuscript edits require approval')
    if args.allow_python:
        ui.say('Python enabled: each snippet requires approval and runs with your account permissions.')
    model_checked = False
    proof_running = False
    research_running = False
    last_proof_id = ''
    last_research_id = ''
    last_job_status = None
    one_shot = args.prompt is not None or args.resume is not None or args.research_resume is not None

    def fresh_library():
        # Every new job starts with fresh source counters and its own request scope.
        nonlocal literature
        literature = LiteratureTools(workspace.root,
            max_requests=args.research_requests if args.research_requests is not None else UNLIMITED_SOURCE, max_chars=args.research_chars)
        workspace.literature = literature
        workspace.web = WebTools(literature)
        workspace.checker = None
        workspace.reset_file_selection()

    def ensure_model():
        nonlocal model_checked
        if not model_checked:
            models = client.models()
            if agent.model not in models:
                hint = (f'Run: ollama pull {agent.model}' if args.backend == 'ollama'
                        else 'Start vLLM with this --served-model-name, or choose an available model ID.')
                raise AgentError(f'Model {agent.model!r} is not served. Available: {", ".join(models) or "none"}\n' + hint)
            model_checked = True

    def unpinned_files(query):
        pinned = {str(Path(f)) for f in args.proof_file}
        names = dict.fromkeys(re.findall(r'(?<![\w/])[\w./-]+\.(?:tex|md|txt|pdf)\b', query))
        found = []
        for name in names:
            try:
                if name not in pinned and workspace.path(name, pdf=True).is_file():
                    found.append(name)
            except (OSError, ValueError):
                continue
        return found

    def proof_result(result):
        nonlocal last_proof_id, last_job_status
        last_job_status = result['status']
        last_proof_id = result['id']
        ui.say(f'\nProof {result["id"]} · {result["status"]}')
        if result.get('answer'):
            ui.say(result['answer'])
            ui.say(f'Selected answer: {result["proof_path"]}')
        if result.get('report'):
            ui.say(result['report'])
        ui.say('A model review is not a mathematical certificate. See the report for unresolved issues.')
        ui.say(f'Report: {Path(result["directory"]) / "report.md"}')
        if result['status'] in {'ready', 'running', 'waiting_for_evidence', 'paused', 'interrupted', 'error'}:
            ui.say(f'Saved job: /resume {result["id"]} (uses the remaining original budget)')
        else:
            ui.say(f'Inspect: /proof-report {result["id"]}. A new /prove starts a separate job.')

    def review_concurrency():
        # Independent review calls run together only on a server that batches requests (vLLM).
        return args.assistant_concurrency if args.backend == 'openai' else 1

    def research_result(result, export=True):
        nonlocal last_research_id, last_job_status
        last_job_status = result['status']
        last_research_id = result['id']
        ui.say(f'\nResearch {result["id"]} · {result["status"]}')
        ui.say(result['report'])
        ui.say(f'Markdown report: {Path(result["directory"]) / "report.md"}')
        if result['status'] in {'paused', 'error', 'running'}:
            ui.say(f'Resume: /research-resume {result["id"]}')
        if args.output and export:
            dest = workspace.path(args.output)
            if dest.suffix.lower() != '.md':
                raise ValueError('--output must be a workspace-relative .md file')
            if dest.exists() and not ui.approve(f'Overwrite report {dest}?'):
                ui.say('Export skipped; the saved report is still available above.')
                return
            dest = workspace.path(args.output)
            dest.parent.mkdir(parents=True, exist_ok=True)
            evidence_folder = os.path.relpath(Path(result['directory']) / 'artifacts', dest.parent)
            exported = result['report'].replace('](artifacts/', '](' + quote(evidence_folder, safe='/') + '/')
            dest.write_text(exported, encoding='utf-8')
            ui.say(f'Exported {dest}')

    sandbox_noted = False

    def bind_numerics(mode):
        """This turn's sandbox binding, chosen here, never by the model."""
        nonlocal sandbox_noted
        skill = SANDBOX_MODES.get(mode)
        if skill:
            try:  # The user's own /python-lab.
                return sandbox.bind(skill, workspace.root, explicit=True, approve=ui.approve)
            except SandboxUnavailable as exc:
                raise ValueError(f'{skill} needs the Python sandbox. {exc}') from None
        if mode not in ('explore', 'prove'):
            return None
        session = sandbox.automatic_session(workspace.root, ctx=agent.ctx)
        if session is None and sandbox.enabled and sandbox.automatic and not sandbox_noted:
            sandbox_noted = True
            reason = sandbox.unavailable() or 'the numerical skill is unavailable'
            ui.say(f'Note: automatic numerical checks are off: {reason}')
        return session

    def chat(target, query, *, instruction=None):
        workspace.numerics = bind_numerics(target.mode)
        try:
            return target.run(query, ui.emit, instruction=instruction)
        finally:
            workspace.numerics = None

    def run_query(query):
        nonlocal proof_running, last_proof_id, research_running, last_research_id
        workspace.numerics = None
        fresh_library()

        def prepare_model():
            from .proof_routing import resolve_source_scope
            ensure_model()
            # Saved research and proof jobs bind their own exact source records.
            return resolve_source_scope(agent, query)

        if agent.mode == 'prove':
            if args.output:
                raise ValueError('--output is for literature/referee reports; proof reports save automatically')
            if args.proof_tokens is not None and args.proof_tokens < (args.proof_min_solve_tokens or MIN_PROOF_REVIEW_TOKENS) + MIN_PROOF_REVIEW_TOKENS:
                raise ValueError('The proof token allowance must cover the solver and verifier minimums.')
            unpinned = unpinned_files(query)
            if unpinned:
                ui.say('These workspace files are mentioned but have not been pinned: '
                       + ', '.join(unpinned) + '. Relaunch with --proof-file to include them.')
            prepare_model()
            last_proof_id = ''
            proof_running = True
            workspace.numerics = bind_numerics('prove')
            runner = ProofRunner(agent, ui.emit, evidence_coordinator=True, review_concurrency=review_concurrency())
            result = runner.start(query, max_rounds=args.proof_rounds,
                max_tokens=args.proof_tokens, max_seconds=args.proof_seconds,
                max_predict=args.proof_solve_tokens, verify_tokens=args.proof_verify_tokens,
                min_solve_tokens=args.proof_min_solve_tokens, repair_tokens=args.proof_repair_tokens,
                verify_temperature=args.proof_verify_temperature, source_files=args.proof_file)
            result = complete_proof_evidence(runner, result)
            proof_running = False
            proof_result(result)
            agent.history.extend([{'role': 'user', 'content': query},
                                  {'role': 'assistant', 'content': result.get('answer') or result.get('report', '')}])
        elif agent.mode in {'literature', 'referee', 'detailed_review', 'typo_check', 'quick_review'}:
            if args.output and workspace.path(args.output).suffix.lower() != '.md':
                raise ValueError('--output must be a workspace-relative .md file')
            prepare_model()
            research_running = True
            last_research_id = ''
            if agent.mode == 'literature':
                runner, kind = ReviewRunner(agent, ui.emit, concurrency=review_concurrency()), 'literature'
            else:
                variant = {'referee': 'review', 'detailed_review': 'review', 'typo_check': 'typos',
                           'quick_review': 'quick'}[agent.mode]
                runner, kind = review_runner(variant)(agent, ui.emit, concurrency=review_concurrency()), 'referee'
                runner.sandbox = sandbox  # the Review's referees compute in the sandbox (policy "review")
            result = runner.start(query, kind=kind,
                source_files=args.research_file, max_rounds=args.research_rounds,
                max_tokens=args.research_tokens if not remote_profile or args.research_tokens_explicit else None,
                max_input_tokens=args.research_input_tokens,
                max_seconds=args.research_seconds if args.research_seconds_explicit or
                    (agent.mode != 'literature' and not remote_profile) else None,
                max_requests=args.research_requests if args.research_requests is not None else UNLIMITED_SOURCE,
                max_chars=args.research_chars)
            research_running = False
            research_result(result)
            agent.history.extend([{'role': 'user', 'content': query}, {'role': 'assistant', 'content': result.get('answer') or result.get('report', '')}])
        elif agent.mode == 'check':
            prepare_model()
            runner = CheckRunner(agent, ui.emit)
            result = runner.start(query, lookup='auto', source_files=args.research_file,
                                  max_tokens=args.research_tokens, max_input_tokens=args.research_input_tokens,
                                  max_seconds=args.research_seconds if args.research_seconds_explicit else None,
                                  max_requests=args.research_requests, max_chars=args.research_chars)
            ui.say('\n' + (runner.state.get('answer') or runner._compose()))
            ui.say(f'Check {result["id"]} · {result["status"]} · log: {Path(result["directory"]) / "report.md"}')
            agent.history.extend([{'role': 'user', 'content': query}, {'role': 'assistant', 'content': runner.state.get('answer', '')}])
        elif agent.mode == 'writeup':
            if args.output and workspace.path(args.output).suffix.lower() != '.tex':
                raise ValueError('For a write-up, --output names the new .tex file')
            runner = WriteupRunner(agent, ui.emit)
            selected = args.research_file or runner._inferred_sources(query)
            convert = not args.template_file and markdown_conversion_request(query, selected)
            if not convert:
                if query.strip() == '/convert-markdown':
                    raise ValueError('Select one Markdown --research-file and no template for local conversion.')
                prepare_model()
            research_running = True
            last_research_id = ''
            result = runner.start(query, source_files=selected if convert else args.research_file,
                writeup_operation='convert_markdown' if convert else None,
                template_files=args.template_file, output=args.output or '',
                max_rounds=args.research_rounds,
                max_tokens=args.research_tokens if not remote_profile or args.research_tokens_explicit else None,
                max_input_tokens=args.research_input_tokens,
                max_seconds=args.research_seconds if not remote_profile or args.research_seconds_explicit else None,
                max_requests=args.research_requests if args.research_requests is not None else UNLIMITED_SOURCE, max_chars=args.research_chars)
            research_running = False
            research_result(result, export=False)
        else:
            if args.output:
                raise ValueError('--output is for literature/referee reports')
            if prepare_model() == 'given_sources_only':
                from .source_tasks import restrict
                restrict(workspace.literature, 'given_sources_only', args.research_file)
                workspace.pin_files(args.research_file, selected_only=True)
            workspace.checker = nested_checker(agent, ui.emit, request=query) if workspace.literature.online else None
            chat(agent, query)

    while True:
        try:
            query = (('/resume ' + args.resume) if args.resume is not None else
                     ('/research-resume ' + args.research_resume) if args.research_resume is not None else
                     args.prompt if args.prompt is not None else ui.ask(f'\n{agent.mode}> ').strip())
            if not query:
                if one_shot:
                    return 0
                continue
            if query.startswith('/'):
                command, _, rest = query.partition(' ')
                rest = rest.strip()
                if command in ('/quit', '/exit'):
                    return 0
                if command == '/help':
                    ui.say(HELP)
                elif command == '/clear':
                    agent.history = []
                    ui.say('Conversation cleared.')
                elif command in ('/investigate', '/investigations', '/investigate-resume', '/investigate-report'):
                    from .terminal_investigation import command as investigation_command
                    last_job_status = investigation_command(command, rest, args, ui)
                elif command == '/skills':
                    for name in ('check', 'literature', 'review', 'typo-check', 'review-quick', 'writeup'):
                        ui.say(f'{name}: {Path(__file__).parent / "skills" / name / "SKILL.md"}')
                    for skill in skill_catalog.catalog():
                        how = ({'tikz': '@tikz in the web app only'}.get(skill.name, '/python-lab only')
                               if skill.invocation == 'explicit' else 'automatic in Exploration, Proof and /review')
                        ui.say(f'{skill.name} ({how}): {Path(__file__).parent / "skills" / skill.name / "SKILL.md"}')
                elif command == '/experiments':
                    from .numerics.artifacts import ExperimentStore
                    records = ExperimentStore(workspace.root).list(limit=30)
                    for item in records:
                        ui.say(f'{item["id"]}  {item["skill"]:<24} {item["status"]:<12} {item.get("purpose") or ""}')
                    if not records:
                        ui.say('No sandbox experiments in this workspace.')
                elif command == '/convert-markdown' and not rest:
                    agent.mode = 'writeup'
                    run_query(command)
                elif command == '/compile':
                    if not rest and not last_research_id:
                        raise ValueError('Supply a saved write-up ID. Use /researches to list jobs.')
                    runner = WriteupRunner(agent, ui.emit)
                    result = runner.compile_saved(rest or last_research_id, str(uuid.uuid4()))
                    ok = runner.state['compile_attempts'][-1].get('ok')
                    last_job_status = 'complete' if ok else 'error'
                    pdf = delivery_folder(runner.directory, runner.state) / 'compiled.pdf'
                    ui.say(f"Compiled PDF: {pdf}" if ok else result['compile_answer'])
                elif command == '/researches':
                    jobs = ResearchRunner.list(workspace.root)
                    if not jobs:
                        ui.say('No saved literature/referee jobs in this workspace.')
                    for job in jobs:
                        ui.say(f'{job["id"]} · {job["status"]} · {job.get("kind", "research")} · {job.get("goal", "")[:160]}')
                elif command == '/research-report':
                    if not rest and not last_research_id:
                        raise ValueError('Supply a research job ID; use /researches to list jobs')
                    result = ResearchRunner.inspect(workspace.root, rest or last_research_id)
                    research_result(result, export=result.get('kind') != 'writeup')
                elif command == '/research-resume':
                    if not rest and not last_research_id:
                        raise ValueError('Supply a research job ID; use /researches to list jobs')
                    research_running = True
                    fresh_library()
                    job_id = rest or last_research_id
                    check_job = (workspace.root / '.mathagent' / 'checks' / job_id).is_dir()
                    saved = (CheckRunner if check_job else ResearchRunner).inspect(workspace.root, job_id)
                    writeup = saved.get('kind') == 'writeup'
                    variant = variant_for_state(saved)
                    if check_job:
                        runner = CheckRunner(agent, ui.emit)
                    elif variant:
                        runner = runner_for_state(saved)(agent, ui.emit, concurrency=review_concurrency())
                        runner.sandbox = sandbox
                    elif saved.get('pipeline') in (ReviewRunner.PIPELINE, ReviewRunner.LEGACY_PIPELINE):
                        # An old reading list stays readable; the runner refuses to resume it.
                        runner = ReviewRunner(agent, ui.emit, concurrency=review_concurrency())
                    else:
                        runner = (WriteupRunner if writeup else ResearchRunner)(agent, ui.emit)
                    extra = {k: v for k, v in (('additional_seconds', args.resume_add_seconds),
                                               ('additional_tokens', args.resume_add_tokens),
                                               ('additional_input_tokens', args.resume_add_input_tokens)) if v}
                    result = runner.resume(job_id, **extra)
                    research_running = False
                    model_checked = False
                    research_result(result, export=not writeup)
                elif command in {'/' + m for m in MODES if m not in NOT_COMMANDS} or command in COMMAND_ALIASES:
                    agent.mode = COMMAND_ALIASES.get(command, command[1:])
                    ui.say('Mode: ' + agent.mode)
                    if rest:
                        run_query(rest)
                elif command == '/record':
                    from .gui import store as gui_store
                    from . import project_index
                    # As in the Evidence tab, list what a reader can use.
                    if not rest or rest == 'all':
                        view = gui_store.index_view(workspace.root, all_scopes=rest == 'all', findings=True)
                    else:
                        try:
                            view = gui_store.index_view(workspace.root, chat=rest, findings=True)
                        except gui_store.NotFound:
                            try:
                                view = gui_store.index_view(workspace.root, project=rest, findings=True)
                            except gui_store.NotFound:
                                raise ValueError('Unknown chat or project') from None
                    ui.say(project_index.render(view))
                elif command == '/proofs':
                    jobs = ProofStore.list(workspace.root)
                    if not jobs:
                        ui.say('No saved proof jobs in this workspace.')
                    for job in jobs:
                        goal = ' '.join(job['goal'].split())
                        ui.say(f'{job["id"]} · {job["status"]} · rounds {job.get("rounds_started", 0)} · {goal[:160]}')
                elif command in ('/proof-report', '/ledger'):
                    show_ledger(ui, select_proof(workspace.root, rest or last_proof_id))
                elif command == '/resume':
                    store = select_proof(workspace.root, rest or last_proof_id)
                    last_proof_id = store.state['id']
                    proof_running = True
                    fresh_library()
                    # The runner restores the saved model/settings; do not
                    # validate an unrelated CLI default model before resuming.
                    resume_agent = copy.copy(agent)
                    resume_agent.client = copy.copy(agent.client)
                    workspace.numerics = bind_numerics('prove')
                    runner = ProofRunner(resume_agent, ui.emit, evidence_coordinator=True, review_concurrency=review_concurrency())
                    result = runner.resume(
                        last_proof_id, add_tokens=args.resume_add_tokens, add_seconds=args.resume_add_seconds,
                        add_rounds=args.resume_add_rounds)
                    result = complete_proof_evidence(runner, result)
                    proof_running = False
                    model_checked = False
                    proof_result(result)
                    agent.history.extend([{'role': 'user', 'content': store.state['goal']},
                                          {'role': 'assistant', 'content': result.get('answer') or result.get('report', '')}])
                elif command == '/think' and rest in ('on', 'off'):
                    agent.think = rest == 'on'
                    ui.say('Chat thinking: ' + rest + '. Proof mode always keeps thinking enabled.')
                elif command == '/context':
                    ctx = int(rest)
                    if ctx <= agent.predict + 1024:
                        raise ValueError('Context must exceed output budget + 1024')
                    agent.ctx = ctx
                    ui.say(f'Context set to {ctx}; applied on next request. Larger context needs more memory.')
                elif command == '/status':
                    ui.say(json.dumps({'model': agent.model, 'context': agent.ctx, 'predict': agent.predict,
                                       'backend': args.backend, 'seed': agent.seed,
                                       'temperature': agent.temperature, 'top_p': agent.top_p,
                                       'proof_solve_tokens': args.proof_solve_tokens,
                                       'proof_verify_tokens': args.proof_verify_tokens,
                                       'proof_tokens': args.proof_tokens,
                                       'think': agent.think, 'mode': agent.mode,
                                       'online': literature.online, 'literature_usage': literature.stats,
                                       'last_request': agent.last_stats}, indent=2))
                elif command == '/save':
                    dest = workspace.path(rest or 'mathagent-transcript.json')
                    if dest.exists() and not ui.approve(f'Overwrite {dest}?'):
                        if one_shot:
                            return 0
                        continue
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    dest.write_text(json.dumps({'version': 1, 'model': agent.model, 'mode': agent.mode,
                        'backend': args.backend, 'seed': agent.seed, 'temperature': agent.temperature, 'top_p': agent.top_p,
                        'context': agent.ctx, 'predict': agent.predict, 'think': agent.think,
                        'messages': agent.history}, ensure_ascii=False, indent=2), encoding='utf-8')
                    ui.say(f'Saved {dest}')
                elif command == '/paste':
                    ui.say('Enter multiline text. Type /end on its own line to submit.')
                    lines = []
                    while True:
                        line = ui.ask('… ')
                        if line == '/end':
                            break
                        lines.append(line)
                    if lines:
                        run_query('\n'.join(lines))
                elif command == '/review':
                    if not agent.history:
                        raise ValueError('Ask a question first')
                    last_user = next(m['content'] for m in reversed(agent.history) if m['role'] == 'user')
                    last_answer = agent.history[-1]['content']
                    reviewer = copy.copy(agent)
                    reviewer.mode, reviewer.history = 'explore', []
                    ensure_model()
                    ui.say('Fresh-context model critique; this is not formal verification.')
                    result = chat(reviewer, 'Audit this proposed answer. Re-read relevant files if needed.\n'
                                          f'QUESTION:\n{last_user}\n\nANSWER:\n{last_answer}', instruction=FRESH_REVIEW)
                    agent.history.extend([{'role': 'user', 'content': 'Critique the preceding answer.'},
                                          {'role': 'assistant', 'content': result}])
                    agent.last_stats = reviewer.last_stats
                else:
                    ui.say('Unknown command or invalid argument. Use /help.')
            else:
                run_query(query)
            if one_shot:
                if last_job_status in ('paused', 'interrupted'):
                    return 130
                return 0 if last_job_status in (None, 'candidate_complete', 'complete', 'reviewed', 'listed', 'answered') else 1
        except KeyboardInterrupt:
            ui.stop()
            if proof_running:
                ui.say('\nProof interrupted. Completed checkpoints and the original budget are saved.')
                try:
                    store = select_proof(workspace.root, last_proof_id)
                    last_proof_id = store.state['id']
                    ui.say(f'Resume: /resume {last_proof_id}\nProof directory: {store.directory}')
                except (OSError, ValueError):
                    ui.say('Use /proofs to inspect saved jobs; initialization may have stopped before creating a checkpoint.')
                proof_running = False
            elif research_running:
                ui.say('\nResearch interrupted. Saved evidence, budgets and partial report remain in .mathagent/research/.')
                ui.say('Use /researches to find its ID, then /research-resume <id>.')
                research_running = False
            else:
                ui.say('\nCancelled. Unfinished chat turn discarded; previously approved actions remain.')
            if one_shot:
                return 130
        except EOFError:
            ui.stop()
            return 0
        except (AgentError, OSError, ValueError) as e:
            ui.stop()
            ui.say(f'Error: {e}')
            if proof_running:
                ui.say('Saved proof checkpoints remain available through /proofs, /proof-report and /resume.')
                proof_running = False
            if research_running:
                ui.say('Saved research evidence and partial reports remain available through /researches.')
                research_running = False
            if one_shot:
                return 1
