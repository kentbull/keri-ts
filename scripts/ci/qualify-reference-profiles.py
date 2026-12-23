"""Prepare isolated frozen peers and execute their maintained compatibility owner."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess


def run(*args, **kwargs):
    """Preserve command failures, leaving logs and peer checkouts available to inspect."""
    subprocess.run(args, check=True, **kwargs)


def selected_profiles(argv=None):
    """Reject unknown selections before preparing any checkout or environment."""
    profiles = ("main", "1.2", "1.3", "candidate")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=profiles, help="Prepare and run only this frozen peer")
    selected = parser.parse_args(argv).profile
    return (selected,) if selected else profiles


def hio_requirement(profile):
    """Name the source of an hio that is not on PyPI; pip accepts that URL only as a direct requirement."""
    name = profile["hioDistribution"]
    source = profile.get("hioSource")
    return f"{name} @ {source}" if source else f'{name}=={profile["hio"]}'


def main():
    """Keep each reference's source, interpreter and dependencies independent."""
    selected = selected_profiles()
    repo = Path(__file__).resolve().parents[2]
    profiles = json.loads((repo / "scripts/ci/keripy-reference.json").read_text())["profiles"]
    cache = repo / ".cache/keripy-release-profiles"
    cache.mkdir(parents=True, exist_ok=True)
    # Candidate-only ACDC v2 cases coexist with the maintained release compatibility lanes.
    for name in selected:
        profile = profiles[name]
        root = cache / profile["commit"]
        if not root.exists():
            run("git", "init", "--quiet", str(root))
            run("git", "-C", str(root), "remote", "add", "origin",
                f'https://github.com/{profile["repository"]}.git')
            run("git", "-C", str(root), "fetch", "--quiet", "--depth", "1", "origin", profile["commit"])
            run("git", "-C", str(root), "checkout", "--quiet", "--detach", "FETCH_HEAD")
        python = shutil.which(f'python{profile["python"]}')
        if python is None:
            raise RuntimeError(f'Missing Python {profile["python"]} for {name}')
        venv = cache / f'{profile["commit"]}-venv'
        run(python, "-m", "venv", str(venv))
        interpreter = str(venv / "bin/python")
        run(interpreter, "-m", "pip", "install", "-e", str(root), hio_requirement(profile),
            f'lmdb=={profile["lmdb"]}', f'falcon=={profile["falcon"]}')
        env = {**os.environ, "KERIPY_INTEROP_PROFILE": name,
               "KERIPY_INTEROP_ROOT": str(root), "KERIPY_INTEROP_PYTHON": interpreter,
               "KERIPY_INTEROP_EXPECTED_COMMIT": profile["commit"],
               "KERI_TEST_TIMINGS_JSON": str(repo / ".test-timings" / f"reference-{name}.json")}
        run("deno", "run", "-A", "scripts/ci/run-keri-test-group.ts",
            "interop-reference-profiles", cwd=repo, env=env)


if __name__ == "__main__":
    main()
