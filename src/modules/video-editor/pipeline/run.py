#!/usr/bin/env python3
"""Run one pipeline script with ROUGH_CUT_JOBS set.

Usage:
    python3 run.py <jobs_root> <script.py> [args...]

Child scripts (drop_take → build_edl) inherit the same environment.
"""

import os
import runpy
import sys
from pathlib import Path


def main():
    if len(sys.argv) < 3:
        raise SystemExit(f"usage: {sys.argv[0]} <jobs_root> <script> [args...]")
    os.environ["ROUGH_CUT_JOBS"] = sys.argv[1]
    script = Path(sys.argv[2])
    sys.argv = [str(script), *sys.argv[3:]]
    runpy.run_path(str(script), run_name="__main__")


if __name__ == "__main__":
    main()
