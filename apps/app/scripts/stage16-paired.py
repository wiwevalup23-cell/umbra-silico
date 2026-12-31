"""Offline AB/BA edit comparison with clean copies of one closed synthetic profile.

Run in apps/app with --before <production dir> --after dist [--size 10000].
Uses the exact stage10 edit clock, including one indexed read and save checks.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
from runpy import run_path
from shutil import copytree
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

bench = run_path(str(Path(__file__).with_name("stage10-bench.py")))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", type=Path, required=True)
    parser.add_argument("--after", type=Path, default=Path("dist"))
    parser.add_argument("--control", type=Path)
    parser.add_argument("--size", type=int, default=10000)
    parser.add_argument("--pairs", type=int, default=3)
    args = parser.parse_args()
    builds = dict(before=args.before.resolve(), after=args.after.resolve())
    if args.control:
        builds["control"] = args.control.resolve()
    if args.pairs < 2 or args.size < 100:
        parser.error("Need two pairs and at least 100 notes")
    with TemporaryDirectory(prefix="umbra-edits-") as root, sync_playwright() as pw:
        root = Path(root)
        current = root / "current"
        current.symlink_to(builds["after"], target_is_directory=True)
        seed = root / "seed"
        with bench["local_site"](str(current)) as url:
            bench["seed_profile"](pw.chromium, str(seed), url, args.size, False)
            for pair in range(args.pairs):
                order = list(builds)
                if pair % 2:
                    order.reverse()
                for name in order:
                    path = builds[name]
                    next_build = root / "next"
                    next_build.symlink_to(path, target_is_directory=True)
                    next_build.replace(current)
                    with TemporaryDirectory(dir=root) as profile:
                        copytree(seed, profile, dirs_exist_ok=True)
                        result = bench["measure"](pw.chromium, profile, url, args.size, False, edit=True)
                    sample = result["input"]
                    assert sample["operations"] == 1 and sample["revision"] == 2
                    assert sample["metadataReads"] == [{"method": "get", "rows": 1}]
                    elapsed = sample["lastKeyToPreviewMs"] - sample["lastKeyToCommitMs"]
                    print(json.dumps(dict(variant=name, pair=pair+1, notes=args.size,
                                          build=sha256((path/"index.html").read_bytes()).hexdigest(),
                                          commitToCardMs=round(elapsed, 2), **result)), flush=True)


if __name__ == "__main__":
    main()
