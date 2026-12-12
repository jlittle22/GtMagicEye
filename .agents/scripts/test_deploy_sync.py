#!/usr/bin/env python3
"""
Comprehensive isolated test suite for GT Magic Eye multi-agent deploy synchronization
(`.agents/scripts/deploy-sync.py`, `deploy.sh`, `deploy`, and `pre-deploy-gate.sh`).

Runs exclusively against temporary `GTME_DEPLOY_SYNC_DIR` directories and stubbed
deploy/gate commands — never touches live Cloud Run or host repo state.
"""

from __future__ import annotations

import datetime as dt
import http.server
import json
import os
import re
import signal
import socketserver
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Dict, List, Optional

WORKTREE_ROOT = Path(__file__).resolve().parent.parent.parent
DEPLOY_SH = WORKTREE_ROOT / "deploy.sh"
DEPLOY_WRAPPER = WORKTREE_ROOT / "deploy"
DEPLOY_SYNC_PY = WORKTREE_ROOT / ".agents" / "scripts" / "deploy-sync.py"
PRE_DEPLOY_GATE = WORKTREE_ROOT / ".agents" / "scripts" / "pre-deploy-gate.sh"


class DeploySyncTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="gtme-deploy-sync-test-")
        self.tmp_path = Path(self.tmp_dir.name)
        self.sync_dir = self.tmp_path / "sync"
        self.sync_dir.mkdir(parents=True, exist_ok=True)
        self.log_file = self.tmp_path / "deploys.log"

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def make_env(
        self,
        *,
        deploy_cmd: Optional[str] = None,
        gate_cmd: Optional[str] = "true",
        extra: Optional[Dict[str, str]] = None,
    ) -> Dict[str, str]:
        env = dict(os.environ)
        env["GTME_DEPLOY_SYNC_DIR"] = str(self.sync_dir)
        env["GTME_DEPLOY_GATE_OVERRIDE"] = gate_cmd if gate_cmd is not None else "true"
        if deploy_cmd is not None:
            env["GTME_DEPLOY_CMD_OVERRIDE"] = deploy_cmd
        else:
            env["GTME_DEPLOY_CMD_OVERRIDE"] = (
                f'printf "%s:%s:%s\\n" "$GTME_DEPLOY_TARGET" "$GTME_DEPLOY_TRIGGERED_BY" '
                f'"$GTME_DEPLOY_COHORT" >> "{self.log_file}"'
            )
        env.pop("GTME_AGENT_ID", None)
        env.pop("GTME_DEPLOY_DRY_RUN", None)
        env.pop("GTME_SMOKE_URL_STAGING", None)
        env.pop("GTME_SMOKE_URL_PROD", None)
        if extra:
            env.update(extra)
        return env

    def run_deploy(
        self,
        args: List[str],
        *,
        entrypoint: Path = DEPLOY_SH,
        env: Optional[Dict[str, str]] = None,
        cwd: Optional[Path] = None,
        timeout: float = 15.0,
    ) -> subprocess.CompletedProcess:
        return subprocess.run(
            [str(entrypoint), *args],
            cwd=str(cwd or WORKTREE_ROOT),
            env=env or self.make_env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )

    def read_deploy_lines(self) -> List[str]:
        if not self.log_file.exists():
            return []
        return [ln for ln in self.log_file.read_text(encoding="utf-8").splitlines() if ln.strip()]

    def read_state_raw(self) -> Dict:
        return json.loads((self.sync_dir / "state.json").read_text(encoding="utf-8"))


class TestDeploySyncLifecycle(DeploySyncTestBase):
    def test_help_and_both_entrypoints(self) -> None:
        for entry in (DEPLOY_WRAPPER, DEPLOY_SH):
            res = self.run_deploy(["--help"], entrypoint=entry)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertIn("--intend-to-vote", res.stdout)
            self.assertIn("--vote-deploy", res.stdout)
            self.assertIn("--vote-clear", res.stdout)
            self.assertIn("--remove-intend-to-vote", res.stdout)
            self.assertIn("--vote-kick", res.stdout)
            self.assertIn("--vote-keep", res.stdout)
            self.assertIn("--wait-for", res.stdout)
            self.assertIn("EXIT CODES", res.stdout)

    def test_full_two_agent_lifecycle_vote_clear_and_staging_first_order(self) -> None:
        r1 = self.run_deploy(
            ["--intend-to-vote", "--agent", "alpha", "--target", "prod", "--note", "Batch dedup"]
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)

        r2 = self.run_deploy(
            ["--intend-to-vote", "--agent", "beta", "--target", "staging", "--note", "Scraper fix"],
            entrypoint=DEPLOY_WRAPPER,
        )
        self.assertEqual(r2.returncode, 0, r2.stderr)

        # Alpha votes ready (1/2) -> does not deploy yet
        r3 = self.run_deploy(["--vote-deploy", "--agent", "alpha", "--json"])
        self.assertEqual(r3.returncode, 0, r3.stderr)
        d3 = json.loads(r3.stdout)
        self.assertEqual(d3["phase"], "collecting")
        self.assertEqual(d3["state"]["readyCount"], 1)
        self.assertEqual(self.read_deploy_lines(), [])

        # Alpha clears vote -> MUST STAY in cohort!
        r4 = self.run_deploy(["--vote-clear", "--agent", "alpha", "--json"])
        self.assertEqual(r4.returncode, 0, r4.stderr)
        d4 = json.loads(r4.stdout)
        self.assertIn("alpha", d4["state"]["agents"])
        self.assertFalse(d4["state"]["agents"]["alpha"]["voted"])
        self.assertEqual(d4["state"]["readyCount"], 0)

        # Beta votes ready -> still 1/2 because alpha cleared
        r5 = self.run_deploy(["--vote-deploy", "--agent", "beta"])
        self.assertEqual(r5.returncode, 0, r5.stderr)
        self.assertEqual(self.read_deploy_lines(), [])

        # Alpha re-votes ready -> 2/2 UNANIMOUS -> deploys staging FIRST, then prod, resets cohort!
        r6 = self.run_deploy(["--vote-deploy", "--agent", "alpha", "--json"])
        self.assertEqual(r6.returncode, 0, r6.stderr)
        d6 = json.loads(r6.stdout)
        self.assertEqual(d6["code"], "DEPLOYED")
        self.assertEqual(d6["phase"], "idle")
        self.assertEqual(d6["epoch"], 1)
        self.assertEqual(d6["targets"], ["staging", "prod"])
        self.assertEqual(d6["state"]["agents"], {})

        deploys = self.read_deploy_lines()
        self.assertEqual(len(deploys), 2)
        self.assertTrue(deploys[0].startswith("staging:alpha:"))
        self.assertTrue(deploys[1].startswith("prod:alpha:"))

    def test_unregistered_vote_deploy_rejected(self) -> None:
        r = self.run_deploy(["--vote-deploy", "--agent", "ghost"])
        self.assertEqual(r.returncode, 1)
        self.assertIn("not registered", r.stderr)

    def test_remove_intend_to_vote_empty_vs_auto_trigger_vs_no_deploy(self) -> None:
        # 1. Solo agent removes intent -> cohort becomes empty, NO deploy
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "solo"]).returncode, 0)
        r_rem = self.run_deploy(["--remove-intend-to-vote", "--agent", "solo", "--json"])
        self.assertEqual(r_rem.returncode, 0, r_rem.stderr)
        self.assertEqual(json.loads(r_rem.stdout)["phase"], "idle")
        self.assertEqual(self.read_deploy_lines(), [])

        # 2. Two agents: A votes ready, B leaves with --no-deploy -> no deploy yet
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "b"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "a"]).returncode, 0)
        r_nod = self.run_deploy(["--remove-intend-to-vote", "--agent", "b", "--no-deploy"])
        self.assertEqual(r_nod.returncode, 0, r_nod.stderr)
        self.assertEqual(self.read_deploy_lines(), [])

        # 3. Add C, then C leaves WITHOUT --no-deploy -> remaining {a} is 100% ready -> auto-deploys!
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "c"]).returncode, 0)
        r_trig = self.run_deploy(["--remove-intend-to-vote", "--agent", "c", "--json"])
        self.assertEqual(r_trig.returncode, 0, r_trig.stderr)
        data = json.loads(r_trig.stdout)
        self.assertEqual(data["code"], "DEPLOYED")
        self.assertEqual(data["phase"], "idle")
        self.assertEqual(len(self.read_deploy_lines()), 1)
        self.assertTrue(self.read_deploy_lines()[0].startswith("staging:c:"))


class TestDiagnosticsAndKickVoting(DeploySyncTestBase):
    def test_status_live_pid_dead_proc_stale_and_heartbeat(self) -> None:
        live_proc = subprocess.Popen(["sleep", "30"])
        dead_proc = subprocess.Popen(["true"])
        dead_proc.wait()
        try:
            self.assertEqual(
                self.run_deploy(
                    ["--intend-to-vote", "--agent", "alive-one", "--pid", str(live_proc.pid), "--note", "Coding"]
                ).returncode,
                0,
            )
            self.assertEqual(
                self.run_deploy(
                    ["--intend-to-vote", "--agent", "dead-one", "--pid", str(dead_proc.pid), "--note", "Crashed"]
                ).returncode,
                0,
            )
            self.assertEqual(
                self.run_deploy(
                    ["--intend-to-vote", "--agent", "stale-one", "--pid", str(live_proc.pid), "--note", "Stuck"]
                ).returncode,
                0,
            )

            # Backdate stale-one's updatedAt to 60 minutes ago
            st = self.read_state_raw()
            old_ts = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=60)).strftime(
                "%Y-%m-%dT%H:%M:%SZ"
            )
            st["agents"]["stale-one"]["updatedAt"] = old_ts
            (self.sync_dir / "state.json").write_text(json.dumps(st), encoding="utf-8")

            res_json = self.run_deploy(["--status", "--json"])
            self.assertEqual(res_json.returncode, 0, res_json.stderr)
            diag = json.loads(res_json.stdout)["state"]
            self.assertTrue(diag["agents"]["alive-one"]["pidAlive"])
            self.assertEqual(diag["agents"]["alive-one"]["health"], "ACTIVE")
            self.assertFalse(diag["agents"]["dead-one"]["pidAlive"])
            self.assertEqual(diag["agents"]["dead-one"]["health"], "DEAD_PROC")
            self.assertTrue(diag["agents"]["stale-one"]["stale"])
            self.assertEqual(diag["agents"]["stale-one"]["health"], "STALE")

            res_table = self.run_deploy(["--status"])
            self.assertEqual(res_table.returncode, 0)
            self.assertIn("DEAD_PROC", res_table.stdout)
            self.assertIn("(DEAD)", res_table.stdout)
            self.assertIn("(UP)", res_table.stdout)
            self.assertIn("STALE", res_table.stdout)

            # Heartbeat refreshes stale-one back to ACTIVE
            hb = self.run_deploy(
                ["--heartbeat", "--agent", "stale-one", "--pid", str(live_proc.pid), "--note", "Back online"]
            )
            self.assertEqual(hb.returncode, 0, hb.stderr)
            diag2 = json.loads(self.run_deploy(["--status", "--json"]).stdout)["state"]
            self.assertEqual(diag2["agents"]["stale-one"]["health"], "ACTIVE")
            self.assertEqual(diag2["agents"]["stale-one"]["note"], "Back online")
        finally:
            live_proc.terminate()
            live_proc.wait()

    def test_kick_vote_tie_break_defender_favor_and_majority_eviction(self) -> None:
        # N = 2 -> 1-vs-1 tie breaks in defender's favor (needs 2)
        for ag in ("a", "b"):
            self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", ag]).returncode, 0)
        r_n2 = self.run_deploy(["--vote-kick", "b", "--agent", "a", "--reason", "Idle", "--json"])
        self.assertEqual(r_n2.returncode, 0, r_n2.stderr)
        d_n2 = json.loads(r_n2.stdout)
        self.assertIn("b", d_n2["state"]["agents"])
        self.assertEqual(d_n2["state"]["kickProposals"]["b"]["needed"], 2)

        # Self-kick rejected & outsider voter rejected
        self.assertEqual(self.run_deploy(["--vote-kick", "a", "--agent", "a"]).returncode, 1)
        self.assertEqual(self.run_deploy(["--vote-kick", "b", "--agent", "outsider"]).returncode, 1)

        # Defender calls --vote-keep -> recorded in votesAgainst AND keepReasons persisted & shown!
        r_keep = self.run_deploy(["--vote-keep", "b", "--agent", "b", "--reason", "Running tests", "--json"])
        self.assertEqual(r_keep.returncode, 0, r_keep.stderr)
        d_keep = json.loads(r_keep.stdout)
        self.assertIn("b", d_keep["state"]["kickProposals"]["b"]["votesAgainst"])
        self.assertEqual(d_keep["state"]["kickProposals"]["b"]["keepReasons"]["b"], "Running tests")
        st_table = self.run_deploy(["--status"]).stdout
        self.assertIn("Running tests", st_table)

        # Peer switches from FOR to AGAINST via --vote-keep -> removes from votesFor & closes if empty
        # First add c & d -> N = 4 (needs 3; 2-vs-2 tie MUST favor defender!)
        for ag in ("c", "d"):
            self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", ag]).returncode, 0)
        r_n4_tie = self.run_deploy(["--vote-kick", "b", "--agent", "c", "--json"])
        self.assertEqual(r_n4_tie.returncode, 0, r_n4_tie.stderr)
        d_n4_tie = json.loads(r_n4_tie.stdout)
        self.assertIn("b", d_n4_tie["state"]["agents"])  # 2/4 tie -> defender stays!
        self.assertEqual(len(d_n4_tie["state"]["kickProposals"]["b"]["votesFor"]), 2)
        self.assertEqual(d_n4_tie["state"]["kickProposals"]["b"]["needed"], 3)

        # C switches FOR -> AGAINST -> votesFor drops back to 1
        r_switch = self.run_deploy(["--vote-keep", "b", "--agent", "c", "--reason", "Seeing progress", "--json"])
        self.assertEqual(r_switch.returncode, 0, r_switch.stderr)
        d_sw = json.loads(r_switch.stdout)
        self.assertEqual(d_sw["state"]["kickProposals"]["b"]["votesFor"], ["a"])
        self.assertIn("c", d_sw["state"]["kickProposals"]["b"]["votesAgainst"])
        self.assertEqual(d_sw["state"]["kickProposals"]["b"]["keepReasons"]["c"], "Seeing progress")

        # C switches back to FOR, then D joins -> 3/4 strict majority -> B evicted!
        self.assertEqual(self.run_deploy(["--vote-kick", "b", "--agent", "c"]).returncode, 0)
        r_n4_evict = self.run_deploy(["--vote-kick", "b", "--agent", "d", "--json"])
        self.assertEqual(r_n4_evict.returncode, 0, r_n4_evict.stderr)
        d_n4_evict = json.loads(r_n4_evict.stdout)
        self.assertNotIn("b", d_n4_evict["state"]["agents"])
        self.assertEqual(d_n4_evict["evicted"][0]["target"], "b")

        # Evicted B cannot silently re-enter with --vote-deploy (even with --wait!)
        for flags in (["--vote-deploy", "--agent", "b"], ["--vote-deploy", "--agent", "b", "--wait"]):
            r_reenter = self.run_deploy(flags)
            self.assertEqual(r_reenter.returncode, 1, f"Expected 1 for {flags}: {r_reenter.stdout}")
            self.assertIn("evicted", r_reenter.stderr)
            self.assertIn("Idle", r_reenter.stderr)

        # Test --vote-kick --no-deploy suppresses auto-deploy even when remaining are 100% voted
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "a"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "c"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-kick", "d", "--agent", "a", "--no-deploy"]).returncode, 0)
        r_nd = self.run_deploy(["--vote-kick", "d", "--agent", "c", "--no-deploy", "--json"])
        self.assertEqual(r_nd.returncode, 0, r_nd.stderr)
        self.assertNotIn("d", json.loads(r_nd.stdout)["state"]["agents"])
        self.assertEqual(self.read_deploy_lines(), [])

        # Test --vote-kick-clear closes proposal when last FOR vote retracts
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "e"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-kick", "e", "--agent", "a"]).returncode, 0)
        r_clr = self.run_deploy(["--vote-kick-clear", "e", "--agent", "a", "--json"])
        self.assertEqual(r_clr.returncode, 0, r_clr.stderr)
        self.assertNotIn("e", json.loads(r_clr.stdout)["state"]["kickProposals"])

    def test_multi_target_cascading_eviction_triggers_unanimous_deploy(self) -> None:
        # N = 4: healthy A & B vote ready; X & Y are stuck
        for ag in ("a", "b", "x", "y"):
            self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", ag]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "a"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "b"]).returncode, 0)

        # A & B both propose kicking Y (2/4 tie -> Y stays for now)
        self.assertEqual(self.run_deploy(["--vote-kick", "y", "--agent", "a", "--reason", "Stuck Y"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-kick", "y", "--agent", "b"]).returncode, 0)
        # A, B, and Y (3/4!) kick X -> X evicted -> N drops 4->3 -> Y now has 2/3 majority ->
        # Y cascades & is evicted too! Surviving {a, b} are 100% voted ready -> atomic deploy triggers!
        self.assertEqual(self.run_deploy(["--vote-kick", "x", "--agent", "a", "--reason", "Stuck X"]).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-kick", "x", "--agent", "b"]).returncode, 0)
        r_cascade = self.run_deploy(["--vote-kick", "x", "--agent", "y", "--json"])
        self.assertEqual(r_cascade.returncode, 0, r_cascade.stderr)
        data = json.loads(r_cascade.stdout)
        self.assertEqual([e["target"] for e in data["evicted"]], ["x", "y"])
        self.assertEqual(data["code"], "DEPLOYED")
        self.assertEqual(data["phase"], "idle")
        self.assertEqual(data["cohort"], ["a", "b"])
        self.assertEqual(len(self.read_deploy_lines()), 1)


class TestConcurrencyLockingWaitingAndRecovery(DeploySyncTestBase):
    def test_deploy_lock_blocks_and_wait_wakes_immediately(self) -> None:
        release_file = self.tmp_path / "release-deploy"
        slow_cmd = (
            f'while [ ! -f "{release_file}" ]; do sleep 0.02; done; '
            f'printf "%s\\n" "$GTME_DEPLOY_TARGET" >> "{self.log_file}"'
        )
        env = self.make_env(deploy_cmd=slow_cmd)
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"], env=env).returncode, 0)

        # Start slow deploy in background
        deployer = subprocess.Popen(
            [str(DEPLOY_SH), "--vote-deploy", "--agent", "a"],
            cwd=str(WORKTREE_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        waiter_unlock = None
        waiter_reg = None
        try:
            # Wait briefly until phase == deploying
            deadline = time.monotonic() + 5.0
            st = {}
            while time.monotonic() < deadline:
                st = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)
                if st["phase"] == "deploying":
                    break
                time.sleep(0.03)
            self.assertEqual(st.get("phase"), "deploying")

            # Mutating commands MUST fail fast with exit 4 (LOCKED)
            for cmd_args in (
                ["--intend-to-vote", "--agent", "late"],
                ["--vote-deploy", "--agent", "late"],
                ["--vote-clear", "--agent", "a"],
                ["--remove-intend-to-vote", "--agent", "a"],
                ["--force-reset"],
                ["staging"],
            ):
                r_blk = self.run_deploy(cmd_args, env=env)
                self.assertEqual(r_blk.returncode, 4, f"{cmd_args} expected 4, got {r_blk.returncode}: {r_blk.stderr}")

            # Start blocking `--wait-for unlock` and `--intend-to-vote --wait` while locked
            waiter_unlock = subprocess.Popen(
                [str(DEPLOY_SH), "--wait-for", "unlock"],
                cwd=str(WORKTREE_ROOT),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            waiter_reg = subprocess.Popen(
                [str(DEPLOY_SH), "--intend-to-vote", "--agent", "latecomer", "--wait", "--json"],
                cwd=str(WORKTREE_ROOT),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            time.sleep(0.15)
        finally:
            release_file.write_text("go\n", encoding="utf-8")

        d_out, d_err = deployer.communicate(timeout=10)
        self.assertEqual(deployer.returncode, 0, d_err)

        u_out, u_err = waiter_unlock.communicate(timeout=5)
        self.assertEqual(waiter_unlock.returncode, 0, u_err)
        r_out, r_err = waiter_reg.communicate(timeout=5)
        self.assertEqual(waiter_reg.returncode, 0, r_err)
        reg_json = json.loads(r_out)
        self.assertEqual(reg_json["epoch"], 1)
        self.assertIn("latecomer", reg_json["state"]["agents"])

    def test_vote_deploy_wait_for_peers_and_timeout(self) -> None:
        env = self.make_env()
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"], env=env).returncode, 0)
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "b"], env=env).returncode, 0)

        # Agent A votes and blocks waiting on B + deploy
        waiter_a = subprocess.Popen(
            [str(DEPLOY_SH), "--vote-deploy", "--agent", "a", "--wait", "--json"],
            cwd=str(WORKTREE_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        # Wait until A's vote is recorded
        for _ in range(50):
            st = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)["state"]
            if st["agents"]["a"]["voted"]:
                break
            time.sleep(0.02)
        self.assertTrue(st["agents"]["a"]["voted"])

        # Short --wait-for deploy --timeout 0.2 must exit 5 (TIMEOUT)
        r_to = self.run_deploy(["--wait-for", "deploy", "--timeout", "0.2"], env=env)
        self.assertEqual(r_to.returncode, 5, r_to.stderr)

        # B votes -> triggers deploy -> waiter_a wakes immediately with exit 0!
        r_b = self.run_deploy(["--vote-deploy", "--agent", "b"], env=env)
        self.assertEqual(r_b.returncode, 0, r_b.stderr)
        a_out, a_err = waiter_a.communicate(timeout=5)
        self.assertEqual(waiter_a.returncode, 0, a_err)
        self.assertEqual(json.loads(a_out)["code"], "DEPLOYED")

    def test_deploy_failure_preserves_cohort_wakes_waiter_with_exit_2_and_retries(self) -> None:
        fail_env = self.make_env(deploy_cmd="echo 'simulated cloud run failure' >&2; exit 1")
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"], env=fail_env).returncode, 0)
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "b"], env=fail_env).returncode, 0)

        waiter_a = subprocess.Popen(
            [str(DEPLOY_SH), "--vote-deploy", "--agent", "a", "--wait", "--json"],
            cwd=str(WORKTREE_ROOT),
            env=fail_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for _ in range(50):
            if json.loads(self.run_deploy(["--status", "--json"], env=fail_env).stdout)["state"]["agents"]["a"]["voted"]:
                break
            time.sleep(0.02)

        r_fail = self.run_deploy(["--vote-deploy", "--agent", "b", "--json"], env=fail_env)
        self.assertEqual(r_fail.returncode, 2)
        d_fail = json.loads(r_fail.stdout)
        self.assertEqual(d_fail["code"], "DEPLOY_FAILED")
        self.assertEqual(d_fail["phase"], "collecting")
        self.assertEqual(set(d_fail["state"]["agents"].keys()), {"a", "b"})
        self.assertFalse(d_fail["state"]["agents"]["a"]["voted"])
        self.assertFalse(d_fail["state"]["agents"]["b"]["voted"])

        # Waiter A also wakes with exit 2
        waiter_a.communicate(timeout=5)
        self.assertEqual(waiter_a.returncode, 2)

        # Retry with passing deploy succeeds cleanly!
        ok_env = self.make_env()
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "a"], env=ok_env).returncode, 0)
        r_retry = self.run_deploy(["--vote-deploy", "--agent", "b", "--json"], env=ok_env)
        self.assertEqual(r_retry.returncode, 0, r_retry.stderr)
        self.assertEqual(json.loads(r_retry.stdout)["phase"], "idle")

    def test_sigkill_crashed_deployer_auto_heals(self) -> None:
        env = self.make_env(deploy_cmd="sleep 15")
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"], env=env).returncode, 0)
        proc = subprocess.Popen(
            [str(DEPLOY_SH), "--vote-deploy", "--agent", "a"],
            cwd=str(WORKTREE_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for _ in range(80):
            st = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)
            if st["phase"] == "deploying":
                break
            time.sleep(0.02)
        self.assertEqual(st["phase"], "deploying")

        # Hard-kill deployer with SIGKILL (no finally block runs!)
        proc.send_signal(signal.SIGKILL)
        proc.wait(timeout=5)
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()

        # Next --status call auto-heals immediately!
        healed = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)["state"]
        self.assertEqual(healed["phase"], "collecting")
        self.assertFalse(healed["locked"])
        self.assertEqual(healed["lastDeploy"]["status"], "crashed")
        self.assertFalse(healed["agents"]["a"]["voted"])

    def test_concurrent_multiprocess_vote_deploy_race(self) -> None:
        env = self.make_env()
        agents = [f"worker-{i}" for i in range(6)]
        for ag in agents:
            self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", ag], env=env).returncode, 0)

        barrier = threading.Barrier(len(agents))
        results: List[int] = []
        lock = threading.Lock()

        def vote_worker(ag: str) -> None:
            barrier.wait()
            res = self.run_deploy(["--vote-deploy", "--agent", ag], env=env)
            with lock:
                results.append(res.returncode)

        threads = [threading.Thread(target=vote_worker, args=(ag,)) for ag in agents]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)

        self.assertEqual(len(results), 6)
        self.assertTrue(all(rc == 0 for rc in results), f"Unexpected exit codes: {results}")
        # Exactly ONE atomic deploy occurred!
        self.assertEqual(len(self.read_deploy_lines()), 1)
        final = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)["state"]
        self.assertEqual(final["phase"], "idle")
        self.assertEqual(final["epoch"], 1)
        self.assertEqual(final["agents"], {})

    def test_legacy_direct_deploy_operator_overrides_and_corrupt_recovery(self) -> None:
        env = self.make_env()
        # Empty cohort -> legacy direct deploy works (and `all` deploys staging BEFORE prod!)
        r_all = self.run_deploy(["all"], env=env)
        self.assertEqual(r_all.returncode, 0, r_all.stderr)
        lines = self.read_deploy_lines()
        self.assertEqual([ln.split(":")[0] for ln in lines], ["staging", "prod"])

        # Active cohort -> direct deploy blocked with exit 3 unless --force
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"], env=env).returncode, 0)
        r_blk = self.run_deploy(["staging"], env=env)
        self.assertEqual(r_blk.returncode, 3)

        r_force = self.run_deploy(["staging", "--force", "--json"], env=env)
        self.assertEqual(r_force.returncode, 0, r_force.stderr)
        # --force preserves registered agents!
        self.assertIn("a", json.loads(r_force.stdout)["state"]["agents"])
        self.assertEqual(self.run_deploy(["--drop-agent", "a"], env=env).returncode, 0)

        # Prior wave agent cannot falsely get "already deployed" on wave 2 with --vote-deploy --wait!
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "wave1"], env=env).returncode, 0)
        self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", "wave1"], env=env).returncode, 0)
        # Wave 1 finished & reset; now wave1 forgets --intend-to-vote and runs --vote-deploy --wait -> MUST exit 1!
        r_stale_wait = self.run_deploy(["--vote-deploy", "--agent", "wave1", "--wait"], env=env)
        self.assertEqual(r_stale_wait.returncode, 1, r_stale_wait.stdout)
        self.assertIn("not registered", r_stale_wait.stderr)

        # Idempotent --intend-to-vote preserves prior target when --target omitted
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "shipper", "--target", "prod"], env=env).returncode, 0)
        r_re = self.run_deploy(["--intend-to-vote", "--agent", "shipper", "--note", "updated", "--json"], env=env)
        self.assertEqual(json.loads(r_re.stdout)["state"]["agents"]["shipper"]["target"], "prod")
        self.assertEqual(self.run_deploy(["--drop-agent", "shipper"], env=env).returncode, 0)

        # Invalid --timeout nan / inf rejected cleanly
        self.assertEqual(self.run_deploy(["--wait-for", "unlock", "--timeout", "nan"], env=env).returncode, 1)
        self.assertEqual(self.run_deploy(["--wait-for", "unlock", "--timeout", "inf"], env=env).returncode, 1)

        # Operator --drop-agent
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "stuck"], env=env).returncode, 0)
        self.assertEqual(self.run_deploy(["--drop-agent", "stuck"], env=env).returncode, 0)

        # Corrupted state.json refuses silent wipe, recovered cleanly by --force-reset
        (self.sync_dir / "state.json").write_text("{broken json", encoding="utf-8")
        self.assertEqual(self.run_deploy(["--status"], env=env).returncode, 1)
        r_rst = self.run_deploy(["--force-reset", "--json"], env=env)
        self.assertEqual(r_rst.returncode, 0, r_rst.stderr)
        self.assertTrue(json.loads(r_rst.stdout)["recoveredCorruptState"])
        self.assertEqual(self.run_deploy(["--status"], env=env).returncode, 0)

    def test_wait_for_deploy_zero_cpu_no_inotify_self_spin(self) -> None:
        env = self.make_env()
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "a"], env=env).returncode, 0)
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "b"], env=env).returncode, 0)

        # Measure child CPU time during an 0.8s wait (must NOT spin at 100% CPU!)
        t_start = os.times()
        r = self.run_deploy(["--wait-for", "deploy", "--timeout", "0.8"], env=env)
        t_end = os.times()
        self.assertEqual(r.returncode, 5)
        child_cpu = (t_end.children_user - t_start.children_user) + (
            t_end.children_system - t_start.children_system
        )
        # Python startup alone is ~0.04-0.26s under load; a 100% spin loop would burn >= 0.70s CPU!
        self.assertLess(child_cpu, 0.40, f"wait-for deploy spun CPU ({child_cpu:.3f}s over 0.8s wall)")

    def test_concurrent_status_readers_never_cause_spurious_locked_errors(self) -> None:
        env = self.make_env()
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "w1"], env=env).returncode, 0)
        self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", "w2"], env=env).returncode, 0)

        stop_flag = threading.Event()
        spurious_locks: List[int] = []
        lock = threading.Lock()

        def reader_loop() -> None:
            while not stop_flag.is_set():
                res = self.run_deploy(["--status", "--json"], env=env)
                if res.returncode != 0:
                    with lock:
                        spurious_locks.append(res.returncode)

        readers = [threading.Thread(target=reader_loop) for _ in range(3)]
        for t in readers:
            t.start()
        try:
            for i in range(10):
                r_hb = self.run_deploy(["--heartbeat", "--agent", "w1", "--note", f"step {i}"], env=env)
                if r_hb.returncode != 0:
                    spurious_locks.append(r_hb.returncode)
            r_v1 = self.run_deploy(["--vote-deploy", "--agent", "w1"], env=env)
            r_v2 = self.run_deploy(["--vote-deploy", "--agent", "w2"], env=env)
            if r_v1.returncode != 0:
                spurious_locks.append(r_v1.returncode)
            if r_v2.returncode != 0:
                spurious_locks.append(r_v2.returncode)
        finally:
            stop_flag.set()
            for t in readers:
                t.join(timeout=5)

        self.assertEqual(spurious_locks, [], f"Encountered spurious lock/error codes: {spurious_locks}")

    def test_concurrent_multiprocess_vote_kick_race(self) -> None:
        env = self.make_env()
        for ag in ("a", "b", "c", "stuck"):
            self.assertEqual(self.run_deploy(["--intend-to-vote", "--agent", ag], env=env).returncode, 0)
        for ag in ("a", "b", "c"):
            self.assertEqual(self.run_deploy(["--vote-deploy", "--agent", ag], env=env).returncode, 0)

        barrier = threading.Barrier(3)
        codes: List[int] = []
        lock = threading.Lock()

        def kick_worker(ag: str) -> None:
            barrier.wait()
            res = self.run_deploy(["--vote-kick", "stuck", "--agent", ag, "--reason", "wedged"], env=env)
            with lock:
                codes.append(res.returncode)

        threads = [threading.Thread(target=kick_worker, args=(ag,)) for ag in ("a", "b", "c")]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)

        # Wait until cohort finishes deploying; exactly 1 atomic deploy must occur!
        self.assertEqual(len(self.read_deploy_lines()), 1)
        st = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)["state"]
        self.assertEqual(st["phase"], "idle")
        self.assertEqual(st["epoch"], 1)

    def test_linked_git_worktree_shares_sync_state(self) -> None:
        # Build a clean temp git repo + linked worktree without GTME_DEPLOY_SYNC_DIR override!
        repo_a = self.tmp_path / "repo-main"
        repo_wt = self.tmp_path / "repo-wt"
        repo_a.mkdir()
        subprocess.run(["git", "init", "-q", "-b", "main"], cwd=str(repo_a), check=True)
        subprocess.run(["git", "config", "user.email", "test@gtme.local"], cwd=str(repo_a), check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=str(repo_a), check=True)
        (repo_a / "README.md").write_text("hi\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=str(repo_a), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(repo_a), check=True)
        subprocess.run(
            ["git", "worktree", "add", "-q", "-b", "feat/wt", str(repo_wt), "HEAD"],
            cwd=str(repo_a),
            check=True,
        )

        base_env = dict(os.environ)
        base_env.pop("GTME_DEPLOY_SYNC_DIR", None)
        base_env["GTME_DEPLOY_GATE_OVERRIDE"] = "true"

        env_main = {**base_env, "GTME_REPO_ROOT": str(repo_a)}
        env_wt = {**base_env, "GTME_REPO_ROOT": str(repo_wt)}

        r1 = subprocess.run(
            ["python3", str(DEPLOY_SYNC_PY), "--intend-to-vote", "--agent", "main-ag"],
            cwd=str(repo_a),
            env=env_main,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r1.returncode, 0, r1.stderr)

        r2 = subprocess.run(
            ["python3", str(DEPLOY_SYNC_PY), "--intend-to-vote", "--agent", "wt-ag"],
            cwd=str(repo_wt),
            env=env_wt,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r2.returncode, 0, r2.stderr)

        st_wt = json.loads(
            subprocess.run(
                ["python3", str(DEPLOY_SYNC_PY), "--status", "--json"],
                cwd=str(repo_wt),
                env=env_wt,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )["state"]
        self.assertEqual(set(st_wt["agents"].keys()), {"main-ag", "wt-ag"})
        self.assertEqual(st_wt["agents"]["main-ag"]["branch"], "main")
        self.assertEqual(st_wt["agents"]["wt-ag"]["branch"], "feat/wt")

        # Also verify dirtyFiles count & missing worktree DEAD_PROC detection
        (repo_wt / "dirty.txt").write_text("uncommitted\n", encoding="utf-8")
        st_dirty = json.loads(
            subprocess.run(
                ["python3", str(DEPLOY_SYNC_PY), "--status", "--json"],
                cwd=str(repo_a),
                env=env_main,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )["state"]
        self.assertEqual(st_dirty["agents"]["wt-ag"]["dirtyFiles"], 1)
        self.assertEqual(st_dirty["agents"]["main-ag"]["dirtyFiles"], 0)
        (repo_wt / "dirty.txt").unlink()

        # Sync files MUST live inside git-common-dir and never dirty git status!
        for d in (repo_a, repo_wt):
            porcelain = subprocess.run(
                ["git", "-C", str(d), "status", "--porcelain"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout.strip()
            self.assertEqual(porcelain, "", f"Dirty git status in {d}: {porcelain}")

        # Remove linked worktree -> wt-ag health immediately flips to DEAD_PROC!
        subprocess.run(["git", "-C", str(repo_a), "worktree", "remove", "--force", str(repo_wt)], check=True)
        st_gone = json.loads(
            subprocess.run(
                ["python3", str(DEPLOY_SYNC_PY), "--status", "--json"],
                cwd=str(repo_a),
                env=env_main,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )["state"]
        self.assertFalse(st_gone["agents"]["wt-ag"]["worktreeExists"])
        self.assertEqual(st_gone["agents"]["wt-ag"]["health"], "DEAD_PROC")


class TestLiveSmokeCheck(DeploySyncTestBase):
    def _start_mock_server(self, *, fail_staging_js: bool = False):
        policy_txt = (WORKTREE_ROOT / "shared" / "policy.js").read_text(encoding="utf-8")
        policy_ver = re.search(r'CURRENT_POLICY_VERSION\s*=\s*["\']([^"\']+)["\']', policy_txt).group(1)
        pkg_ver = json.loads((WORKTREE_ROOT / "package.json").read_text(encoding="utf-8"))["version"]

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_GET(self):
                if self.path == "/api/policy/status":
                    body = json.dumps({"currentVersion": policy_ver, "upcomingNotice": None}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                elif self.path == "/grass-touchers.js":
                    if fail_staging_js:
                        body = b'var API = "http://127.0.0.1:8080";'
                    else:
                        body = b'var API = "https://grass-touchers-staging-543290570164.us-west1.run.app";'
                    self.send_response(200)
                    self.send_header("Content-Type", "application/javascript")
                elif self.path == "/grass-touchers.user.js":
                    body = f"// ==UserScript==\n// @version {pkg_ver}\n// ==/UserScript==\n".encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/javascript")
                elif self.path == "/privacy":
                    body = b"<!doctype html><html><body>Privacy</body></html>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                else:
                    body = b"not found"
                    self.send_response(404)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        httpd = socketserver.TCPServer(("127.0.0.1", 0), Handler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        return httpd, f"http://127.0.0.1:{port}"

    def test_staging_smoke_pass_and_failure_aborts_before_prod(self) -> None:
        # 1. Healthy smoke check passes
        good_srv, good_url = self._start_mock_server(fail_staging_js=False)
        try:
            env = self.make_env(extra={"GTME_SMOKE_URL_STAGING": good_url})
            r_ok = self.run_deploy(["staging"], env=env)
            self.assertEqual(r_ok.returncode, 0, r_ok.stderr)
            self.assertEqual(len(self.read_deploy_lines()), 1)
        finally:
            good_srv.shutdown()
            good_srv.server_close()

        # 2. Bad staging bundle (leaks 127.0.0.1) aborts `all` BEFORE touching prod, exit 2, resets votes
        self.log_file.unlink(missing_ok=True)
        bad_srv, bad_url = self._start_mock_server(fail_staging_js=True)
        try:
            env = self.make_env(extra={"GTME_SMOKE_URL_STAGING": bad_url})
            self.assertEqual(
                self.run_deploy(["--intend-to-vote", "--agent", "ship", "--target", "all"], env=env).returncode,
                0,
            )
            r_fail = self.run_deploy(["--vote-deploy", "--agent", "ship", "--json"], env=env)
            self.assertEqual(r_fail.returncode, 2, r_fail.stdout)
            lines = self.read_deploy_lines()
            # Staging ran, prod NEVER ran!
            self.assertEqual([ln.split(":")[0] for ln in lines], ["staging"])
            st = json.loads(self.run_deploy(["--status", "--json"], env=env).stdout)["state"]
            self.assertIn("ship", st["agents"])
            self.assertFalse(st["agents"]["ship"]["voted"])
        finally:
            bad_srv.shutdown()
            bad_srv.server_close()


class TestPreDeployGateHook(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory(prefix="gtme-hook-test-")
        # Dummy failing repo (npm run typecheck fails immediately!)
        self.bad_repo = Path(self.tmp_dir.name) / "bad"
        self.bad_repo.mkdir()
        (self.bad_repo / "package.json").write_text(
            json.dumps(
                {
                    "scripts": {
                        "typecheck": "exit 1",
                        "lint": "exit 1",
                        "test": "exit 1",
                        "build": "exit 1",
                    }
                }
            ),
            encoding="utf-8",
        )
        # Dummy passing repo to verify raw deploys are STILL unconditionally blocked
        self.good_repo = Path(self.tmp_dir.name) / "good"
        self.good_repo.mkdir()
        (self.good_repo / "package.json").write_text(
            json.dumps(
                {
                    "scripts": {
                        "typecheck": "exit 0",
                        "lint": "exit 0",
                        "test": "exit 0",
                        "build": "exit 0",
                    }
                }
            ),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def run_hook(self, cmd: str, harness: str = "agy", repo: Optional[Path] = None) -> str:
        if harness == "claude":
            payload = json.dumps({"tool_input": {"command": cmd}})
        else:
            payload = json.dumps({"toolCall": {"args": {"CommandLine": cmd}}})
        env = {**os.environ, "GTME_GATE_REPO_ROOT": str(repo or self.bad_repo)}
        res = subprocess.run(
            [str(PRE_DEPLOY_GATE)],
            input=payload,
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        return res.stdout.strip()

    def test_allows_coordination_and_diagnostic_commands(self) -> None:
        allowed_cmds = [
            "./deploy --help",
            "./deploy.sh --status",
            "./deploy --status --json",
            "./deploy --intend-to-vote --agent feat-a --target staging",
            "./deploy.sh --heartbeat --agent feat-a",
            "./deploy --vote-clear --agent feat-a",
            "./deploy --remove-intend-to-vote --agent feat-a",
            "./deploy --vote-kick bad-agent --agent feat-a --reason dead",
            "./deploy --vote-keep feat-a --agent feat-a",
            "./deploy --vote-kick-clear bad-agent --agent feat-a",
            "./deploy --wait-for unlock",
            "./deploy --wait-for deploy --timeout 30",
            "./deploy --drop-agent dead-one",
            "./deploy --force-reset",
            "git status && ls -la",
            "npm run build && npm test",
            "git add deploy.sh",
            "git diff deploy.sh",
            "grep foo deploy.sh",
            "cat .agents/scripts/deploy-sync.py",
            "ls -la ./deploy",
            "chmod +x deploy.sh",
            'python3 -B -m unittest discover -s .agents/scripts -p "test_*.py"',
        ]
        for cmd in allowed_cmds:
            out_agy = json.loads(self.run_hook(cmd, "agy"))
            self.assertEqual(out_agy["decision"], "allow", f"agy should allow: {cmd}")
            out_claude = self.run_hook(cmd, "claude")
            self.assertEqual(out_claude, "", f"claude should allow: {cmd}")

    def test_blocks_vote_deploy_direct_and_chained_deploy_when_checks_fail(self) -> None:
        gated_cmds = [
            "./deploy --vote-deploy --agent feat-a",
            "./deploy.sh --vote-deploy --agent feat-a --wait",
            "./deploy staging",
            "./deploy.sh",
            "./deploy.sh all",
            "./deploy --status && ./deploy staging",
            "./deploy prod\n./deploy --status",
            "./deploy --status\n./deploy staging",
            "./deploy staging --note --status",
            "(./deploy prod)",
            'bash -c "./deploy.sh staging"',
            'bash -lc "./deploy.sh prod"',
            'FOO=1 bash -ec "./deploy staging"',
            'env bash -c "./deploy.sh prod"',
            'eval "./deploy staging"',
            "python3 .agents/scripts/deploy-sync.py --vote-deploy --agent feat-a",
            "bash ./deploy.sh prod",
            "sh deploy.sh staging",
        ]
        for cmd in gated_cmds:
            out_agy = json.loads(self.run_hook(cmd, "agy"))
            self.assertEqual(out_agy["decision"], "deny", f"agy should deny: {cmd}")
            out_claude = json.loads(self.run_hook(cmd, "claude"))
            self.assertEqual(
                out_claude["hookSpecificOutput"]["permissionDecision"],
                "deny",
                f"claude should deny: {cmd}",
            )

    def test_allows_deploy_when_all_checks_pass_and_always_blocks_raw_deploys(self) -> None:
        # Passing repo allows synchronized `./deploy --vote-deploy`
        out_ok = json.loads(self.run_hook("./deploy --vote-deploy --agent feat-a", "agy", self.good_repo))
        self.assertEqual(out_ok["decision"], "allow")

        # Raw npm/gcloud deploy commands are ALWAYS denied even when checks pass
        raw_cmds = [
            "npm run deploy",
            "npm run deploy:staging",
            "npm run -s deploy",
            "gcloud run deploy grass-touchers --source .",
            'bash -lc "npm run deploy:staging"',
            "git status && gcloud run deploy grass-touchers-staging --source .",
        ]
        for cmd in raw_cmds:
            out_agy = json.loads(self.run_hook(cmd, "agy", self.good_repo))
            self.assertEqual(out_agy["decision"], "deny", f"agy must block raw deploy: {cmd}")
            self.assertIn("./deploy", out_agy["reason"])
            out_claude = json.loads(self.run_hook(cmd, "claude", self.good_repo))
            self.assertEqual(
                out_claude["hookSpecificOutput"]["permissionDecision"],
                "deny",
                f"claude must block raw deploy: {cmd}",
            )


if __name__ == "__main__":
    unittest.main()
