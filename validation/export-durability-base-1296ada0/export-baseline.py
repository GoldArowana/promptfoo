import hashlib
import json
import os
from pathlib import Path
import resource
import subprocess
import tempfile

source = Path.cwd()
fixture_path = source / "test/__fixtures__/sample-export.json"
fixture = json.loads(fixture_path.read_bytes())
print(f"FIXTURE_SHA256 {hashlib.sha256(fixture_path.read_bytes()).hexdigest()}", flush=True)

with tempfile.TemporaryDirectory(prefix="promptfoo-export-ci-", dir=os.environ["RUNNER_TEMP"]) as directory:
    scratch = Path(directory)
    config = scratch / "config"
    config.mkdir()
    env = {**os.environ, "PROMPTFOO_CONFIG_DIR": str(config), "NO_COLOR": "1", "FORCE_COLOR": "0"}

    def local(*args, cap=None):
        def limit_file_size():
            resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))

        result = subprocess.run(
            ["npm", "run", "local", "--", *map(str, args)],
            env=env,
            capture_output=True,
            text=True,
            timeout=75,
            preexec_fn=limit_file_size if cap is not None else None,
        )
        print(f"CLI {args[0]} {args[1]} exit={result.returncode} cap={cap}", flush=True)
        print(result.stdout + result.stderr, end="", flush=True)
        return result

    ids = []
    for index, output in enumerate(("previous export", "replacement text " * 4096)):
        record = json.loads(json.dumps(fixture))
        eval_id = f"eval-A0{index}-2025-10-01T20:08:11"
        record["evalId"] = eval_id
        record["config"]["description"] = f"local export durability fixture {index}"
        for row in record["results"]["results"]:
            row["id"] = f"{index}-{row['id']}"
        record["results"]["results"][0]["response"]["output"] = output
        path = scratch / f"fixture-{index}.json"
        path.write_text(json.dumps(record), encoding="utf-8")
        imported = local("import", path)
        assert imported.returncode == 0 and eval_id in imported.stdout + imported.stderr, eval_id
        ids.append(eval_id)

    artifact = scratch / "report.json"
    initial = local("export", "eval", ids[0], "--output", artifact)
    assert initial.returncode == 0
    previous = artifact.read_bytes()
    assert json.loads(previous)["evalId"] == ids[0]
    print(f"CONTROL INITIAL bytes={len(previous)} sha256={hashlib.sha256(previous).hexdigest()}", flush=True)

    unknown = local("export", "eval", "eval-nonexistent-2025-10-01T20:08:11", "--output", artifact)
    assert unknown.returncode == 1 and "No eval found" in unknown.stdout + unknown.stderr
    assert artifact.read_bytes() == previous
    print("CONTROL MISSING_EVAL leaves previous artifact unchanged", flush=True)

    failing = local("export", "eval", ids[1], "--output", artifact, cap=16384)
    assert failing.returncode == 1 and "EFBIG" in failing.stdout + failing.stderr
    after = artifact.read_bytes()
    assert after != previous and len(after) == 16384
    try:
        json.loads(after)
    except (UnicodeDecodeError, json.JSONDecodeError):
        print(f"BASE_REPRODUCED EFBIG truncated previously valid JSON to {len(after)} bytes", flush=True)
    else:
        raise AssertionError("Failed export should leave malformed JSON in this baseline reproduction")

    retry = local("export", "eval", ids[1], "--output", artifact)
    assert retry.returncode == 0 and json.loads(artifact.read_bytes())["evalId"] == ids[1]
    assert artifact.stat().st_size > 16384
    print(f"CONTROL RETRY valid replacement bytes={artifact.stat().st_size}", flush=True)
