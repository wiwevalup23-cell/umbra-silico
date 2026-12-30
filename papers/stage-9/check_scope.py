"""Read-only scope check for the stabilization and UI branch."""
from pathlib import Path
from subprocess import check_output

def git(*args):
    return check_output(["git", *args]).decode().strip()

def require(condition, message):
    if not condition:
        raise SystemExit(message)

base = "e40c78775f1eec3fd5af3b94e029ce8f2cabf87d"
require(Path.cwd() == Path(__file__).resolve().parents[2], "Run in the project root")
require(git("branch", "--show-current") == "codex/stage9-10-stability-ui", "Wrong worktree")
require(git("merge-base", base, "HEAD") == base, "Unexpected base")
require(git("rev-parse", "codex/stage1.1-base^{commit}") == "4f63e7ef1618184487e84aa4a6f68ba3966928e9", "Stage 1.1 tag moved")
paths = set()
for args in [("diff","--name-only","--no-renames","-z",base),("diff","--name-only","--cached","--no-renames","-z",base),("ls-files","-o","--exclude-standard","-z")]:
    paths.update(filter(None,git(*args).split("\0")))
docs = {"AGENTS.md","STATUS.md","HANDOFF.md","PROJECT_MAP.md","papers/stage-1.1/NEON-RESULT.md","papers/handoff-2026-12-27/HANDOFF-ARCHIVE.md","apps/app/package.json","apps/app/package-lock.json"}
# The archived plans are frozen except for their two links to the moved handoff.
for plan in ("papers/stage-2/PLAN.md", "papers/stage-3/PLAN.md"):
    if plan in paths:
        original = check_output(["git", "show", f"{base}:{plan}"])
        repaired = original.replace(
            "../../HANDOFF.md#5-дальнейший-план".encode(),
            "../handoff-2026-12-27/HANDOFF-ARCHIVE.md#5-дальнейший-план".encode(),
        )
        for version in (Path(plan).read_bytes(), check_output(["git", "show", f":{plan}"])):
            require(version in (original, repaired), "Unexpected archived plan change: " + plan)
        docs.add(plan)
# N1 may wire test projects into Vitest. Production plugins, build options,
# environment, globals and timeouts stay byte-for-byte unchanged.
config = "apps/app/vite.config.ts"
if config in paths:
    original = check_output(["git", "show", f"{base}:{config}"])
    grouped = b"import { testProjects } from './src/test/vitest-projects.ts'\n" + original.replace(
        b"  test: {\n", b"  test: {\n    projects: testProjects,\n",
    )
    for version in (Path(config).read_bytes(), check_output(["git", "show", f":{config}"])):
        require(version in (original, grouped), "Unexpected Vite configuration change")
    docs.add(config)
allowed = ("papers/stage-9/","papers/stage-10/","apps/app/src/","apps/app/src-tauri/src/","apps/app/scripts/stage")
bad = sorted(p for p in paths if p not in docs and not p.startswith(allowed))
require(not bad, "Outside scope " + str(bad))
print("stage9-10", base[:7], len(paths), "files OK")
