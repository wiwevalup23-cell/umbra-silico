"""Check the solo stage 2 worktree, ancestry and file list without changing Git."""
from pathlib import Path
from subprocess import check_output


def git(*args):
    return check_output(["git", *args]).decode().strip()


def require(condition, message):
    if not condition:
        raise SystemExit(message)


base = "cc09c652bf72ca94940ab44cf1e0ebb96835dd24"
branch = "codex/stage2-startup-images"
old_base = "4f63e7ef1618184487e84aa4a6f68ba3966928e9"
require(Path.cwd() == Path(__file__).resolve().parents[2], "Запусти из корня рабочей копии.")
require(git("branch", "--show-current") == branch, "Не та ветка этапа 2.")
require(git("merge-base", base, "HEAD") == base, "Не совпадает база этапа 2.")
require(git("rev-parse", "refs/tags/codex/stage1.1-base^{commit}") == old_base, "Метка 1.1 изменилась.")
require(git("merge-base", old_base, base) == old_base, "Нет общего предка 1.1.")
plan = Path("papers/stage-2/PLAN.md").read_text()
allowed = set(plan.split("```text\n", 1)[1].split("\n```", 1)[0].splitlines())
paths = set()
for args in [
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD"],
    ["diff", "--name-only", "--no-renames", "-z", "--cached"],
    ["diff", "--name-only", "--no-renames", "-z"],
    ["ls-files", "-z", "--others", "--exclude-standard"],
]:
    paths.update(filter(None, git(*args).split("\0")))
require(paths <= allowed, "Вне этапа 2 " + str(sorted(paths - allowed)))
print(branch, base[:7], "границы соблюдены, файлов", len(paths))
