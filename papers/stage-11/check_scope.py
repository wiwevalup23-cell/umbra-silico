"""Read-only scope check for the UI stages 11–16."""
from pathlib import Path
from subprocess import check_output

def git(*args):
    return check_output(["git", *args]).decode().strip()

def require(condition, message):
    if not condition:
        raise SystemExit(message)

base = "eb3927db722a00d78daaabaeab311d47563c6d64"
require(Path.cwd() == Path(__file__).resolve().parents[2], "Run in the project root")
require(git("branch", "--show-current") == "codex/stage11-16-ui", "Wrong worktree")
require(git("merge-base", base, "HEAD") == base, "Unexpected base")
require(git("rev-parse", "codex/stage1.1-base^{commit}") == "4f63e7ef1618184487e84aa4a6f68ba3966928e9", "Stage 1.1 tag moved")
paths = set()
for args in [("diff","--name-only","--no-renames","-z",base),("diff","--name-only","--cached","--no-renames","-z",base),("ls-files","-o","--exclude-standard","-z")]:
    paths.update(filter(None,git(*args).split("\0")))
docs = {"AGENTS.md","STATUS.md","HANDOFF.md","PROJECT_MAP.md"}
versions = {"apps/app/" + name for name in (
    "package.json", "package-lock.json", "src-tauri/Cargo.toml",
    "src-tauri/Cargo.lock", "src-tauri/tauri.conf.json",
)}
allowed = ("papers/stage-11/", "apps/app/src/", "apps/app/scripts/stage11", "apps/app/scripts/stage16")
bad = sorted(p for p in paths if p not in docs | versions and not p.startswith(allowed))
require(not bad, "Outside scope " + str(bad))
print("stage11-16", base[:7], len(paths), "files OK")
