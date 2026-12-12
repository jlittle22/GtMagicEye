#!/usr/bin/env python3
"""
GrassTouchersUserscript (GT Magic Eye) Multi-Agent Synchronized Deploy & Ship Barrier (`deploy-sync.py`)

Stdlib-only Python 3 coordinator backing `./deploy` and `./deploy.sh`.
Provides:
  - Worktree-shared atomic cohort voting (`--intend-to-vote`, `--vote-deploy`,
    `--vote-clear`, `--remove-intend-to-vote`, `--heartbeat`)
  - Two-lock kernel concurrency (`state.lock` + `deploy.lock`) with automatic
    `SIGKILL` dead-deployer recovery
  - Zero-polling kernel `flock` + Linux `inotify` (`IN_MOVED_TO`) waiting
    (`--wait`, `--wait-for`)
  - Autonomous root-cause diagnostics (`--status` table + `--json`)
  - Democratic strict-majority kick-voting (`--vote-kick`, `--vote-keep`,
    `--vote-kick-clear`; tie breaks in defender's favor)
  - Target union calculation with strict `staging` -> smoke-test -> `prod` deploy order
  - Mandatory verification gates (`typecheck`, `lint`, `test`, `build`) enforced under `deploy.lock`
  - Post-deploy live HTTP smoke check per target (aborts `prod` if `staging` fails)
"""

from __future__ import annotations

import ctypes
import ctypes.util
import datetime as dt
import errno
import fcntl
import json
import math
import os
import re
import select
import shlex
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# ---------------------------------------------------------------------------
# Constants & Exit Codes
# ---------------------------------------------------------------------------

EXIT_OK = 0
EXIT_USAGE = 1
EXIT_DEPLOY_FAILED = 2
EXIT_COHORT_ACTIVE = 3
EXIT_LOCKED = 4
EXIT_TIMEOUT = 5

VALID_TARGETS = ("staging", "prod", "all")
TARGET_ORDER = ("staging", "prod")
DEFAULT_TARGET = "staging"
AGENT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")

GCP_PROJECT = "grass-touchers-b9882344"
GCP_REGION = "us-west1"

SERVICE_URLS = {
    "staging": "https://grass-touchers-staging-543290570164.us-west1.run.app",
    "prod": "https://magiceye.grasstouchers.gg",
}

LOCAL_IP_RE = re.compile(
    r"https?://(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)",
    re.IGNORECASE,
)

EPHEMERAL_PROCS = {
    "deploy.sh",
    "deploy",
    "deploy-sync.py",
    "bash",
    "sh",
    "dash",
    "zsh",
    "env",
}

MAX_RECENT_KICKS = 20

HELP_TEXT = """\
GT Magic Eye Synchronized Multi-Agent Deploy Tool (`./deploy` / `./deploy.sh`)

Coordinates parallel AI agents and humans shipping to Cloud Run so work ships
atomically in safe staging-first order (`staging` -> live smoke-test -> `prod`)
with zero race conditions, zero partial deploys, and zero busy-polling.

STANDARD AGENT LIFECYCLE
  1. Register when starting work (blocks peers from shipping underneath you):
       ./deploy --intend-to-vote --agent <id> --target <staging|prod|all> --note "<task>"

  2. Optional liveness check-in during long tasks (prevents STALE flags):
       ./deploy --heartbeat --agent <id> --note "<progress>"

  3. Vote ready after passing ALL required verifications (typecheck/lint/test/build/browser/perf):
       ./deploy --vote-deploy --agent <id> --target <staging|prod|all>
     - Immediate return by default (`0` = vote recorded or unanimous deploy succeeded).
     - Add `--wait` and run as a background command to sleep at 0% CPU until the
       cohort's atomic deploy finishes (harness wakes you automatically on exit!):
       ./deploy --vote-deploy --agent <id> --wait

  4. Need to keep editing after voting? Retract vote while STAYING in cohort:
       ./deploy --vote-clear --agent <id>

  5. Aborting / leaving the deploy batch completely (unblocks ready peers):
       ./deploy --remove-intend-to-vote --agent <id>
     (If remaining peers are non-empty and 100% voted ready, triggers deploy
     automatically unless `--no-deploy` is passed.)

AUTONOMOUS STUCK-AGENT ROOT CAUSE & MAJORITY KICK-VOTING
  Agents are expected to diagnose and resolve stuck/crashed peers autonomously
  before escalating to a human:

  1. Inspect live cohort health (PID liveness, worktree, dirty files, idle time):
       ./deploy --status
       ./deploy --status --json

  2. Root-cause non-voting peers from the table:
       - `DEAD_PROC` (host PID dead / worktree deleted) -> clearly crashed/abandoned.
       - `STALE`     (idle >= 45m, configurable via GTME_DEPLOY_STALE_MINUTES) -> likely stuck.
       - `ACTIVE`    (PID alive, recently active) -> still working; wait unless confirmed wedged.

  3. Propose or join a democratic majority kick vote against stuck/dead peer(s):
       ./deploy --vote-kick <target-id> --agent <my-id> --reason "Owner PID dead; idle 50m"
     - Strict majority required: `votesFor > N / 2` (i.e. `floor(N / 2) + 1`).
     - Tie breaks in the DEFENDER'S favor (e.g. N=2 needs 2 [1-1 tie keeps defender;
       ask human `--drop-agent`], N=3 needs 2, N=4 needs 3, N=5 needs 3).
     - Multiple stuck peers can have open kick proposals simultaneously; evicting one
       re-evaluates remaining proposals against the new cohort size `N'`.
     - If surviving peers are non-empty and 100% voted ready, atomic deploy triggers
       immediately (unless `--no-deploy` is passed).

  4. Defend yourself or oppose a kick (also refreshes your liveness timestamp):
       ./deploy --vote-keep <target-id> --agent <my-id> --reason "Still running perf probe"
       ./deploy --vote-kick <target-id> --agent <my-id> --against --reason "Still working"
     Retract your kick/keep vote:
       ./deploy --vote-kick-clear <target-id> --agent <my-id>

ZERO-POLLING WAITING & DEPLOY LOCKS
  While an atomic deploy runs, `deploy.lock` is held and mutating commands return
  immediately with exit code 4 (`LOCKED`). Never poll in a shell `sleep` loop!
  Instead, run a blocking wait as a background command (0% CPU kernel wakeup):
    ./deploy --wait-for unlock [--timeout <sec>]
    ./deploy --wait-for deploy [--timeout <sec>]
    ./deploy --intend-to-vote --agent <id> --wait [--timeout <sec>]

LEGACY DIRECT DEPLOYS & HUMAN OPERATOR OVERRIDES
  ./deploy [staging|prod|all] [--force] [--wait]
      Direct solo deploy (blocked with exit 3 if agents are registered unless `--force`;
      `--force` deploys immediately while preserving registered agents; blocked with
      exit 4 if a deploy is already running). Always deploys `staging` + smoke-test
      before `prod`.
  ./deploy --drop-agent <id> [--no-deploy]   Operator override: remove dead/abandoned agent
  ./deploy --force-reset                     Operator override: clear cohort & wake waiters

COMMON OPTIONS
  --agent <id>        Agent slug `[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}` (or env GTME_AGENT_ID)
  --target <t>        Deploy target: `staging` (default), `prod`, or `all`
  --note "<text>"     Short description of your task shown in `--status`
  --reason "<text>"   Reason recorded on kick/keep votes
  --pid <int>         Explicit host/owner PID to monitor for liveness (auto-detected if omitted)
  --wait              If locked (or waiting on peers for `--vote-deploy`), block until done
  --timeout <sec>     Optional timeout in seconds for `--wait` / `--wait-for` (exits 5)
  --no-deploy         With `--remove-intend-to-vote`, `--vote-kick`, or `--drop-agent`:
                      skip auto-triggering deploy even if remaining cohort is 100% voted
  --json              Emit single machine-readable JSON object on stdout
  -h, --help          Show this help text

EXIT CODES
  0  OK            Action succeeded (registered, voted, cleared, removed, kicked, or deployed)
  1  USAGE_ERROR   Invalid arguments, missing/unregistered agent, or invalid proposal
  2  DEPLOY_FAILED Verification gate, Cloud Run deploy, or live smoke check failed
  3  COHORT_ACTIVE Legacy direct deploy refused because >= 1 agents are registered
  4  LOCKED        Active deploy holds `deploy.lock` (use `--wait` or `--wait-for unlock`)
  5  TIMEOUT       `--wait` or `--wait-for` exceeded `--timeout`

SHARED STATE & DOCS
  State dir : `<git-common-dir>/gtme-deploy-sync/` (shared across root & `.agents/worktrees/*`)
  Env vars  : `GTME_AGENT_ID`, `GTME_DEPLOY_STALE_MINUTES` (default 45), `GTME_DEPLOY_SYNC_DIR`
  Full guide: `docs/sdlc/DEPLOY_SYNC.md`
"""


class CorruptStateError(Exception):
    pass


class WaitTimeoutError(Exception):
    pass


# ---------------------------------------------------------------------------
# Time, Formatting & Git/Host Helpers
# ---------------------------------------------------------------------------


def now_utc() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def now_iso() -> str:
    return now_utc().strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_iso(ts: Optional[str]) -> Optional[dt.datetime]:
    if not ts:
        return None
    try:
        if ts.endswith("Z"):
            ts = ts[:-1] + "+00:00"
        return dt.datetime.fromisoformat(ts)
    except ValueError:
        return None


def fmt_duration(seconds: Optional[int]) -> str:
    if seconds is None or seconds < 0:
        return "-"
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m"
    hours = seconds // 3600
    mins = (seconds % 3600) // 60
    return f"{hours}h{mins:02d}m"


def get_stale_seconds() -> int:
    raw = os.environ.get("GTME_DEPLOY_STALE_MINUTES", "45").strip()
    try:
        mins = float(raw)
        if not math.isfinite(mins) or mins <= 0:
            return 45 * 60
        return max(1, int(mins * 60))
    except (ValueError, OverflowError):
        return 45 * 60


def get_repo_root() -> Path:
    env_root = os.environ.get("GTME_REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()
    return Path(__file__).resolve().parent.parent.parent


def resolve_sync_dir(repo_root: Path) -> Path:
    override = os.environ.get("GTME_DEPLOY_SYNC_DIR", "").strip()
    if override:
        p = Path(override).resolve()
        p.mkdir(parents=True, exist_ok=True)
        return p

    try:
        res = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "--git-common-dir"],
            capture_output=True,
            text=True,
            timeout=2.0,
            check=True,
        )
        raw_dir = res.stdout.strip()
        common_dir = Path(raw_dir)
        if not common_dir.is_absolute():
            common_dir = (repo_root / common_dir).resolve()
        sync_dir = common_dir / "gtme-deploy-sync"
    except Exception:
        sync_dir = repo_root / ".git" / "gtme-deploy-sync"

    sync_dir.mkdir(parents=True, exist_ok=True)
    return sync_dir


def get_git_branch(cwd: str) -> Optional[str]:
    if not cwd or not os.path.isdir(cwd):
        return None
    try:
        res = subprocess.run(
            ["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=True,
        )
        branch = res.stdout.strip()
        return branch or None
    except Exception:
        return None


def get_git_dirty_count(cwd: str) -> Optional[int]:
    if not cwd or not os.path.isdir(cwd):
        return None
    try:
        res = subprocess.run(
            ["git", "-C", cwd, "status", "--porcelain"],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=True,
        )
        lines = [ln for ln in res.stdout.splitlines() if ln.strip()]
        return len(lines)
    except Exception:
        return None


def read_proc_stat(pid: int) -> Optional[Tuple[str, str, int]]:
    """Return (comm, state_char, ppid) from Linux /proc/<pid>/stat, or None."""
    try:
        raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        lparen = raw.find("(")
        rparen = raw.rfind(")")
        if lparen == -1 or rparen == -1 or rparen <= lparen:
            return None
        comm = raw[lparen + 1 : rparen]
        rest = raw[rparen + 2 :].split()
        if len(rest) < 2:
            return None
        state_char = rest[0]
        ppid = int(rest[1])
        return comm, state_char, ppid
    except Exception:
        return None


def is_ephemeral_proc(comm: str) -> bool:
    return comm in EPHEMERAL_PROCS or comm.startswith("python")


def detect_owner_process(explicit_pid: Optional[int] = None) -> Tuple[Optional[int], str]:
    """Identify the nearest long-lived host/agent process owning this invocation."""
    if explicit_pid is not None:
        if explicit_pid <= 0:
            return None, "unknown"
        stat = read_proc_stat(explicit_pid)
        return explicit_pid, (stat[0] if stat else "unknown")

    cur = os.getppid()
    last_valid: Tuple[Optional[int], str] = (cur if cur > 1 else None, "unknown")
    for _ in range(10):
        if cur <= 1:
            break
        stat = read_proc_stat(cur)
        if not stat:
            break
        comm, _state, ppid = stat
        last_valid = (cur, comm)
        if not is_ephemeral_proc(comm):
            return cur, comm
        if ppid <= 1 or ppid == cur:
            break
        cur = ppid
    return last_valid


def is_pid_alive(pid: Optional[int]) -> Optional[bool]:
    if pid is None or pid <= 1:
        return None
    stat = read_proc_stat(pid)
    if stat is not None:
        # Treat zombie ('Z') and dead ('X'/'x') processes as dead
        return stat[1] not in ("Z", "X", "x")
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return False


def validate_agent_id(agent: Optional[str]) -> str:
    val = (agent or os.environ.get("GTME_AGENT_ID", "")).strip()
    if not val:
        raise ValueError("Missing required --agent <id> (or set GTME_AGENT_ID).")
    if not AGENT_ID_RE.match(val):
        raise ValueError(
            f"Invalid agent ID {val!r}. Must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{{0,63}}$."
        )
    return val


def validate_target(target: Optional[str], default: str = DEFAULT_TARGET) -> str:
    val = (target or default).strip().lower()
    if val not in VALID_TARGETS:
        raise ValueError(f"Invalid target {val!r}. Expected one of: {', '.join(VALID_TARGETS)}.")
    return val


# ---------------------------------------------------------------------------
# Locking & Atomic State Persistence
# ---------------------------------------------------------------------------


class StateLock:
    """Short-lived exclusive flock mutex protecting `state.json` mutations."""

    def __init__(self, sync_dir: Path) -> None:
        self.path = sync_dir / "state.lock"
        self.fd: Optional[int] = None

    def __enter__(self) -> "StateLock":
        self.fd = os.open(str(self.path), os.O_CREAT | os.O_RDWR, 0o664)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        if self.fd is not None:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
            finally:
                os.close(self.fd)
                self.fd = None


def try_acquire_deploy_lock(sync_dir: Path) -> Optional[int]:
    """Non-blocking exclusive acquire of `deploy.lock`. Returns fd or None if busy."""
    lock_path = sync_dir / "deploy.lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o664)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BlockingIOError:
        os.close(fd)
        return None
    except OSError as exc:
        os.close(fd)
        if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
            return None
        raise


def release_deploy_lock(fd: Optional[int]) -> None:
    if fd is None:
        return
    try:
        fcntl.flock(fd, fcntl.LOCK_UN)
    finally:
        os.close(fd)


def is_deploy_lock_held(sync_dir: Path) -> bool:
    """
    Non-intrusive read-probe using `LOCK_SH | LOCK_NB`.
    Returns True if and only if an active deployer holds `LOCK_EX` on `deploy.lock`;
    never blocks or collides with concurrent status readers or waking waiters.
    """
    lock_path = sync_dir / "deploy.lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o664)
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except BlockingIOError:
        return True
    except OSError as exc:
        if exc.errno in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
            return True
        raise
    finally:
        os.close(fd)


def wait_for_deploy_unlock(sync_dir: Path, deadline: Optional[float]) -> bool:
    """Block in kernel sleep (`flock LOCK_SH`, 0% CPU) until `deploy.lock` is released."""
    lock_path = sync_dir / "deploy.lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o664)

    def _on_alarm(_signum: int, _frame: Any) -> None:
        raise WaitTimeoutError("Timed out waiting for deploy lock to release.")

    prev_handler = None
    try:
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            prev_handler = signal.signal(signal.SIGALRM, _on_alarm)
            signal.siginterrupt(signal.SIGALRM, True)
            signal.setitimer(signal.ITIMER_REAL, max(0.001, remaining))
        fcntl.flock(fd, fcntl.LOCK_SH)
        # Disarm alarm BEFORE exiting try block so late SIGALRM cannot escape `finally`!
        if prev_handler is not None:
            signal.setitimer(signal.ITIMER_REAL, 0)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return True
    except WaitTimeoutError:
        return False
    finally:
        if prev_handler is not None:
            signal.setitimer(signal.ITIMER_REAL, 0)
            signal.signal(signal.SIGALRM, prev_handler)
        os.close(fd)


class DirChangeWatcher:
    """
    Zero-polling Linux inotify directory watcher listening strictly to `IN_MOVED_TO`
    (emitted ONLY when `write_state_atomic` calls `os.replace()` — never on lock-file
    closes or log writes, eliminating 100% CPU self-wake spin loops).
    """

    IN_MOVED_TO = 0x00000080
    IN_NONBLOCK = 0x00000800
    IN_CLOEXEC = 0x00080000

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.fd: Optional[int] = None
        self._init_inotify()

    def _init_inotify(self) -> None:
        if not sys.platform.startswith("linux"):
            return
        try:
            libc_name = ctypes.util.find_library("c") or "libc.so.6"
            libc = ctypes.CDLL(libc_name, use_errno=True)
            libc.inotify_init1.argtypes = [ctypes.c_int]
            libc.inotify_init1.restype = ctypes.c_int
            libc.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
            libc.inotify_add_watch.restype = ctypes.c_int

            fd = int(libc.inotify_init1(self.IN_NONBLOCK | self.IN_CLOEXEC))
            if fd < 0:
                return
            wd = int(
                libc.inotify_add_watch(
                    fd,
                    os.fsencode(str(self.directory)),
                    self.IN_MOVED_TO,
                )
            )
            if wd < 0:
                os.close(fd)
                return
            self.fd = fd
        except Exception:
            if self.fd is not None:
                try:
                    os.close(self.fd)
                except OSError:
                    pass
                self.fd = None

    def drain(self) -> None:
        """Drain already-queued events BEFORE reading state to prevent stale wakes without losing new ones."""
        if self.fd is None:
            return
        while True:
            try:
                chunk = os.read(self.fd, 4096)
                if not chunk:
                    break
            except BlockingIOError:
                break

    def wait_event(self, timeout_sec: Optional[float]) -> bool:
        """Sleep in kernel `select` until an atomic state rename occurs or timeout expires."""
        if self.fd is not None:
            rlist, _, _ = select.select([self.fd], [], [], timeout_sec)
            if not rlist:
                return False
            self.drain()
            return True
        step = 0.25 if timeout_sec is None else max(0.0, min(0.25, timeout_sec))
        if step > 0:
            time.sleep(step)
        return timeout_sec is None or step < timeout_sec

    def close(self) -> None:
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None


def default_state() -> Dict[str, Any]:
    return {
        "version": 1,
        "phase": "idle",
        "epoch": 0,
        "agents": {},
        "kickProposals": {},
        "recentKicks": [],
        "activeDeploy": None,
        "lastDeploy": None,
    }


def read_state(sync_dir: Path) -> Dict[str, Any]:
    path = sync_dir / "state.json"
    if not path.exists():
        return default_state()
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
        if not isinstance(data, dict) or not isinstance(data.get("agents"), dict):
            raise CorruptStateError("Invalid state.json structure (`agents` must be an object).")
        data.setdefault("version", 1)
        data.setdefault("phase", "collecting" if data["agents"] else "idle")
        data.setdefault("epoch", 0)
        data.setdefault("kickProposals", {})
        data.setdefault("recentKicks", [])
        data.setdefault("activeDeploy", None)
        data.setdefault("lastDeploy", None)

        if not isinstance(data["kickProposals"], dict):
            raise CorruptStateError("Invalid state.json (`kickProposals` must be an object).")
        if not isinstance(data["recentKicks"], list):
            raise CorruptStateError("Invalid state.json (`recentKicks` must be a list).")
        if isinstance(data["epoch"], bool) or not isinstance(data["epoch"], int):
            raise CorruptStateError("Invalid state.json (`epoch` must be an integer).")
        if data["phase"] not in ("idle", "collecting", "deploying"):
            raise CorruptStateError(f"Invalid state.json (`phase`={data['phase']!r}).")
        return data
    except CorruptStateError:
        raise
    except Exception as exc:
        raise CorruptStateError(
            f"Corrupted state file at {path}: {exc}. Inspect it or run `./deploy --force-reset`."
        ) from exc


def write_state_atomic(sync_dir: Path, state: Dict[str, Any]) -> None:
    path = sync_dir / "state.json"
    tmp_path = sync_dir / f"state.json.{os.getpid()}.{time.time_ns()}.tmp"
    payload = (json.dumps(state, indent=2, sort_keys=False) + "\n").encode("utf-8")
    fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o664)
    try:
        with os.fdopen(fd, "wb") as fp:
            fp.write(payload)
            fp.flush()
            os.fsync(fp.fileno())
        os.replace(str(tmp_path), str(path))
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    try:
        dir_fd = os.open(str(sync_dir), os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError:
        pass


# ---------------------------------------------------------------------------
# State Machine Logic (Heal, Kick-Vote, Unanimity, Diagnostics)
# ---------------------------------------------------------------------------


def heal_if_deployer_crashed(sync_dir: Path, state: Dict[str, Any], persist: bool = True) -> bool:
    """
    Returns True if a live process currently holds `deploy.lock`.
    If `state.phase == 'deploying'` but `deploy.lock` is free, auto-heals the crashed
    deploy (preserving registered agents with votes reset and incrementing `epoch`)
    and returns False.
    """
    if state.get("phase") != "deploying":
        return is_deploy_lock_held(sync_dir)

    if is_deploy_lock_held(sync_dir):
        return True

    active = state.get("activeDeploy") or {}
    state["epoch"] = int(state.get("epoch", 0)) + 1
    for agent_info in state["agents"].values():
        agent_info["voted"] = False
        agent_info["votedAt"] = None
    state["activeDeploy"] = None
    state["phase"] = "collecting" if state["agents"] else "idle"
    state["lastDeploy"] = {
        "epoch": state["epoch"],
        "status": "crashed",
        "triggeredBy": active.get("triggeredBy", "unknown"),
        "targets": active.get("targets", []),
        "cohort": active.get("cohort", list(state["agents"].keys())),
        "startedAt": active.get("startedAt"),
        "finishedAt": now_iso(),
        "error": (
            f"Deploy process (pid {active.get('pid', '?')}) exited unexpectedly without releasing "
            "deploy lock; auto-recovered with votes reset."
        ),
    }
    if persist:
        write_state_atomic(sync_dir, state)
    return False


def compute_target_union(agents: Dict[str, Dict[str, Any]]) -> List[str]:
    targets = [info.get("target", DEFAULT_TARGET) for info in agents.values()]
    need_staging = any(t in ("staging", "all") for t in targets)
    need_prod = any(t in ("prod", "all") for t in targets)
    ordered: List[str] = []
    if need_staging:
        ordered.append("staging")
    if need_prod:
        ordered.append("prod")
    return ordered


def majority_needed(cohort_size: int) -> int:
    """Strict majority `votesFor > N / 2` (ties break strictly in defender's favor)."""
    return (cohort_size // 2) + 1


def is_unanimous_ready(agents: Dict[str, Dict[str, Any]]) -> bool:
    return len(agents) > 0 and all(bool(info.get("voted")) for info in agents.values())


def prune_and_evaluate_kicks(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    Prunes stale voters and executes any kick proposals meeting strict majority
    (`votesFor > N / 2`). Cascades cleanly when an eviction shrinks `N`.
    Returns list of newly executed eviction records.
    """
    agents: Dict[str, Dict[str, Any]] = state["agents"]
    proposals: Dict[str, Dict[str, Any]] = state.setdefault("kickProposals", {})
    recent_kicks: List[Dict[str, Any]] = state.setdefault("recentKicks", [])
    evicted: List[Dict[str, Any]] = []

    max_passes = len(agents) + 2
    for _ in range(max_passes):
        cohort_ids = set(agents.keys())
        for target_id in list(proposals.keys()):
            if target_id not in cohort_ids:
                del proposals[target_id]
                continue
            prop = proposals[target_id]
            v_for = [v for v in prop.get("votesFor", []) if v in cohort_ids and v != target_id]
            v_against = [v for v in prop.get("votesAgainst", []) if v in cohort_ids and v not in v_for]
            prop["votesFor"] = v_for
            prop["votesAgainst"] = v_against
            raw_keep_reasons = prop.get("keepReasons")
            if isinstance(raw_keep_reasons, dict):
                prop["keepReasons"] = {k: v for k, v in raw_keep_reasons.items() if k in v_against}
            else:
                prop["keepReasons"] = {}
            if not v_for:
                del proposals[target_id]

        n = len(agents)
        if n == 0 or not proposals:
            break
        needed = majority_needed(n)

        kicked_this_pass = False
        ordered_targets = sorted(
            proposals.keys(),
            key=lambda tid: (proposals[tid].get("proposedAt", ""), tid),
        )
        for target_id in ordered_targets:
            prop = proposals[target_id]
            if len(prop["votesFor"]) >= needed:
                record = {
                    "target": target_id,
                    "proposedBy": prop.get("proposedBy"),
                    "votesFor": list(prop["votesFor"]),
                    "votesAgainst": list(prop["votesAgainst"]),
                    "keepReasons": dict(prop.get("keepReasons") or {}),
                    "needed": needed,
                    "cohortSizeBefore": n,
                    "reason": prop.get("reason", ""),
                    "kickedAt": now_iso(),
                    "epoch": state.get("epoch", 0),
                }
                del agents[target_id]
                del proposals[target_id]
                recent_kicks.append(record)
                if len(recent_kicks) > MAX_RECENT_KICKS:
                    del recent_kicks[:-MAX_RECENT_KICKS]
                evicted.append(record)
                kicked_this_pass = True
                break

        if not kicked_this_pass:
            break

    state["phase"] = "collecting" if agents else "idle"
    return evicted


def build_diagnostics(sync_dir: Path, state: Dict[str, Any]) -> Dict[str, Any]:
    """Build live-probed diagnostic view of state for `--status` and `--json` (run outside StateLock)."""
    now = now_utc()
    stale_sec = get_stale_seconds()
    agents_raw: Dict[str, Dict[str, Any]] = state.get("agents", {})
    proposals_raw: Dict[str, Dict[str, Any]] = state.get("kickProposals", {})
    n = len(agents_raw)
    needed = majority_needed(n) if n > 0 else 0

    enriched_agents: Dict[str, Dict[str, Any]] = {}
    for agent_id, info in agents_raw.items():
        owner_pid = info.get("ownerPid")
        pid_alive = is_pid_alive(owner_pid)
        cwd = info.get("cwd") or ""
        wt_exists = bool(cwd and os.path.isdir(cwd))
        dirty_files = get_git_dirty_count(cwd) if wt_exists else None
        live_branch = get_git_branch(cwd) if wt_exists else None
        branch = live_branch or info.get("branch") or "-"

        updated_dt = parse_iso(info.get("updatedAt") or info.get("registeredAt"))
        idle_sec = max(0, int((now - updated_dt).total_seconds())) if updated_dt else None
        is_stale = bool(idle_sec is not None and idle_sec >= stale_sec)

        if info.get("voted"):
            health = "READY"
        elif pid_alive is False or (cwd and not wt_exists):
            health = "DEAD_PROC"
        elif is_stale:
            health = "STALE"
        else:
            health = "ACTIVE"

        prop = proposals_raw.get(agent_id)
        kick_for = len(prop.get("votesFor", [])) if prop else 0
        kick_against = len(prop.get("votesAgainst", [])) if prop else 0

        enriched_agents[agent_id] = {
            **info,
            "branch": branch,
            "pidAlive": pid_alive,
            "worktreeExists": wt_exists,
            "dirtyFiles": dirty_files,
            "idleSeconds": idle_sec,
            "stale": is_stale,
            "health": health,
            "kickVotesFor": kick_for,
            "kickVotesAgainst": kick_against,
            "kickVotesNeeded": needed if prop else 0,
        }

    enriched_proposals: Dict[str, Dict[str, Any]] = {}
    for target_id, prop in proposals_raw.items():
        enriched_proposals[target_id] = {
            **prop,
            "keepReasons": dict(prop.get("keepReasons") or {}),
            "needed": needed,
            "cohortSize": n,
        }

    active_deploy = state.get("activeDeploy")
    active_deploy_out = None
    if isinstance(active_deploy, dict):
        started_dt = parse_iso(active_deploy.get("startedAt"))
        elapsed = max(0, int((now - started_dt).total_seconds())) if started_dt else None
        active_deploy_out = {**active_deploy, "elapsedSeconds": elapsed}

    ready_count = sum(1 for a in agents_raw.values() if a.get("voted"))
    return {
        "version": state.get("version", 1),
        "syncDir": str(sync_dir),
        "phase": state.get("phase", "idle"),
        "locked": is_deploy_lock_held(sync_dir),
        "epoch": state.get("epoch", 0),
        "readyCount": ready_count,
        "totalAgents": n,
        "majorityNeeded": needed,
        "targetUnion": compute_target_union(agents_raw),
        "staleThresholdMinutes": round(stale_sec / 60, 1),
        "agents": enriched_agents,
        "kickProposals": enriched_proposals,
        "recentKicks": state.get("recentKicks", []),
        "activeDeploy": active_deploy_out,
        "lastDeploy": state.get("lastDeploy"),
    }


def render_status_table(diag: Dict[str, Any]) -> str:
    lines: List[str] = []
    targets_str = ", ".join(diag["targetUnion"]) if diag["targetUnion"] else "none"
    lines.append(
        f"Phase: {diag['phase']} | Epoch: {diag['epoch']} | "
        f"Ready: {diag['readyCount']}/{diag['totalAgents']} | "
        f"Target union: {targets_str}"
    )

    active = diag.get("activeDeploy")
    if active:
        elapsed = fmt_duration(active.get("elapsedSeconds"))
        t_str = ", ".join(active.get("targets", []))
        lines.append(
            f"LOCKED DEPLOY: triggered by {active.get('triggeredBy')} "
            f"(pid {active.get('pid')}) | targets: {t_str} | elapsed: {elapsed}"
        )

    agents: Dict[str, Dict[str, Any]] = diag.get("agents", {})
    if not agents:
        lines.append("Cohort: (empty — ready for solo deploy or new --intend-to-vote)")
    else:
        headers = ["AGENT", "VOTE", "TARGET", "HEALTH", "PROC", "IDLE", "DIRTY", "BRANCH", "KICK", "NOTE"]
        rows: List[List[str]] = []
        for agent_id, info in agents.items():
            vote_lbl = "READY" if info.get("voted") else "WORKING"
            owner_pid = info.get("ownerPid")
            proc_name = (info.get("ownerProc") or "?")[:12]
            alive = info.get("pidAlive")
            alive_tag = "UP" if alive is True else ("DEAD" if alive is False else "?")
            proc_lbl = f"{owner_pid} {proc_name} ({alive_tag})" if owner_pid else "-"
            idle_lbl = fmt_duration(info.get("idleSeconds"))
            dirty_val = info.get("dirtyFiles")
            dirty_lbl = str(dirty_val) if dirty_val is not None else "-"
            branch_lbl = (info.get("branch") or "-")[:28]
            kick_for = info.get("kickVotesFor", 0)
            kick_needed = info.get("kickVotesNeeded", 0)
            kick_lbl = f"{kick_for}/{kick_needed}" if kick_needed > 0 else "-"
            note_lbl = (info.get("note") or "")[:40]
            rows.append([
                agent_id,
                vote_lbl,
                info.get("target", DEFAULT_TARGET),
                info.get("health", "?"),
                proc_lbl,
                idle_lbl,
                dirty_lbl,
                branch_lbl,
                kick_lbl,
                note_lbl,
            ])

        widths = [len(h) for h in headers]
        for r in rows:
            for idx, cell in enumerate(r):
                widths[idx] = max(widths[idx], len(cell))

        def fmt_row(cells: List[str]) -> str:
            return "  ".join(cell.ljust(widths[i]) for i, cell in enumerate(cells)).rstrip()

        lines.append("")
        lines.append(fmt_row(headers))
        lines.append(fmt_row(["-" * w for w in widths]))
        for r in rows:
            lines.append(fmt_row(r))

    proposals: Dict[str, Dict[str, Any]] = diag.get("kickProposals", {})
    if proposals:
        lines.append("")
        lines.append(
            f"Active Kick Proposals (strict majority > N/2 -> need {diag['majorityNeeded']}/{diag['totalAgents']}; ties favor defender):"
        )
        p_headers = ["TARGET", "PROPOSED BY", "FOR", "AGAINST", "NEEDED", "VOTERS_FOR", "REASON", "DEFENSE"]
        p_rows: List[List[str]] = []
        for tid, prop in proposals.items():
            keep_reasons = prop.get("keepReasons") or {}
            defense_str = "; ".join(f"{k}: {v}" for k, v in keep_reasons.items() if v) or "-"
            p_rows.append([
                tid,
                prop.get("proposedBy") or "-",
                str(len(prop.get("votesFor", []))),
                str(len(prop.get("votesAgainst", []))),
                str(prop.get("needed", diag["majorityNeeded"])),
                ",".join(prop.get("votesFor", [])),
                (prop.get("reason") or "-")[:40],
                defense_str[:48],
            ])
        p_widths = [len(h) for h in p_headers]
        for r in p_rows:
            for idx, cell in enumerate(r):
                p_widths[idx] = max(p_widths[idx], len(cell))
        lines.append("  " + "  ".join(h.ljust(p_widths[i]) for i, h in enumerate(p_headers)).rstrip())
        for r in p_rows:
            lines.append("  " + "  ".join(r[i].ljust(p_widths[i]) for i in range(len(r))).rstrip())

    last = diag.get("lastDeploy")
    if isinstance(last, dict):
        t_str = ", ".join(last.get("targets", []))
        err_suffix = f" | error: {last['error']}" if last.get("error") else ""
        lines.append("")
        lines.append(
            f"Last Deploy (epoch {last.get('epoch')}): {last.get('status')} | "
            f"targets: {t_str} | triggered by: {last.get('triggeredBy')}{err_suffix}"
        )

    recent_kicks = diag.get("recentKicks") or []
    if recent_kicks:
        latest = recent_kicks[-1]
        lines.append(
            f"Last Kick: {latest.get('target')} evicted at epoch {latest.get('epoch')} "
            f"({len(latest.get('votesFor', []))}/{latest.get('cohortSizeBefore')} votes) "
            f"— {latest.get('reason') or 'no reason given'}"
        )

    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Deploy Verification Gates & Execution (under `deploy.lock`)
# ---------------------------------------------------------------------------


def find_nvm_node_bin() -> Optional[str]:
    nvm_versions = Path(os.path.expanduser("~/.nvm/versions/node"))
    if not nvm_versions.is_dir():
        return None
    candidates: List[Tuple[Tuple[int, int, int], str]] = []
    for entry in nvm_versions.iterdir():
        bin_dir = entry / "bin"
        if not (bin_dir / "node").is_file():
            continue
        m = re.match(r"^v(\d+)\.(\d+)\.(\d+)$", entry.name)
        if not m:
            continue
        ver = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if ver[0] >= 20:
            candidates.append((ver, str(bin_dir)))
    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    return candidates[0][1]


def build_exec_env() -> Dict[str, str]:
    env = dict(os.environ)
    nvm_bin = find_nvm_node_bin()
    if nvm_bin:
        cur_path = env.get("PATH", "")
        if nvm_bin not in cur_path.split(os.pathsep):
            env["PATH"] = f"{nvm_bin}{os.pathsep}{cur_path}" if cur_path else nvm_bin
    return env


def read_expected_policy_version(repo_root: Path) -> str:
    policy_text = (repo_root / "shared" / "policy.js").read_text(encoding="utf-8")
    m = re.search(r'CURRENT_POLICY_VERSION\s*=\s*["\']([^"\']+)["\']', policy_text)
    if not m:
        raise RuntimeError("Could not parse CURRENT_POLICY_VERSION from shared/policy.js")
    return m.group(1)


def read_expected_package_version(repo_root: Path) -> str:
    pkg = json.loads((repo_root / "package.json").read_text(encoding="utf-8"))
    return str(pkg["version"])


def http_get_text(url: str, timeout: float = 15.0) -> Tuple[int, str]:
    req = urllib.request.Request(url, headers={"User-Agent": "gtme-deploy-smoke/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return int(resp.status), resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.read().decode("utf-8", errors="replace")


def verify_live_smoke(
    target: str,
    repo_root: Path,
    log_fp: Any,
    quiet_stdout: bool,
    base_url_override: Optional[str] = None,
) -> Optional[str]:
    """
    Post-deploy live smoke check per AI_NATIVE_PLAYBOOK §5.3:
      1. GET <url>/api/policy/status -> HTTP 200 JSON with expected currentVersion
      2. GET <url>/grass-touchers.js -> HTTP 200, non-empty, contains <url> and zero local/WSL IPs
      3. GET <url>/grass-touchers.user.js -> HTTP 200, @version matches package.json
      4. GET <url>/privacy -> HTTP 200 HTML
    Returns None on pass, or an error description string on failure.
    """
    base_url = (base_url_override or SERVICE_URLS.get(target, "")).rstrip("/")
    if not base_url:
        return f"Unknown smoke-check service URL for target {target!r}."

    expected_policy = read_expected_policy_version(repo_root)
    expected_pkg_ver = read_expected_package_version(repo_root)

    def emit(msg: str) -> None:
        log_fp.write(msg + "\n")
        log_fp.flush()
        stream = sys.stderr if quiet_stdout else sys.stdout
        stream.write(msg + "\n")
        stream.flush()

    emit(f"==> Running live smoke check against {target} ({base_url})")

    # 1. /api/policy/status
    try:
        status, body = http_get_text(f"{base_url}/api/policy/status")
    except Exception as exc:
        return f"Smoke check failed ({target}): GET /api/policy/status error: {exc}"
    if status != 200:
        return f"Smoke check failed ({target}): GET /api/policy/status returned HTTP {status}"
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError as exc:
        return f"Smoke check failed ({target}): /api/policy/status invalid JSON: {exc}"
    if parsed.get("currentVersion") != expected_policy:
        return (
            f"Smoke check failed ({target}): /api/policy/status currentVersion="
            f"{parsed.get('currentVersion')!r}, expected {expected_policy!r}"
        )

    # 2. /grass-touchers.js
    try:
        status, js_body = http_get_text(f"{base_url}/grass-touchers.js")
    except Exception as exc:
        return f"Smoke check failed ({target}): GET /grass-touchers.js error: {exc}"
    if status != 200 or not js_body.strip():
        return f"Smoke check failed ({target}): GET /grass-touchers.js returned HTTP {status} (empty={not js_body.strip()})"
    expected_host_url = SERVICE_URLS[target]
    if expected_host_url not in js_body and base_url not in js_body:
        return f"Smoke check failed ({target}): /grass-touchers.js missing expected base URL {expected_host_url}"
    if LOCAL_IP_RE.search(js_body):
        return f"Smoke check failed ({target}): /grass-touchers.js contains local/WSL IP!"

    # 3. /grass-touchers.user.js
    try:
        status, shell_body = http_get_text(f"{base_url}/grass-touchers.user.js")
    except Exception as exc:
        return f"Smoke check failed ({target}): GET /grass-touchers.user.js error: {exc}"
    if status != 200:
        return f"Smoke check failed ({target}): GET /grass-touchers.user.js returned HTTP {status}"
    if not re.search(rf"//\s*@version\s+{re.escape(expected_pkg_ver)}\b", shell_body):
        return f"Smoke check failed ({target}): /grass-touchers.user.js @version does not match package.json ({expected_pkg_ver})"

    # 4. /privacy
    try:
        status, privacy_body = http_get_text(f"{base_url}/privacy")
    except Exception as exc:
        return f"Smoke check failed ({target}): GET /privacy error: {exc}"
    if status != 200 or "<html" not in privacy_body.lower():
        return f"Smoke check failed ({target}): GET /privacy returned HTTP {status} (non-HTML)"

    emit(f"==> Live smoke check PASSED for {target} ({base_url})")
    return None


def run_logged_cmd(
    cmd: List[str],
    *,
    cwd: Path,
    env: Dict[str, str],
    log_fp: Any,
    quiet_stdout: bool,
) -> Tuple[int, str]:
    log_fp.write(f"$ {' '.join(shlex.quote(c) for c in cmd)}\n")
    log_fp.flush()
    proc = subprocess.run(
        cmd,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    out = proc.stdout or ""
    if out:
        log_fp.write(out)
        if not out.endswith("\n"):
            log_fp.write("\n")
        log_fp.flush()
        stream = sys.stderr if quiet_stdout else sys.stdout
        stream.write(out)
        stream.flush()
    return proc.returncode, out


def warn_if_dirty(repo_dir: Path, name: str) -> None:
    # Skip uninitialized submodules (avoid walking up to parent worktree `.git`)
    if not (repo_dir / ".git").exists():
        return
    dirty = get_git_dirty_count(str(repo_dir))
    if dirty and dirty > 0:
        msg = (
            f"!! Warning: {name} has {dirty} uncommitted change(s). Deploying will ship "
            "whatever is on disk, committed or not — consider committing first.\n"
        )
        sys.stderr.write(msg)
        sys.stderr.flush()


def execute_locked_deploy(
    *,
    repo_root: Path,
    sync_dir: Path,
    deploy_lock_fd: int,
    targets: List[str],
    triggered_by: str,
    cohort: List[str],
    started_at: str,
    quiet_stdout: bool,
    preserve_cohort_on_success: bool = False,
) -> Tuple[bool, Optional[str]]:
    """
    Runs verification gates and Cloud Run deploy in strict `targets` order while holding
    `deploy_lock_fd`. Atomically finalizes `state.json` and ALWAYS releases `deploy_lock_fd`.
    """
    env = build_exec_env()
    log_path = sync_dir / "deploy.log"
    error_msg: Optional[str] = None
    succeeded = False

    try:
        with open(log_path, "w", encoding="utf-8") as log_fp:
            log_fp.write(
                f"=== GT Magic Eye Synchronized Deploy ===\n"
                f"Started: {started_at}\n"
                f"Triggered by: {triggered_by}\n"
                f"Cohort: {', '.join(cohort) if cohort else '(solo direct deploy)'}\n"
                f"Targets (ordered): {', '.join(targets)}\n\n"
            )
            log_fp.flush()

            warn_if_dirty(repo_root, "GrassTouchersUserscript")

            gate_override = os.environ.get("GTME_DEPLOY_GATE_OVERRIDE", "").strip()
            dry_run = os.environ.get("GTME_DEPLOY_DRY_RUN", "").strip() == "1"

            if gate_override:
                gate_env = {
                    **env,
                    "GTME_DEPLOY_TARGETS": ",".join(targets),
                    "GTME_DEPLOY_COHORT": ",".join(cohort),
                    "GTME_DEPLOY_TRIGGERED_BY": triggered_by,
                }
                rc, _ = run_logged_cmd(
                    ["bash", "-c", gate_override],
                    cwd=repo_root,
                    env=gate_env,
                    log_fp=log_fp,
                    quiet_stdout=quiet_stdout,
                )
                if rc != 0:
                    error_msg = f"Verification gate failed (exit {rc}). See {log_path}"
            elif not dry_run:
                for label, cmd in [
                    ("typecheck", ["npm", "run", "typecheck"]),
                    ("lint", ["npm", "run", "lint"]),
                    ("tests", ["npm", "test"]),
                    ("build", ["npm", "run", "build"]),
                ]:
                    rc, _ = run_logged_cmd(
                        cmd,
                        cwd=repo_root,
                        env=env,
                        log_fp=log_fp,
                        quiet_stdout=quiet_stdout,
                    )
                    if rc != 0:
                        error_msg = f"Verification gate ({label}) failed (exit {rc}). See {log_path}"
                        break

            cmd_override = os.environ.get("GTME_DEPLOY_CMD_OVERRIDE", "").strip()
            smoke_url_staging = os.environ.get("GTME_SMOKE_URL_STAGING", "").strip()
            smoke_url_prod = os.environ.get("GTME_SMOKE_URL_PROD", "").strip()
            skip_smoke = os.environ.get("GTME_SKIP_SMOKE", "").strip() == "1"

            if error_msg is None:
                for tgt in targets:
                    if dry_run:
                        msg = f"==> [dry-run] Deploying {tgt}\n"
                        log_fp.write(msg)
                        log_fp.flush()
                        (sys.stderr if quiet_stdout else sys.stdout).write(msg)
                        continue

                    if cmd_override:
                        step_env = {
                            **env,
                            "GTME_DEPLOY_TARGET": tgt,
                            "GTME_DEPLOY_TARGETS": ",".join(targets),
                            "GTME_DEPLOY_COHORT": ",".join(cohort),
                            "GTME_DEPLOY_TRIGGERED_BY": triggered_by,
                        }
                        rc, _ = run_logged_cmd(
                            ["bash", "-c", cmd_override],
                            cwd=repo_root,
                            env=step_env,
                            log_fp=log_fp,
                            quiet_stdout=quiet_stdout,
                        )
                    elif tgt == "staging":
                        rc, _ = run_logged_cmd(
                            [
                                "gcloud",
                                "run",
                                "deploy",
                                "grass-touchers-staging",
                                "--source",
                                str(repo_root),
                                f"--project={GCP_PROJECT}",
                                f"--region={GCP_REGION}",
                                "--allow-unauthenticated",
                                "--set-build-env-vars=DEPLOY_TARGET=staging",
                                "--set-env-vars=MONGODB_DB=grass_touchers_staging",
                                "--set-secrets=MONGODB_URI=MONGODB_URI_STAGING:latest,JWT_SECRET=JWT_SECRET_STAGING:latest",
                            ],
                            cwd=repo_root,
                            env=env,
                            log_fp=log_fp,
                            quiet_stdout=quiet_stdout,
                        )
                    elif tgt == "prod":
                        rc, _ = run_logged_cmd(
                            [
                                "gcloud",
                                "run",
                                "deploy",
                                "grass-touchers",
                                "--source",
                                str(repo_root),
                                f"--project={GCP_PROJECT}",
                                f"--region={GCP_REGION}",
                                "--allow-unauthenticated",
                                "--set-env-vars=MONGODB_DB=grass_touchers",
                                "--set-secrets=MONGODB_URI=MONGODB_URI:latest,JWT_SECRET=JWT_SECRET:latest",
                            ],
                            cwd=repo_root,
                            env=env,
                            log_fp=log_fp,
                            quiet_stdout=quiet_stdout,
                        )
                    else:
                        rc = 1

                    if rc != 0:
                        error_msg = f"Deploy step '{tgt}' failed (exit {rc}). See {log_path}"
                        break

                    # Run post-deploy live smoke check (always for real deploys, or when a
                    # test overrides GTME_SMOKE_URL_<TARGET>). If staging smoke check fails
                    # during `--target all`, break immediately before touching prod!
                    override_url = smoke_url_staging if tgt == "staging" else smoke_url_prod
                    should_smoke = (not skip_smoke) and ((not cmd_override) or bool(override_url))
                    if should_smoke:
                        smoke_err = verify_live_smoke(
                            tgt,
                            repo_root,
                            log_fp,
                            quiet_stdout,
                            base_url_override=override_url or None,
                        )
                        if smoke_err is not None:
                            error_msg = f"{smoke_err}. See {log_path}"
                            break

            if error_msg is None:
                succeeded = True
                log_fp.write(f"\n=== Deploy SUCCEEDED at {now_iso()} ===\n")
            else:
                log_fp.write(f"\n=== Deploy FAILED at {now_iso()}: {error_msg} ===\n")
            log_fp.flush()
    except KeyboardInterrupt:
        error_msg = "Deploy interrupted (SIGINT)."
        succeeded = False
    except Exception as exc:
        error_msg = f"Unexpected deploy error: {exc}"
        succeeded = False
    finally:
        try:
            with StateLock(sync_dir):
                state = read_state(sync_dir)
                state["epoch"] = int(state.get("epoch", 0)) + 1
                state["activeDeploy"] = None
                if succeeded:
                    if not preserve_cohort_on_success:
                        state["agents"] = {}
                        state["kickProposals"] = {}
                    state["phase"] = "collecting" if state["agents"] else "idle"
                    state["lastDeploy"] = {
                        "epoch": state["epoch"],
                        "status": "succeeded",
                        "triggeredBy": triggered_by,
                        "targets": targets,
                        "cohort": cohort,
                        "startedAt": started_at,
                        "finishedAt": now_iso(),
                        "error": None,
                    }
                else:
                    for info in state["agents"].values():
                        info["voted"] = False
                        info["votedAt"] = None
                    state["phase"] = "collecting" if state["agents"] else "idle"
                    state["lastDeploy"] = {
                        "epoch": state["epoch"],
                        "status": "failed",
                        "triggeredBy": triggered_by,
                        "targets": targets,
                        "cohort": cohort,
                        "startedAt": started_at,
                        "finishedAt": now_iso(),
                        "error": error_msg or "Deploy failed.",
                    }
                write_state_atomic(sync_dir, state)
        finally:
            release_deploy_lock(deploy_lock_fd)

    return succeeded, error_msg


def wait_for_deploy_epoch(
    sync_dir: Path,
    start_epoch: int,
    deadline: Optional[float],
) -> Tuple[int, str, str, Dict[str, Any]]:
    """
    Waits at 0% CPU until `epoch > start_epoch` or cohort returns to empty `idle`.
    Returns `(exit_code, code_name, message, final_state)`.
    """
    watcher = DirChangeWatcher(sync_dir)
    try:
        while True:
            # Drain buffered inotify events BEFORE acquiring StateLock so any write
            # happening during or after our read is guaranteed to wake `wait_event()`.
            watcher.drain()
            with StateLock(sync_dir):
                state = read_state(sync_dir)
                locked = heal_if_deployer_crashed(sync_dir, state, persist=True)

            cur_epoch = int(state.get("epoch", 0))
            if cur_epoch > start_epoch:
                last = state.get("lastDeploy") or {}
                if last.get("epoch") == cur_epoch:
                    status = last.get("status")
                    t_str = ", ".join(last.get("targets", []))
                    if status == "succeeded":
                        return (
                            EXIT_OK,
                            "DEPLOYED",
                            f"Deploy succeeded (epoch {cur_epoch}, targets: {t_str}).",
                            state,
                        )
                    return (
                        EXIT_DEPLOY_FAILED,
                        "DEPLOY_FAILED",
                        f"Deploy {status} (epoch {cur_epoch}): {last.get('error') or 'see deploy.log'}",
                        state,
                    )
                return (
                    EXIT_OK,
                    "RESET",
                    f"Deploy cohort was reset (epoch advanced {start_epoch} -> {cur_epoch}).",
                    state,
                )

            if state.get("phase") == "idle" and not state.get("agents") and not locked:
                return (
                    EXIT_OK,
                    "IDLE",
                    "Cohort is empty and unlocked (nothing pending to deploy).",
                    state,
                )

            if deadline is not None and time.monotonic() >= deadline:
                return (EXIT_TIMEOUT, "TIMEOUT", "Timed out waiting for deploy to complete.", state)

            if locked or state.get("phase") == "deploying":
                ok = wait_for_deploy_unlock(sync_dir, deadline)
                if not ok:
                    with StateLock(sync_dir):
                        st = read_state(sync_dir)
                    return (EXIT_TIMEOUT, "TIMEOUT", "Timed out while deploy lock was held.", st)
                continue

            remaining = None if deadline is None else max(0.0, deadline - time.monotonic())
            if remaining is not None and remaining <= 0:
                return (EXIT_TIMEOUT, "TIMEOUT", "Timed out waiting for peers to vote.", state)
            watcher.wait_event(remaining)
    finally:
        watcher.close()


# ---------------------------------------------------------------------------
# Output & Argument Parsing
# ---------------------------------------------------------------------------


def emit_result(
    *,
    exit_code: int,
    code_name: str,
    action: str,
    message: str,
    sync_dir: Path,
    state: Optional[Dict[str, Any]],
    as_json: bool,
    extra: Optional[Dict[str, Any]] = None,
    raw_text: Optional[str] = None,
    diag: Optional[Dict[str, Any]] = None,
) -> int:
    if as_json:
        if diag is None and state is not None:
            diag = build_diagnostics(sync_dir, state)
        payload: Dict[str, Any] = {
            "ok": exit_code == EXIT_OK,
            "exitCode": exit_code,
            "code": code_name,
            "action": action,
            "phase": diag["phase"] if diag else None,
            "epoch": diag["epoch"] if diag else None,
            "message": message,
            "state": diag,
        }
        if extra:
            payload.update(extra)
        sys.stdout.write(json.dumps(payload, indent=2) + "\n")
        sys.stdout.flush()
    else:
        out = raw_text if raw_text is not None else message
        stream = sys.stdout if exit_code == EXIT_OK else sys.stderr
        if out:
            stream.write(out + ("\n" if not out.endswith("\n") else ""))
            stream.flush()
    return exit_code


def parse_args(argv: List[str]) -> Dict[str, Any]:
    opts: Dict[str, Any] = {
        "action": None,
        "action_arg": None,
        "agent": None,
        "target": None,
        "note": None,
        "reason": None,
        "pid": None,
        "wait": False,
        "timeout": None,
        "no_deploy": False,
        "against": False,
        "force": False,
        "json": False,
        "positionals": [],
    }

    def set_action(name: str, arg: Optional[str] = None) -> None:
        if opts["action"] is not None:
            raise ValueError(f"Conflicting actions: --{opts['action']} and --{name}.")
        opts["action"] = name
        opts["action_arg"] = arg

    i = 0
    while i < len(argv):
        tok = argv[i]

        def take_val(flag: str) -> str:
            nonlocal i
            if "=" in tok:
                return tok.split("=", 1)[1]
            if i + 1 >= len(argv):
                raise ValueError(f"Flag {flag} requires a value.")
            i += 1
            return argv[i]

        flag = tok.split("=", 1)[0] if tok.startswith("--") else tok

        if flag in ("-h", "--help"):
            set_action("help")
        elif flag == "--status":
            set_action("status")
        elif flag == "--intend-to-vote":
            set_action("intend-to-vote")
        elif flag == "--heartbeat":
            set_action("heartbeat")
        elif flag == "--vote-deploy":
            set_action("vote-deploy")
        elif flag == "--vote-clear":
            set_action("vote-clear")
        elif flag == "--remove-intend-to-vote":
            set_action("remove-intend-to-vote")
        elif flag == "--vote-kick":
            set_action("vote-kick", take_val("--vote-kick"))
        elif flag == "--vote-keep":
            set_action("vote-keep", take_val("--vote-keep"))
        elif flag == "--vote-kick-clear":
            set_action("vote-kick-clear", take_val("--vote-kick-clear"))
        elif flag == "--wait-for":
            set_action("wait-for", take_val("--wait-for"))
        elif flag == "--drop-agent":
            set_action("drop-agent", take_val("--drop-agent"))
        elif flag == "--force-reset":
            set_action("force-reset")
        elif flag == "--agent":
            opts["agent"] = take_val("--agent")
        elif flag == "--target":
            opts["target"] = take_val("--target")
        elif flag == "--note":
            opts["note"] = take_val("--note")
        elif flag == "--reason":
            opts["reason"] = take_val("--reason")
        elif flag == "--pid":
            raw_pid = take_val("--pid")
            try:
                opts["pid"] = int(raw_pid)
            except ValueError as exc:
                raise ValueError(f"Invalid --pid {raw_pid!r}: expected positive integer.") from exc
            if opts["pid"] <= 0:
                raise ValueError(f"Invalid --pid {raw_pid!r}: expected positive integer.")
        elif flag == "--timeout":
            raw_t = take_val("--timeout")
            try:
                opts["timeout"] = float(raw_t)
            except ValueError as exc:
                raise ValueError(f"Invalid --timeout {raw_t!r}: expected positive finite number.") from exc
            if not math.isfinite(opts["timeout"]) or opts["timeout"] <= 0:
                raise ValueError("--timeout must be a finite number > 0.")
        elif flag == "--wait":
            opts["wait"] = True
        elif flag == "--no-deploy":
            opts["no_deploy"] = True
        elif flag == "--against":
            opts["against"] = True
        elif flag == "--force":
            opts["force"] = True
        elif flag == "--json":
            opts["json"] = True
        elif tok.startswith("-"):
            raise ValueError(f"Unknown option: {tok}. Run `./deploy --help` for usage.")
        else:
            opts["positionals"].append(tok)
        i += 1

    if opts["action"] is None:
        if len(opts["positionals"]) > 1:
            raise ValueError("Expected at most one deploy target (`staging`, `prod`, or `all`).")
        opts["action"] = "direct-deploy"
        opts["action_arg"] = opts["positionals"][0] if opts["positionals"] else DEFAULT_TARGET
    elif opts["positionals"]:
        raise ValueError(f"Unexpected positional argument(s): {' '.join(opts['positionals'])}.")

    return opts


# ---------------------------------------------------------------------------
# Command Execution
# ---------------------------------------------------------------------------


def make_deadline(timeout: Optional[float]) -> Optional[float]:
    return (time.monotonic() + timeout) if timeout is not None else None


def handle_locked_response(sync_dir: Path, state: Dict[str, Any], action: str, as_json: bool) -> int:
    active = state.get("activeDeploy") or {}
    t_str = ", ".join(active.get("targets", [])) or "unknown"
    by = active.get("triggeredBy", "unknown")
    msg = (
        f"Deploy is currently LOCKED (triggered by {by}, targets: {t_str}). "
        f"Re-run with `--wait` or run `./deploy --wait-for unlock`."
    )
    return emit_result(
        exit_code=EXIT_LOCKED,
        code_name="LOCKED",
        action=action,
        message=msg,
        sync_dir=sync_dir,
        state=state,
        as_json=as_json,
    )


def start_atomic_deploy_under_state_lock(
    sync_dir: Path,
    state: Dict[str, Any],
    *,
    targets: List[str],
    triggered_by: str,
    clear_proposals: bool = True,
) -> Tuple[Optional[int], str, List[str]]:
    """
    Called ONLY while holding `StateLock`.
    Atomically acquires `deploy.lock` (briefly riding out microsecond `LOCK_SH`
    reader/unlock handoffs), writes `phase = 'deploying'`, and returns
    `(deploy_lock_fd, started_at, cohort)`.
    """
    deploy_fd: Optional[int] = None
    for attempt in range(20):
        deploy_fd = try_acquire_deploy_lock(sync_dir)
        if deploy_fd is not None:
            break
        if state.get("phase") == "deploying":
            break
        time.sleep(0.01)
    if deploy_fd is None:
        return None, "", []

    started_at = now_iso()
    cohort = list(state["agents"].keys())
    state["phase"] = "deploying"
    if clear_proposals:
        state["kickProposals"] = {}
    state["activeDeploy"] = {
        "triggeredBy": triggered_by,
        "pid": os.getpid(),
        "targets": targets,
        "cohort": cohort,
        "startedAt": started_at,
    }
    try:
        write_state_atomic(sync_dir, state)
    except Exception:
        release_deploy_lock(deploy_fd)
        raise
    return deploy_fd, started_at, cohort


def main(argv: List[str]) -> int:
    repo_root = get_repo_root()
    sync_dir = resolve_sync_dir(repo_root)

    try:
        opts = parse_args(argv)
    except ValueError as exc:
        as_json = "--json" in argv
        return emit_result(
            exit_code=EXIT_USAGE,
            code_name="USAGE_ERROR",
            action="parse",
            message=str(exc),
            sync_dir=sync_dir,
            state=None,
            as_json=as_json,
        )

    action: str = opts["action"]
    as_json: bool = opts["json"]
    deadline = make_deadline(opts["timeout"])

    if action == "help":
        sys.stdout.write(HELP_TEXT)
        sys.stdout.flush()
        return EXIT_OK

    try:
        # ---- READ-ONLY STATUS ----
        if action == "status":
            with StateLock(sync_dir):
                state = read_state(sync_dir)
                heal_if_deployer_crashed(sync_dir, state, persist=True)
            diag = build_diagnostics(sync_dir, state)
            table = None if as_json else render_status_table(diag)
            return emit_result(
                exit_code=EXIT_OK,
                code_name="OK",
                action="status",
                message=f"Phase={diag['phase']} epoch={diag['epoch']} ready={diag['readyCount']}/{diag['totalAgents']}",
                sync_dir=sync_dir,
                state=state,
                as_json=as_json,
                raw_text=table,
                diag=diag,
            )

        # ---- STANDALONE WAIT-FOR ----
        if action == "wait-for":
            mode = (opts["action_arg"] or "").strip().lower()
            if mode not in ("unlock", "deploy"):
                raise ValueError("Expected `--wait-for unlock` or `--wait-for deploy`.")
            if mode == "unlock":
                with StateLock(sync_dir):
                    state = read_state(sync_dir)
                    locked = heal_if_deployer_crashed(sync_dir, state, persist=True)
                if locked:
                    ok = wait_for_deploy_unlock(sync_dir, deadline)
                    with StateLock(sync_dir):
                        state = read_state(sync_dir)
                        heal_if_deployer_crashed(sync_dir, state, persist=True)
                    if not ok:
                        return emit_result(
                            exit_code=EXIT_TIMEOUT,
                            code_name="TIMEOUT",
                            action="wait-for-unlock",
                            message="Timed out waiting for deploy lock to release.",
                            sync_dir=sync_dir,
                            state=state,
                            as_json=as_json,
                        )
                return emit_result(
                    exit_code=EXIT_OK,
                    code_name="OK",
                    action="wait-for-unlock",
                    message=f"Deploy lock is free (phase={state['phase']}, epoch={state['epoch']}).",
                    sync_dir=sync_dir,
                    state=state,
                    as_json=as_json,
                )
            else:
                with StateLock(sync_dir):
                    state = read_state(sync_dir)
                    heal_if_deployer_crashed(sync_dir, state, persist=True)
                    start_epoch = int(state.get("epoch", 0))
                rc, code_name, msg, final_state = wait_for_deploy_epoch(sync_dir, start_epoch, deadline)
                return emit_result(
                    exit_code=rc,
                    code_name=code_name,
                    action="wait-for-deploy",
                    message=msg,
                    sync_dir=sync_dir,
                    state=final_state,
                    as_json=as_json,
                )

        # ---- FORCE RESET (OPERATOR) ----
        if action == "force-reset":
            locked_state: Optional[Dict[str, Any]] = None
            corrupted = False
            dropped: List[str] = []
            with StateLock(sync_dir):
                try:
                    state = read_state(sync_dir)
                    if heal_if_deployer_crashed(sync_dir, state, persist=True):
                        locked_state = state
                except CorruptStateError:
                    if is_deploy_lock_held(sync_dir):
                        locked_state = default_state()
                    else:
                        corrupted = True
                        state = default_state()
                if locked_state is None:
                    dropped = list(state["agents"].keys())
                    state["agents"] = {}
                    state["kickProposals"] = {}
                    state["activeDeploy"] = None
                    state["phase"] = "idle"
                    state["epoch"] = int(state.get("epoch", 0)) + 1
                    write_state_atomic(sync_dir, state)
            if locked_state is not None:
                return handle_locked_response(sync_dir, locked_state, action, as_json)
            suffix = " (recovered corrupted state.json)" if corrupted else f" (cleared {len(dropped)} agent(s))"
            return emit_result(
                exit_code=EXIT_OK,
                code_name="OK",
                action="force-reset",
                message=f"Cohort force-reset to idle (epoch {state['epoch']}{suffix}).",
                sync_dir=sync_dir,
                state=state,
                as_json=as_json,
                extra={"clearedAgents": dropped, "recoveredCorruptState": corrupted},
            )

        # Pre-collect host/git metadata OUTSIDE `StateLock` so state lock stays < 5 ms!
        caller_cwd = os.getcwd()
        caller_branch = get_git_branch(caller_cwd) or ""
        caller_owner_pid, caller_owner_proc = detect_owner_process(opts["pid"])

        # Track whether this invocation actually waited on an active deploy lock
        waited_for_unlock = False
        epoch_before_wait: Optional[int] = None

        # ---- MUTATING COMMANDS WITH OPTIONAL `--wait` ON DEPLOY LOCK ----
        while True:
            deploy_fd: Optional[int] = None
            deploy_targets: List[str] = []
            deploy_triggered_by = ""
            deploy_started_at = ""
            deploy_cohort: List[str] = []
            preserve_cohort_on_success = False
            evicted_kicks: List[Dict[str, Any]] = []
            wait_after_vote_epoch: Optional[int] = None
            response_msg = ""
            response_extra: Dict[str, Any] = {}
            early_exit: Optional[Tuple[int, str, str, Dict[str, Any]]] = None
            need_wait_unlock = False

            with StateLock(sync_dir):
                state = read_state(sync_dir)
                locked = heal_if_deployer_crashed(sync_dir, state, persist=True)

                if locked:
                    if not opts["wait"]:
                        early_exit = (EXIT_LOCKED, "LOCKED", "", state)
                    else:
                        if epoch_before_wait is None:
                            epoch_before_wait = int(state.get("epoch", 0))
                        need_wait_unlock = True
                else:
                    # ---- INTEND-TO-VOTE ----
                    if action == "intend-to-vote":
                        agent_id = validate_agent_id(opts["agent"])
                        prev = state["agents"].get(agent_id)
                        default_tgt = prev.get("target", DEFAULT_TARGET) if prev else DEFAULT_TARGET
                        target = validate_target(opts["target"], default=default_tgt)
                        ts = now_iso()
                        state["agents"][agent_id] = {
                            "target": target,
                            "voted": False,
                            "note": opts["note"] if opts["note"] is not None else (prev.get("note", "") if prev else ""),
                            "pid": os.getpid(),
                            "ownerPid": caller_owner_pid,
                            "ownerProc": caller_owner_proc,
                            "cwd": caller_cwd,
                            "branch": caller_branch,
                            "registeredAt": prev.get("registeredAt", ts) if prev else ts,
                            "updatedAt": ts,
                            "votedAt": None,
                        }
                        state["phase"] = "collecting"
                        write_state_atomic(sync_dir, state)
                        response_msg = (
                            f"Registered agent '{agent_id}' (target: {target}, cohort size: {len(state['agents'])})."
                        )

                    # ---- HEARTBEAT ----
                    elif action == "heartbeat":
                        agent_id = validate_agent_id(opts["agent"])
                        if agent_id not in state["agents"]:
                            raise ValueError(
                                f"Agent '{agent_id}' is not registered in the active cohort. "
                                "Run `--intend-to-vote` first."
                            )
                        entry = state["agents"][agent_id]
                        entry["pid"] = os.getpid()
                        entry["ownerPid"] = caller_owner_pid
                        entry["ownerProc"] = caller_owner_proc
                        entry["cwd"] = caller_cwd
                        entry["branch"] = caller_branch or entry.get("branch", "")
                        entry["updatedAt"] = now_iso()
                        if opts["note"] is not None:
                            entry["note"] = opts["note"]
                        write_state_atomic(sync_dir, state)
                        response_msg = (
                            f"Heartbeat recorded for '{agent_id}' (pid {caller_owner_pid} {caller_owner_proc})."
                        )

                    # ---- VOTE-CLEAR ----
                    elif action == "vote-clear":
                        agent_id = validate_agent_id(opts["agent"])
                        if agent_id not in state["agents"]:
                            raise ValueError(
                                f"Agent '{agent_id}' is not registered in the active cohort."
                            )
                        entry = state["agents"][agent_id]
                        entry["voted"] = False
                        entry["votedAt"] = None
                        entry["updatedAt"] = now_iso()
                        write_state_atomic(sync_dir, state)
                        ready = sum(1 for a in state["agents"].values() if a.get("voted"))
                        response_msg = (
                            f"Cleared deploy vote for '{agent_id}' (still registered in cohort; "
                            f"ready {ready}/{len(state['agents'])})."
                        )

                    # ---- VOTE-DEPLOY ----
                    elif action == "vote-deploy":
                        agent_id = validate_agent_id(opts["agent"])
                        if agent_id not in state["agents"]:
                            # Only treat as "already deployed" if THIS command actually waited on deploy.lock
                            # and the wave that just finished deployed `agent_id` without kicking it!
                            last = state.get("lastDeploy") or {}
                            kicked_recent = next(
                                (
                                    k
                                    for k in reversed(state.get("recentKicks", []))
                                    if k.get("target") == agent_id
                                    and (
                                        epoch_before_wait is None
                                        or int(k.get("epoch", -1)) >= epoch_before_wait
                                    )
                                ),
                                None,
                            )
                            if (
                                waited_for_unlock
                                and epoch_before_wait is not None
                                and kicked_recent is None
                                and last.get("status") == "succeeded"
                                and int(last.get("epoch", 0)) > epoch_before_wait
                                and agent_id in (last.get("cohort") or [])
                            ):
                                early_exit = (
                                    EXIT_OK,
                                    "DEPLOYED",
                                    (
                                        f"Agent '{agent_id}' was already deployed in epoch {last.get('epoch')} "
                                        f"(targets: {', '.join(last.get('targets', []))})."
                                    ),
                                    state,
                                )
                            else:
                                kick_match = next(
                                    (
                                        k
                                        for k in reversed(state.get("recentKicks", []))
                                        if k.get("target") == agent_id
                                    ),
                                    None,
                                )
                                if kick_match:
                                    raise ValueError(
                                        f"Agent '{agent_id}' is no longer in the cohort — it was evicted at epoch "
                                        f"{kick_match.get('epoch')} by majority kick vote "
                                        f"({', '.join(kick_match.get('votesFor', []))}): "
                                        f"{kick_match.get('reason') or 'no reason given'}. "
                                        "Re-register with `--intend-to-vote` to join the next wave."
                                    )
                                raise ValueError(
                                    f"Agent '{agent_id}' is not registered in the active cohort. "
                                    "Call `--intend-to-vote --agent <id>` before voting."
                                )
                        else:
                            entry = state["agents"][agent_id]
                            if opts["target"] is not None:
                                entry["target"] = validate_target(opts["target"])
                            if opts["note"] is not None:
                                entry["note"] = opts["note"]
                            entry["pid"] = os.getpid()
                            entry["ownerPid"] = caller_owner_pid
                            entry["ownerProc"] = caller_owner_proc
                            entry["cwd"] = caller_cwd
                            entry["branch"] = caller_branch or entry.get("branch", "")
                            ts = now_iso()
                            entry["voted"] = True
                            entry["votedAt"] = ts
                            entry["updatedAt"] = ts
                            state["phase"] = "collecting"

                            if is_unanimous_ready(state["agents"]):
                                deploy_targets = compute_target_union(state["agents"])
                                deploy_triggered_by = agent_id
                                deploy_fd, deploy_started_at, deploy_cohort = (
                                    start_atomic_deploy_under_state_lock(
                                        sync_dir,
                                        state,
                                        targets=deploy_targets,
                                        triggered_by=deploy_triggered_by,
                                    )
                                )
                                if deploy_fd is None:
                                    if opts["wait"]:
                                        if epoch_before_wait is None:
                                            epoch_before_wait = int(state.get("epoch", 0))
                                        need_wait_unlock = True
                                    else:
                                        early_exit = (EXIT_LOCKED, "LOCKED", "", read_state(sync_dir))
                            else:
                                write_state_atomic(sync_dir, state)
                                pending = [k for k, v in state["agents"].items() if not v.get("voted")]
                                ready = len(state["agents"]) - len(pending)
                                response_msg = (
                                    f"Vote recorded for '{agent_id}' ({ready}/{len(state['agents'])} ready; "
                                    f"waiting on: {', '.join(pending)})."
                                )
                                if opts["wait"]:
                                    wait_after_vote_epoch = int(state.get("epoch", 0))

                    # ---- REMOVE-INTEND-TO-VOTE / OPERATOR DROP-AGENT ----
                    elif action in ("remove-intend-to-vote", "drop-agent"):
                        if action == "remove-intend-to-vote":
                            agent_id = validate_agent_id(opts["agent"])
                            triggered_by = agent_id
                        else:
                            agent_id = validate_agent_id(opts["action_arg"])
                            triggered_by = f"operator:drop:{agent_id}"

                        if agent_id not in state["agents"]:
                            raise ValueError(f"Agent '{agent_id}' is not registered in the active cohort.")

                        del state["agents"][agent_id]
                        evicted_kicks = prune_and_evaluate_kicks(state)
                        state["phase"] = "collecting" if state["agents"] else "idle"

                        if not opts["no_deploy"] and is_unanimous_ready(state["agents"]):
                            deploy_targets = compute_target_union(state["agents"])
                            deploy_triggered_by = triggered_by
                            deploy_fd, deploy_started_at, deploy_cohort = (
                                start_atomic_deploy_under_state_lock(
                                    sync_dir,
                                    state,
                                    targets=deploy_targets,
                                    triggered_by=deploy_triggered_by,
                                )
                            )
                            if deploy_fd is None:
                                if opts["wait"]:
                                    if epoch_before_wait is None:
                                        epoch_before_wait = int(state.get("epoch", 0))
                                    need_wait_unlock = True
                                else:
                                    early_exit = (EXIT_LOCKED, "LOCKED", "", read_state(sync_dir))
                        else:
                            write_state_atomic(sync_dir, state)
                            response_msg = (
                                f"Removed '{agent_id}' from cohort (remaining: {len(state['agents'])})."
                            )
                            if evicted_kicks:
                                response_extra["evicted"] = evicted_kicks

                    # ---- VOTE-KICK / VOTE-KEEP ----
                    elif action in ("vote-kick", "vote-keep"):
                        voter_id = validate_agent_id(opts["agent"])
                        target_id = validate_agent_id(opts["action_arg"])
                        is_keep = action == "vote-keep" or bool(opts["against"])

                        if voter_id not in state["agents"]:
                            raise ValueError(
                                f"Voter '{voter_id}' is not registered in the active cohort."
                            )
                        if target_id not in state["agents"]:
                            raise ValueError(
                                f"Target '{target_id}' is not registered in the active cohort."
                            )
                        if not is_keep and voter_id == target_id:
                            raise ValueError(
                                "Cannot vote to kick yourself — use `--remove-intend-to-vote` instead."
                            )

                        ts = now_iso()
                        state["agents"][voter_id]["updatedAt"] = ts
                        state["agents"][voter_id]["ownerPid"] = caller_owner_pid
                        state["agents"][voter_id]["ownerProc"] = caller_owner_proc

                        proposals = state.setdefault("kickProposals", {})
                        if is_keep:
                            if target_id not in proposals:
                                raise ValueError(
                                    f"No active kick proposal exists against '{target_id}'."
                                )
                            prop = proposals[target_id]
                            prop["votesFor"] = [v for v in prop.get("votesFor", []) if v != voter_id]
                            if voter_id not in prop.setdefault("votesAgainst", []):
                                prop["votesAgainst"].append(voter_id)
                            keep_reasons = prop.setdefault("keepReasons", {})
                            if opts["reason"] is not None:
                                if opts["reason"].strip():
                                    keep_reasons[voter_id] = opts["reason"].strip()
                                else:
                                    keep_reasons.pop(voter_id, None)
                            if not prop["votesFor"]:
                                del proposals[target_id]
                                write_state_atomic(sync_dir, state)
                                response_msg = (
                                    f"Keep vote recorded for '{target_id}' by '{voter_id}'; "
                                    "kick proposal closed (0 votes remaining)."
                                )
                            else:
                                write_state_atomic(sync_dir, state)
                                n = len(state["agents"])
                                reason_suffix = f" ({opts['reason'].strip()})" if opts["reason"] else ""
                                response_msg = (
                                    f"Keep vote recorded for '{target_id}' by '{voter_id}'{reason_suffix} "
                                    f"(kick votes: {len(prop['votesFor'])}/{majority_needed(n)} needed, "
                                    f"{len(prop['votesAgainst'])} against)."
                                )
                        else:
                            if target_id not in proposals:
                                proposals[target_id] = {
                                    "proposedBy": voter_id,
                                    "reason": opts["reason"] or "",
                                    "proposedAt": ts,
                                    "votesFor": [voter_id],
                                    "votesAgainst": [],
                                    "keepReasons": {},
                                }
                            else:
                                prop = proposals[target_id]
                                prop["votesAgainst"] = [v for v in prop.get("votesAgainst", []) if v != voter_id]
                                if isinstance(prop.get("keepReasons"), dict):
                                    prop["keepReasons"].pop(voter_id, None)
                                if voter_id not in prop.setdefault("votesFor", []):
                                    prop["votesFor"].append(voter_id)
                                if opts["reason"] and not prop.get("reason"):
                                    prop["reason"] = opts["reason"]

                            evicted_kicks = prune_and_evaluate_kicks(state)
                            if evicted_kicks:
                                response_extra["evicted"] = evicted_kicks
                                names = ", ".join(e["target"] for e in evicted_kicks)
                                if not opts["no_deploy"] and is_unanimous_ready(state["agents"]):
                                    deploy_targets = compute_target_union(state["agents"])
                                    deploy_triggered_by = f"kick:{voter_id}"
                                    deploy_fd, deploy_started_at, deploy_cohort = (
                                        start_atomic_deploy_under_state_lock(
                                            sync_dir,
                                            state,
                                            targets=deploy_targets,
                                            triggered_by=deploy_triggered_by,
                                        )
                                    )
                                    if deploy_fd is None:
                                        if opts["wait"]:
                                            if epoch_before_wait is None:
                                                epoch_before_wait = int(state.get("epoch", 0))
                                            need_wait_unlock = True
                                        else:
                                            early_exit = (EXIT_LOCKED, "LOCKED", "", read_state(sync_dir))
                                else:
                                    write_state_atomic(sync_dir, state)
                                    response_msg = (
                                        f"Majority reached — evicted {names} from cohort "
                                        f"(remaining: {len(state['agents'])})."
                                    )
                            else:
                                write_state_atomic(sync_dir, state)
                                prop = state["kickProposals"][target_id]
                                n = len(state["agents"])
                                needed = majority_needed(n)
                                response_msg = (
                                    f"Kick vote recorded against '{target_id}' by '{voter_id}' "
                                    f"({len(prop['votesFor'])}/{needed} needed for strict majority of {n}; "
                                    "ties favor defender)."
                                )

                    # ---- VOTE-KICK-CLEAR ----
                    elif action == "vote-kick-clear":
                        voter_id = validate_agent_id(opts["agent"])
                        target_id = validate_agent_id(opts["action_arg"])
                        if voter_id not in state["agents"]:
                            raise ValueError(f"Voter '{voter_id}' is not registered in the active cohort.")
                        proposals = state.setdefault("kickProposals", {})
                        if target_id not in proposals:
                            raise ValueError(f"No active kick proposal exists against '{target_id}'.")
                        prop = proposals[target_id]
                        prop["votesFor"] = [v for v in prop.get("votesFor", []) if v != voter_id]
                        prop["votesAgainst"] = [v for v in prop.get("votesAgainst", []) if v != voter_id]
                        if isinstance(prop.get("keepReasons"), dict):
                            prop["keepReasons"].pop(voter_id, None)
                        if not prop["votesFor"]:
                            del proposals[target_id]
                            response_msg = (
                                f"Retracted kick vote by '{voter_id}'; proposal against '{target_id}' closed."
                            )
                        else:
                            response_msg = (
                                f"Retracted kick vote by '{voter_id}' on '{target_id}' "
                                f"({len(prop['votesFor'])} votes remaining)."
                            )
                        write_state_atomic(sync_dir, state)

                    # ---- LEGACY DIRECT DEPLOY ----
                    elif action == "direct-deploy":
                        raw_target = validate_target(opts["action_arg"], default=DEFAULT_TARGET)
                        if state["agents"] and not opts["force"]:
                            early_exit = (EXIT_COHORT_ACTIVE, "COHORT_ACTIVE", "", state)
                        else:
                            deploy_targets = list(TARGET_ORDER) if raw_target == "all" else [raw_target]
                            deploy_triggered_by = "direct-force" if opts["force"] else "direct"
                            preserve_cohort_on_success = bool(opts["force"] and state["agents"])
                            deploy_fd, deploy_started_at, deploy_cohort = (
                                start_atomic_deploy_under_state_lock(
                                    sync_dir,
                                    state,
                                    targets=deploy_targets,
                                    triggered_by=deploy_triggered_by,
                                    clear_proposals=not preserve_cohort_on_success,
                                )
                            )
                            if deploy_fd is None:
                                if opts["wait"]:
                                    if epoch_before_wait is None:
                                        epoch_before_wait = int(state.get("epoch", 0))
                                    need_wait_unlock = True
                                else:
                                    early_exit = (EXIT_LOCKED, "LOCKED", "", read_state(sync_dir))

            # ---- OUTSIDE `StateLock` (never hold `StateLock` during I/O, waits, or git probes) ----
            if early_exit is not None:
                rc, code_name, msg, st = early_exit
                if rc == EXIT_LOCKED:
                    return handle_locked_response(sync_dir, st, action, as_json)
                if rc == EXIT_COHORT_ACTIVE:
                    diag = build_diagnostics(sync_dir, st)
                    msg = (
                        f"Direct deploy blocked: {len(st['agents'])} agent(s) are registered in the "
                        "active cohort. Use `--vote-deploy --agent <id>` or pass `--force` to override."
                    )
                    raw_text = None if as_json else (msg + "\n\n" + render_status_table(diag))
                    return emit_result(
                        exit_code=EXIT_COHORT_ACTIVE,
                        code_name="COHORT_ACTIVE",
                        action="direct-deploy",
                        message=msg,
                        sync_dir=sync_dir,
                        state=st,
                        as_json=as_json,
                        raw_text=raw_text,
                        diag=diag,
                    )
                return emit_result(
                    exit_code=rc,
                    code_name=code_name,
                    action=action,
                    message=msg,
                    sync_dir=sync_dir,
                    state=st,
                    as_json=as_json,
                )

            if need_wait_unlock:
                ok = wait_for_deploy_unlock(sync_dir, deadline)
                if not ok:
                    with StateLock(sync_dir):
                        st = read_state(sync_dir)
                    return emit_result(
                        exit_code=EXIT_TIMEOUT,
                        code_name="TIMEOUT",
                        action=action,
                        message="Timed out waiting for deploy lock to release.",
                        sync_dir=sync_dir,
                        state=st,
                        as_json=as_json,
                    )
                waited_for_unlock = True
                continue

            if deploy_fd is not None:
                ok, err = execute_locked_deploy(
                    repo_root=repo_root,
                    sync_dir=sync_dir,
                    deploy_lock_fd=deploy_fd,
                    targets=deploy_targets,
                    triggered_by=deploy_triggered_by,
                    cohort=deploy_cohort,
                    started_at=deploy_started_at,
                    quiet_stdout=as_json,
                    preserve_cohort_on_success=preserve_cohort_on_success,
                )
                with StateLock(sync_dir):
                    final_state = read_state(sync_dir)
                t_str = ", ".join(deploy_targets)
                extra_out: Dict[str, Any] = {
                    "deployed": ok,
                    "targets": deploy_targets,
                    "cohort": deploy_cohort,
                }
                if evicted_kicks:
                    extra_out["evicted"] = evicted_kicks
                if ok:
                    suffix = (
                        "registered cohort preserved (--force)"
                        if preserve_cohort_on_success
                        else "cohort reset to empty"
                    )
                    return emit_result(
                        exit_code=EXIT_OK,
                        code_name="DEPLOYED",
                        action=action,
                        message=f"Atomic deploy SUCCEEDED (targets: {t_str}; {suffix}).",
                        sync_dir=sync_dir,
                        state=final_state,
                        as_json=as_json,
                        extra=extra_out,
                    )
                return emit_result(
                    exit_code=EXIT_DEPLOY_FAILED,
                    code_name="DEPLOY_FAILED",
                    action=action,
                    message=f"Atomic deploy FAILED: {err} (cohort preserved with votes reset).",
                    sync_dir=sync_dir,
                    state=final_state,
                    as_json=as_json,
                    extra=extra_out,
                )

            if wait_after_vote_epoch is not None:
                rc, code_name, wait_msg, final_state = wait_for_deploy_epoch(
                    sync_dir, wait_after_vote_epoch, deadline
                )
                return emit_result(
                    exit_code=rc,
                    code_name=code_name,
                    action="vote-deploy",
                    message=wait_msg,
                    sync_dir=sync_dir,
                    state=final_state,
                    as_json=as_json,
                )

            with StateLock(sync_dir):
                final_state = read_state(sync_dir)
            return emit_result(
                exit_code=EXIT_OK,
                code_name="OK",
                action=action,
                message=response_msg,
                sync_dir=sync_dir,
                state=final_state,
                as_json=as_json,
                extra=response_extra or None,
            )

    except (ValueError, CorruptStateError) as exc:
        return emit_result(
            exit_code=EXIT_USAGE,
            code_name="USAGE_ERROR",
            action=action,
            message=str(exc),
            sync_dir=sync_dir,
            state=None,
            as_json=as_json,
        )


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
