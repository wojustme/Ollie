#!/usr/bin/env python3
"""Generate standalone, disposable Ollie stress data using Python 3 and Git.

    root=$(mktemp -d /private/tmp/ollie-load-XXXXXX)
    python3 scripts/perf-fixture.py "$root"

Run Ollie with OLLIE_HOME="$root/home". Use the separate, empty CLI switching
thread for live prompts. The initial thread is for scrolling and large diffs.
"""

import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess

TURNS = 5000
FILES = 1500
LARGE = "0000-large.ts"
EPOCH = datetime(2025, 1, 1, tzinfo=timezone.utc)
SCHEMA = Path(__file__).resolve().parents[1] / "crates/ollie-storage/src/schema.rs"


def timestamp(seq):
    return (EPOCH + timedelta(seconds=seq)).isoformat()


def git(root, *args):
    # Keep the benchmark independent of repository overrides, global ignore
    # lists, signing configuration and hooks in user Git settings.
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
               GIT_AUTHOR_DATE=timestamp(0), GIT_COMMITTER_DATE=timestamp(0))
    return subprocess.check_output(
        ["git", "-C", str(root), "-c", "user.name=Ollie Perf",
         "-c", "user.email=perf@example.invalid", *args],
        env=env, text=True,
    )


def make_repo(root, dirty):
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    for revision in range(2 if dirty else 1):
        if dirty:
            for index in range(FILES):
                name = f"module-{index:04}.ts" if index else LARGE
                lines = 64 if index else 12000
                (root / name).write_text("".join(
                    f"export const value_{index:04}_{line:05} = {2 * line + revision};\n"
                    for line in range(lines)
                ), encoding="utf-8")
        if revision == 0:
            git(root, "add", "-f", ".")
            git(root, "commit", "--allow-empty", "-qm", "Reference revision")
    return git(root, "diff", "--shortstat", "HEAD").strip()


def migrate(db):
    # Use real migrations, including their version markers and FTS5 definition.
    source = SCHEMA.read_text(encoding="utf-8")
    ddl = dict(re.findall(r'const (SCHEMA_V\d+_SQL): &str = r#"(.*?)"#;', source, re.S))
    migrations = re.findall(
        r'\((\d+),\s*"([^"]+)",\s*(SCHEMA_V\d+_SQL),\s*(true|false)\)', source
    )
    if not migrations or len(ddl) != len(migrations):
        raise RuntimeError("Check schema.rs migration definitions before generating data")
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("PRAGMA journal_mode = WAL")
    db.execute("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, "
               "name TEXT NOT NULL, applied_at TEXT NOT NULL)")
    db.commit()
    for version, name, key, disable_fk in migrations:
        disable = disable_fk == "true"
        if disable:
            db.commit()
            db.execute("PRAGMA foreign_keys = OFF")
        try:
            db.executescript(ddl[key])
            if disable:
                violations = db.execute("PRAGMA foreign_key_check").fetchall()
                if violations:
                    raise RuntimeError(
                        f"Migration v{version} ({name}) failed foreign_key_check: {violations}"
                    )
            db.execute(
                "INSERT INTO schema_migrations VALUES (?, ?, ?)",
                (int(version), name, timestamp(0)),
            )
            db.commit()
        finally:
            if disable:
                db.commit()
                db.execute("PRAGMA foreign_keys = ON")


def conversation(db, project, repo, thread, title, pinned):
    db.execute("""INSERT INTO projects(project_id, name, repo_root_path, is_git_repo,
        default_branch, default_agent_id, default_execution_mode, worktree_policy,
        created_at, updated_at) VALUES (?, ?, ?, 1, 'main', 'codex', 'supervised',
        'shared_in_place', ?, ?)""",
        (project, repo.name, str(repo), timestamp(0), timestamp(TURNS if pinned else 0)))
    db.execute("""INSERT INTO threads(thread_id, project_id, title, status, active_agent_id,
        execution_mode, pinned, created_at, updated_at) VALUES (?, ?, ?, 'idle', 'codex',
        'supervised', ?, ?, ?)""", (thread, project, title, pinned, timestamp(0),
                                    timestamp(TURNS if pinned else 0)))
    db.execute("INSERT INTO search_index VALUES (?, '', ?, ?, '')", (thread, project, title))


def make_db(path):
    path.parent.mkdir(parents=True)
    with closing(sqlite3.connect(path)) as db, db:
        migrate(db)
        root = path.parents[2]
        conversation(db, "proj_perf", root / "DiffLab", "thr_perf_long",
                     f"Long history {TURNS}", True)
        conversation(db, "proj_cli", root / "CliLab", "thr_perf_cli", "CLI switching", False)
        for seq in range(1, TURNS + 1):
            prompt = f"Check the input fixtures and boundary cases for sample{seq:05}."
            code = "".join(
                f'  {{ key: "case_{seq:05}_{line:03}", input: {line}, expected: {line + seq} }},\n'
                for line in range(88)
            )
            answer = (
                f"### Regression check {seq}\n\n"
                f"The calculation uses `offset = {seq}`. Test **zero**, a positive input "
                "and the last item before reporting the result.\n\n"
                f"```typescript\nconst cases = [\n{code}];\n"
                f"for (const c of cases) assert.equal(c.input + {seq}, c.expected);\n```\n\n"
                "| Item | Count |\n| --- | ---: |\n| Checked | 88 |\n| Failed | 0 |\n"
            )
            db.execute("""INSERT INTO turns(turn_id, thread_id, seq, agent_id, execution_mode,
                prompt, assistant_text, status, context_mode, started_at, completed_at)
                VALUES (?, 'thr_perf_long', ?, ?, 'supervised', ?, ?, 'completed',
                'replay_folded', ?, ?)""", (f"turn_perf_{seq}", seq,
                "antigravity" if seq % 2 else "codex", prompt, answer,
                timestamp(seq - 1), timestamp(seq)))
        db.execute("""INSERT INTO search_index SELECT t.thread_id, t.turn_id, h.project_id,
                   h.title, t.prompt || char(10) || t.assistant_text
                   FROM turns t JOIN threads h USING(thread_id)""")
        db.commit()
        if db.execute("PRAGMA quick_check").fetchone() != ("ok",) or db.execute(
            "PRAGMA foreign_key_check").fetchone():
            raise RuntimeError("Fixture validation failed")
        return db.execute("SELECT sum(length(CAST(assistant_text AS BLOB))) FROM turns").fetchone()[0]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path)
    root = parser.parse_args().destination.resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(root.iterdir()):
        parser.error("Destination must be empty")
    changes = make_repo(root / "DiffLab", dirty=True)
    make_repo(root / "CliLab", dirty=False)
    path = root / "home/state/ollie.db"
    size = make_db(path)
    print(json.dumps({"OLLIE_HOME": str(root / "home"), "turns": TURNS,
                      "assistant_bytes": size, "db_bytes": path.stat().st_size,
                      "diff": changes, "large_file": LARGE}, indent=2))


if __name__ == "__main__":
    main()
