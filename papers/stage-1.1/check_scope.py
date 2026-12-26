"""Read-only check of a stage 1.1 branch against the agreed file lists."""

import argparse
import os
from pathlib import Path
import subprocess
import sys


def git(*args):
    return subprocess.check_output(["git", *args])


def paths(*args):
    return {os.fsdecode(p) for p in git(*args).split(b"\0") if p}


def scope(plan, role):
    marker = f"<!-- scope:{role} -->\n```text\n"
    if plan.count(marker) != 1:
        sys.exit(f"Ошибка списка файлов {role} в плане этапа.")
    block, end, _ = plan.split(marker)[1].partition("\n```")
    entries = block.splitlines()
    if not end or not entries or "" in entries or len(entries) != len(set(entries)):
        sys.exit(f"Проверь список файлов {role} в плане этапа.")
    if any(Path(p).is_absolute() or ".." in Path(p).parts or str(Path(p)) != p for p in entries):
        sys.exit(f"В плане для {role} нужны точные пути от корня проекта.")
    return set(entries)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=("core", "neon"))
    role = parser.parse_args().role
    if Path.cwd() != Path(__file__).resolve().parents[2] or git("rev-parse", "--show-prefix").strip():
        sys.exit("Запусти проверку из корня своей рабочей копии.")
    branch = git("branch", "--show-current").decode().strip()
    expected = f"codex/stage1.1-{role}"
    if branch != expected:
        sys.exit(f"Ожидалась ветка {expected}, текущая — {branch or 'detached HEAD'}.")

    base = git("rev-parse", "--verify", "refs/tags/codex/stage1.1-base^{commit}").decode().strip()
    git("merge-base", "--is-ancestor", base, "HEAD")
    plan = git("show", f"{base}:papers/stage-1.1/PLAN.md").decode()
    allowed = {name: scope(plan, name) for name in ("core", "neon")}
    if allowed["core"] & allowed["neon"]:
        sys.exit("В плане есть общие файлы. Согласуйте границы с координатором.")

    # Inspect each layer separately. A rename also changes its original path.
    diff = ("diff", "--no-renames", "--name-only", "-z")
    changed = paths(*diff, base, "HEAD", "--")
    changed |= paths(*diff, "--cached", "--")
    changed |= paths(*diff, "--")
    changed |= paths("ls-files", "--others", "--exclude-standard", "-z", "--")
    print(f"{branch} · база {base} · изменено файлов {len(changed)}")
    outside = changed - allowed[role]
    if outside:
        for path in sorted(outside):
            print(f"Вне задачи {role} — {path!r}", file=sys.stderr)
        return 1
    print("Границы соблюдены.")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError:
        sys.exit("Проверка не завершена. Проверь рабочую копию и происхождение ветки от локальной метки codex/stage1.1-base.")
