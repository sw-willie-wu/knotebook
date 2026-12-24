import os
import subprocess
import sys


def run_import(env):
    code = "import os, knotebook_extractor; print(os.environ.get('ORT_DISABLE_TELEMETRY'))"
    return subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, check=True).stdout.strip()


def test_importing_the_package_turns_onnxruntime_telemetry_off():
    env = {k: v for k, v in os.environ.items() if k != "ORT_DISABLE_TELEMETRY"}
    assert run_import(env) == "1"


def test_an_explicit_setting_is_kept():
    assert run_import({**os.environ, "ORT_DISABLE_TELEMETRY": "0"}) == "0"
