#!/usr/bin/env python3
"""Rough-cut one video into an existing CapCut project, outside the Densemble container.

    python3 rough_cut.py <video> <project> --job <name> [--language auto]

The project is a folder with draft_info.json, or a folder name under CAPCUT_PROJECTS.
Paths come from the environment, then from rough_cut.json beside this file, then
from defaults that do not use /state or /workspaces. See RUNNING.md.

A window with no decision does not stop the run. The report's first line names
how many windows were not checked, and those long retakes stay in the picture.
Transcription is skipped when the job already has a transcript.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _config_file():
    raw = os.environ.get("ROUGH_CUT_CONFIG", "").strip()
    if raw:
        return Path(raw)
    candidate = HERE / "rough_cut.json"
    return candidate if candidate.is_file() else None


def _pick(env_name, config, key, default):
    env = os.environ.get(env_name, "").strip()
    if env:
        return env
    value = config.get(key)
    if value:
        return str(value)
    return default


def settings():
    config = {}
    path = _config_file()
    if path is not None:
        config = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(config, dict):
            raise SystemExit(f"config must be an object: {path}")
    jobs = Path(_pick("ROUGH_CUT_JOBS", config, "jobs", str(Path.cwd() / "jobs"))).expanduser()
    python = _pick("ROUGH_CUT_PYTHON", config, "python", sys.executable)
    model = _pick("WHISPER_MODEL", config, "whisper_model", "medium")
    model_dir = _pick(
        "WHISPER_MODEL_DIR",
        config,
        "whisper_model_dir",
        str(Path.home() / ".cache" / "rough-cut" / "whisper"),
    )
    projects = _pick("CAPCUT_PROJECTS", config, "capcut_projects", "")
    return {
        "jobs": jobs,
        "python": python,
        "whisper_model": model,
        "whisper_model_dir": model_dir,
        "capcut_projects": projects,
    }


def _env(cfg):
    env = os.environ.copy()
    env["ROUGH_CUT_JOBS"] = str(cfg["jobs"])
    env["WHISPER_MODEL"] = cfg["whisper_model"]
    env["WHISPER_MODEL_DIR"] = cfg["whisper_model_dir"]
    return env


def _run(cfg, script, args):
    command = [cfg["python"], str(HERE / script), *args]
    completed = subprocess.run(command, cwd=HERE, env=_env(cfg))
    if completed.returncode != 0:
        raise SystemExit(completed.returncode)


def _project_dir(cfg, project):
    path = Path(project).expanduser()
    if path.is_absolute():
        return path
    root = cfg["capcut_projects"]
    if not root:
        raise SystemExit(
            "Проект задан именем папки. Укажите CAPCUT_PROJECTS или абсолютный путь к проекту."
        )
    return Path(root).expanduser() / project


def _ensure_backup(project):
    draft = project / "draft_info.json"
    backup = project / "draft_info.json.bak"
    if not draft.is_file():
        raise SystemExit(f"в проекте нет draft_info.json: {project}")
    if not backup.is_file():
        backup.write_bytes(draft.read_bytes())


def parse_args():
    parser = argparse.ArgumentParser(description="Rough-cut a talking-head video into a CapCut project.")
    parser.add_argument("video", type=Path)
    parser.add_argument("project")
    parser.add_argument("--job", required=True, help="folder name under the jobs root")
    parser.add_argument("--language", default="auto")
    parser.add_argument("--fresh", action="store_true", help="transcribe again")
    parser.add_argument(
        "--pauses",
        choices=("keep", "trim"),
        default="trim",
        help="trim compresses pauses; keep leaves them, except one pause at a cut",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    cfg = settings()
    video = args.video.expanduser()
    if not video.is_file():
        raise SystemExit(f"видео не найдено: {video}")
    job = args.job.strip()
    if not job or job in {".", ".."} or "/" in job or "\\" in job:
        raise SystemExit("имя job — одна папка, без пути")
    cfg["jobs"].mkdir(parents=True, exist_ok=True)
    folder = cfg["jobs"] / job
    folder.mkdir(parents=True, exist_ok=True)
    os.environ["ROUGH_CUT_JOBS"] = str(cfg["jobs"])
    transcript = folder / "transcript.json"
    if args.fresh and transcript.is_file():
        transcript.unlink()
        whisper = folder / "transcript.whisper.json"
        if whisper.is_file():
            whisper.unlink()
    if not transcript.is_file():
        _run(cfg, "transcribe.py", [str(video), job, "--language", args.language])
    _run(cfg, "segment_sentences.py", [job])
    _run(cfg, "find_retakes.py", [job])
    _run(cfg, "take_spans.py", [job])
    decisions = folder / "decisions.json"
    if not decisions.is_file():
        decisions.write_text('{"drop_ids": []}\n', encoding="utf-8")
    _run(cfg, "build_edl.py", [job, "--pauses", args.pauses])
    project = _project_dir(cfg, args.project)
    _ensure_backup(project)
    _run(cfg, "build_timeline.py", [str(project), str(folder / "edl.json")])


if __name__ == "__main__":
    main()
