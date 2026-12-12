#!/usr/bin/env bash
# Vendor-agnostic PreToolUse deploy guardrail (supports both Antigravity `.agents/hooks.json`
# and Claude Code `.claude/settings.json` hook payloads).
#
# Intercepts:
# - Raw `npm run deploy`, `npm run deploy:staging`, and `gcloud run deploy` invocations ->
#   DENIED unconditionally, steering agents to the synchronized `./deploy` barrier.
# - `./deploy`, `./deploy.sh`, and `deploy-sync.py` invocations (including multi-line
#   scripts, chained commands, subshells, wrappers, and `bash -lc`/`eval`):
#   - Allows read-only / coordination / kick-vote / wait commands immediately so agents can
#     inspect `--status`, register `--intend-to-vote`, heartbeat, wait, or kick stuck peers
#     even while another agent is mid-edit.
#   - Enforces `npm run typecheck`, `npm run lint`, `npm test`, and `npm run build` before
#     allowing `--vote-deploy` or direct `./deploy[.sh]` commands.
set -euo pipefail

PAYLOAD="$(cat)"

PARSED="$(printf '%s' "$PAYLOAD" | python3 -c '
import json, os, shlex, sys

NON_DEPLOY_FLAGS = {
    "-h", "--help", "--status", "--intend-to-vote", "--heartbeat",
    "--vote-clear", "--remove-intend-to-vote", "--vote-kick",
    "--vote-keep", "--vote-kick-clear", "--wait-for",
    "--drop-agent", "--force-reset",
}

VALUE_FLAGS = {
    "--agent", "--target", "--note", "--reason", "--pid", "--timeout",
    "--vote-kick", "--vote-keep", "--vote-kick-clear", "--wait-for",
    "--drop-agent",
}

SHELL_BINS = {"bash", "sh", "zsh", "dash", "source", "."}
PYTHON_BINS = {"python", "python3"}
WRAPPER_BINS = {"env", "command", "exec", "nohup", "sudo", "time"}
SEPARATORS = {";", "&", "&&", "|", "||", "\n", "(", ")"}


def is_python_bin(name: str) -> bool:
    return name in PYTHON_BINS or name.startswith("python3.")


def is_deploy_cmd_token(tok: str) -> bool:
    base = os.path.basename(tok)
    if base in ("deploy.sh", "deploy-sync.py"):
        return True
    if base == "deploy" and "/" in tok:
        return True
    return False


def find_executed_deploy_index(seg):
    """
    Return the index of a deploy executable ONLY when it is actually being executed:
      - directly as seg[0] (`./deploy`, `./deploy.sh`, `.agents/scripts/deploy-sync.py`), OR
      - as the script argument to a shell (`bash ./deploy.sh`, `source ./deploy.sh`) or
        Python interpreter (`python3 .agents/scripts/deploy-sync.py`).
    Harmless commands that merely mention deploy files as arguments (`git add deploy.sh`,
    `git diff deploy.sh`, `grep foo deploy.sh`, `cat .agents/scripts/deploy-sync.py`,
    `chmod +x deploy.sh`, `python3 -m unittest ...`) return None.
    """
    if not seg:
        return None
    if is_deploy_cmd_token(seg[0]):
        return 0

    base0 = os.path.basename(seg[0])
    if base0 in SHELL_BINS or is_python_bin(base0):
        i = 1
        while i < len(seg):
            t = seg[i]
            if t == "--":
                i += 1
                break
            if is_python_bin(base0) and t in ("-m", "-c"):
                # `python3 -m unittest ...` or `python3 -c ...` does not execute a script path here
                return None
            if t.startswith("-"):
                i += 1
                continue
            break
        if i < len(seg) and is_deploy_cmd_token(seg[i]):
            return i
    return None


def is_raw_deploy_segment(seg) -> bool:
    """Detect raw `npm run deploy[:staging]` or `gcloud run deploy` bypassing `./deploy`."""
    if not seg:
        return False
    base0 = os.path.basename(seg[0])

    # `npm run deploy` / `npm run deploy:staging` / `npm run -s deploy` / `npm --prefix ... run deploy`
    if base0 == "npm":
        non_flags = []
        i = 1
        while i < len(seg):
            t = seg[i]
            if t == "--":
                break
            if t.startswith("-"):
                i += 1
                if t in ("--prefix", "-C", "--workspace", "-w") and i < len(seg):
                    i += 1
                continue
            non_flags.append(t)
            i += 1
        if len(non_flags) >= 2 and non_flags[0] in ("run", "run-script"):
            script_name = non_flags[1]
            if script_name in ("deploy", "deploy:staging"):
                return True

    # `gcloud run deploy ...` (with optional flags like `--project=...` before `run`)
    if base0 == "gcloud":
        non_flags = [t for t in seg[1:] if not t.startswith("-")]
        if len(non_flags) >= 2 and non_flags[0] == "run" and non_flags[1] == "deploy":
            return True

    return False


def strip_env_and_wrappers(seg):
    idx = 0
    while idx < len(seg):
        tok = seg[idx]
        if "=" in tok and not tok.startswith("-") and tok.split("=", 1)[0].replace("_", "").isalnum():
            idx += 1
            continue
        base = os.path.basename(tok)
        if base in WRAPPER_BINS:
            idx += 1
            while idx < len(seg) and seg[idx].startswith("-"):
                flag = seg[idx]
                idx += 1
                if flag in ("-u", "-C", "--chdir") and idx < len(seg):
                    idx += 1
            continue
        if base == "timeout":
            idx += 1
            while idx < len(seg) and seg[idx].startswith("-"):
                flag = seg[idx]
                idx += 1
                if flag in ("-k", "-s", "--signal", "--kill-after") and idx < len(seg):
                    idx += 1
            if idx < len(seg):
                idx += 1
            continue
        break
    return seg[idx:]


def parse_deploy_args(args):
    flags = set()
    positionals = []
    target_val = None
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--":
            positionals.extend(args[i + 1 :])
            break
        if tok.startswith("-"):
            if "=" in tok:
                flag, val = tok.split("=", 1)
                flags.add(flag)
                if flag == "--target":
                    target_val = val
            else:
                flags.add(tok)
                if tok in VALUE_FLAGS and i + 1 < len(args):
                    val = args[i + 1]
                    if tok == "--target":
                        target_val = val
                    i += 1
        else:
            positionals.append(tok)
        i += 1
    return flags, positionals, target_val


def analyze_command(cmd: str, depth: int = 0):
    if not cmd.strip() or depth > 6:
        return False, False
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=";&|\n()")
        lex.whitespace = " \t\r"
        lex.whitespace_split = True
        tokens = list(lex)
    except ValueError:
        if "gcloud run deploy" in cmd or "npm run deploy" in cmd:
            return False, True
        if "deploy.sh" in cmd or "./deploy" in cmd or "deploy-sync.py" in cmd:
            return True, False
        return False, False

    segments = []
    cur = []
    for tok in tokens:
        if tok in SEPARATORS:
            if cur:
                segments.append(cur)
                cur = []
        else:
            cur.append(tok)
    if cur:
        segments.append(cur)

    needs_gate = False
    is_raw_deploy = False
    for raw_seg in segments:
        seg = strip_env_and_wrappers(raw_seg)
        if not seg:
            continue

        base0 = os.path.basename(seg[0])

        if base0 == "eval" and len(seg) > 1:
            sub_gate, sub_raw = analyze_command(" ".join(seg[1:]), depth + 1)
            needs_gate = needs_gate or sub_gate
            is_raw_deploy = is_raw_deploy or sub_raw
            continue

        if base0 in SHELL_BINS:
            c_script = None
            j = 1
            while j < len(seg):
                t = seg[j]
                if t == "--":
                    break
                if t.startswith("-") and not t.startswith("--") and "c" in t[1:]:
                    if j + 1 < len(seg):
                        c_script = seg[j + 1]
                    break
                j += 1
            if c_script is not None:
                sub_gate, sub_raw = analyze_command(c_script, depth + 1)
                needs_gate = needs_gate or sub_gate
                is_raw_deploy = is_raw_deploy or sub_raw
                continue

        if is_raw_deploy_segment(seg):
            is_raw_deploy = True
            continue

        deploy_idx = find_executed_deploy_index(seg)
        if deploy_idx is None:
            continue

        flags, _positionals, _target_val = parse_deploy_args(seg[deploy_idx + 1 :])
        if "--vote-deploy" in flags:
            needs_gate = True
        elif flags & NON_DEPLOY_FLAGS:
            continue
        else:
            needs_gate = True

    return needs_gate, is_raw_deploy


try:
    data = json.load(sys.stdin)
    if isinstance(data.get("tool_input"), dict):
        harness = "claude"
        cmd = str(data["tool_input"].get("command", ""))
    else:
        harness = "agy"
        cmd = str(data.get("toolCall", {}).get("args", {}).get("CommandLine", ""))
except Exception:
    harness = "agy"
    cmd = ""

needs_gate, is_raw_deploy = analyze_command(cmd)
print(f"{harness}\t{1 if needs_gate else 0}\t{1 if is_raw_deploy else 0}")
')"

IFS=$'\t' read -r HARNESS NEEDS_GATE IS_RAW_DEPLOY <<< "$PARSED"

emit_allow() {
  if [[ "$HARNESS" == "claude" ]]; then
    exit 0
  fi
  printf '{"decision":"allow"}\n'
  exit 0
}

emit_deny() {
  local reason="$1"
  if [[ "$HARNESS" == "claude" ]]; then
    python3 -c '
import json, sys
print(json.dumps({
    "hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": sys.argv[1],
    }
}))
' "$reason"
    exit 0
  fi
  python3 -c '
import json, sys
print(json.dumps({"decision": "deny", "reason": sys.argv[1]}))
' "$reason"
  exit 0
}

if [[ "$IS_RAW_DEPLOY" == "1" ]]; then
  emit_deny "Deploy gate blocked: do not run raw 'npm run deploy', 'npm run deploy:staging', or 'gcloud run deploy' directly. Use './deploy --intend-to-vote --agent <slug> --target <staging|prod|all>' and './deploy --vote-deploy --agent <slug>' (or solo './deploy [staging|prod|all]')."
fi

if [[ "$NEEDS_GATE" != "1" ]]; then
  emit_allow
fi

REPO_ROOT="${GTME_GATE_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"

# Prefer Node 20+ from nvm over older default system node
for node_bin in \
  "$HOME/.nvm/versions/node/v24.21.0/bin" \
  "$HOME/.nvm/versions/node/v22.13.1/bin" \
  "$HOME/.nvm/versions/node/v20.20.2/bin" \
  "$HOME/.nvm/versions/node"/*/bin; do
  if [[ -x "$node_bin/node" ]]; then
    major="$("$node_bin/node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
    if (( major >= 20 )); then
      export PATH="$node_bin:$PATH"
      break
    fi
  fi
done

if ! npm run -s typecheck --prefix "$REPO_ROOT" >/dev/null 2>&1; then
  emit_deny "Deploy gate blocked: typecheck failed. Run 'npm run typecheck' and fix errors first."
fi

if ! npm run -s lint --prefix "$REPO_ROOT" >/dev/null 2>&1; then
  emit_deny "Deploy gate blocked: lint failed. Run 'npm run lint' and fix errors first."
fi

if ! npm test --prefix "$REPO_ROOT" >/dev/null 2>&1; then
  emit_deny "Deploy gate blocked: test suite failed. Run 'npm test' and fix failing tests first."
fi

if ! npm run -s build --prefix "$REPO_ROOT" >/dev/null 2>&1; then
  emit_deny "Deploy gate blocked: production build failed. Run 'npm run build' and fix errors first."
fi

emit_allow
