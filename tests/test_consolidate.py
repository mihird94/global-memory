"""Tests for read-only sleep-time consolidation and selective-forgetting audit."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from gm.cli import main as cli_main
from gm.consolidate import analyze_store
from gm.index import _connect, sync_index
from gm.retrieval import vec_to_blob
from gm.store import save_memory


def _snapshot_markdown(root: Path) -> dict[str, str]:
    files: dict[str, str] = {}
    for sub in ("notes", "journal"):
        d = root / sub
        if not d.exists():
            continue
        for p in sorted(d.rglob("*.md")):
            files[p.relative_to(root).as_posix()] = p.read_text(encoding="utf-8")
    return files


def test_consolidate_detects_bloat_jaccard_stale_and_hygiene(tmp_path: Path) -> None:
    root = tmp_path / "memories"

    # 1. Mega-note exceeding byte & chunk thresholds
    long_sections = "\n\n".join(
        f"## Section {i}\n" + ("Detailed architectural specification entry. " * 22)
        for i in range(6)
    )
    mega = save_memory(
        root,
        long_sections,
        title="Mega Spec",
        kind="fact",
        project="alpha-one",
        headline="Long multi-section architectural reference",
    )

    # 2. Offline Jaccard near-duplicates (excluded profile/project won't interfere)
    dup_body = (
        "Configure SQLite write-ahead logging with busy timeout five seconds and synchronous normal across concurrent harnesses."
    )
    dup_a = save_memory(root, dup_body, title="SQLite WAL Concurrency Config A", kind="lesson", project="alpha-one")
    # Simulate an un-normalized legacy slug variant (`alpha_one`) via direct Markdown
    dup_b_path = root / "notes" / "lessons" / "sqlite-wal-concurrency-config-b.md"
    dup_b_path.parent.mkdir(parents=True, exist_ok=True)
    dup_b_path.write_text(
        "---\ntitle: SQLite WAL Concurrency Config B\nkind: lesson\nproject: alpha_one\n"
        "updated_at: '2026-11-20T00:00:00Z'\n---\n\n"
        + dup_body
        + " Always enable WAL mode first.\n",
        encoding="utf-8",
    )
    dup_b_id = "notes/lessons/sqlite-wal-concurrency-config-b"
    save_memory(root, "Owner profile note", title="Profile", kind="project", project="alpha-one")

    # 3. Stale candidates vs accessed note
    ep_old_path = root / "journal" / "2026-06-01.md"
    ep_old_path.parent.mkdir(parents=True, exist_ok=True)
    ep_old_path.write_text(
        "---\ntitle: Old Episode\nkind: episode\nupdated_at: '2026-06-01T00:00:00Z'\n---\n\n"
        "Investigated transient timeout in staging pipeline.\n",
        encoding="utf-8",
    )
    ep_old_id = "journal/2026-06-01"

    ep_acc_path = root / "journal" / "2026-06-02.md"
    ep_acc_path.write_text(
        "---\ntitle: Accessed Episode\nkind: episode\nupdated_at: '2026-06-02T00:00:00Z'\n---\n\n"
        "Investigated caching behavior in staging.\n",
        encoding="utf-8",
    )
    ep_accessed_id = "journal/2026-06-02"
    fact_snapshot = save_memory(
        root,
        "Temporary Nov sprint backlog checklist",
        title="Active Snapshot Checklist",
        kind="fact",
    )
    # Legacy unvalidated [hypothesis] note in notes/facts/ (direct Markdown edit)
    hyp_path = root / "notes" / "facts" / "unverified-batch-hypothesis.md"
    hyp_path.parent.mkdir(parents=True, exist_ok=True)
    hyp_path.write_text(
        "---\ntitle: Unverified Batch Hypothesis\nkind: fact\nupdated_at: '2026-06-01T00:00:00Z'\n---\n\n"
        "[hypothesis] Maybe batch size 16 outperforms batch size 32.\n",
        encoding="utf-8",
    )
    fact_hypothesis_id = "notes/facts/unverified-batch-hypothesis"
    fact_durable = save_memory(
        root,
        "Canonical PostgreSQL port is 5432 on internal subnet.",
        title="Internal DB Port",
        kind="fact",
    )

    # Adjust updated_at directly in SQLite after sync so age calculations are deterministic
    sync_index(root, with_embeddings=False, background_embed=False)
    conn = _connect(root)
    try:
        old_ts = "2026-06-01T00:00:00Z"
        for item_id in (ep_old_id, ep_accessed_id, fact_snapshot.id, fact_hypothesis_id, fact_durable.id):
            conn.execute("UPDATE docs SET updated_at = ? WHERE id = ?", (old_ts, item_id))
        conn.commit()
    finally:
        conn.close()

    # Log a brain_read hit for ep_accessed so FadeMem filter spares it
    usage_path = root / ".gm" / "usage.jsonl"
    usage_path.parent.mkdir(parents=True, exist_ok=True)
    usage_path.write_text(
        json.dumps({"ts": "2026-10-01T00:00:00Z", "tool": "brain_read", "ms": 2.1, "target": ep_accessed_id}) + "\n",
        encoding="utf-8",
    )

    # 4. Stale cache artifacts (.bak + non-active models-- dir)
    (root / ".gm" / "index.sqlite.bak").write_bytes(b"stale-backup")
    old_model_dir = root / ".gm" / "models" / "models--Xenova--all-MiniLM-L6-v2"
    old_model_dir.mkdir(parents=True, exist_ok=True)
    (old_model_dir / "weights.onnx").write_bytes(b"0123456789")

    before_md = _snapshot_markdown(root)
    report = analyze_store(
        root,
        max_chunks=4,
        max_bytes=2048,
        jaccard_threshold=0.60,
        stale_days=90,
        episode_days=45,
        now=datetime(2026, 12, 5, 12, 0, tzinfo=timezone.utc),
    )
    after_md = _snapshot_markdown(root)
    assert before_md == after_md  # strictly read-only on Markdown notes

    bloat_ids = {b["id"] for b in report["bloat"]}
    assert mega.id in bloat_ids

    assert len(report["near_duplicates"]) == 1
    dup = report["near_duplicates"][0]
    assert dup["method"] == "jaccard"
    assert {dup["id_a"], dup["id_b"]} == {dup_a.id, dup_b_id}

    stale_ids = {s["id"]: s for s in report["stale_candidates"]}
    assert ep_old_id in stale_ids
    assert stale_ids[ep_old_id]["reason"] == "old_unaccessed_episode"
    assert ep_accessed_id not in stale_ids
    assert fact_snapshot.id in stale_ids
    assert stale_ids[fact_snapshot.id]["reason"] == "stale_transient_or_hypothesis"
    assert fact_hypothesis_id in stale_ids
    assert fact_durable.id not in stale_ids

    drift = report["metadata_hygiene"]["project_slug_drift"]
    assert len(drift) == 1
    assert drift[0]["canonical"] == "alpha-one"
    assert drift[0]["variants"] == ["alpha-one", "alpha_one"]

    caches = {c["rel_path"]: c["bytes"] for c in report["metadata_hygiene"]["stale_cache_files"]}
    assert caches[".gm/index.sqlite.bak"] == len(b"stale-backup")
    assert caches[".gm/models/models--Xenova--all-MiniLM-L6-v2"] == 10


def test_consolidate_detects_embedding_near_duplicates(tmp_path: Path) -> None:
    root = tmp_path / "memories"
    a = save_memory(root, "Alpha configuration uses Redis sentinel.", title="Redis Sentinel Note", kind="fact")
    b = save_memory(root, "Completely reworded headline on cache HA.", title="Cache HA Note", kind="fact")
    c = save_memory(root, "Unrelated cooking recipe note.", title="Pasta Recipe", kind="fact")
    sync_index(root, with_embeddings=False, background_embed=False)

    conn = _connect(root)
    try:
        rows = conn.execute("SELECT chunk_id, doc_id, mtime FROM chunks").fetchall()
        vec_map = {
            a.id: np.array([1.0, 0.0, 0.0], dtype=np.float32),
            b.id: np.array([0.98, 0.19, 0.0], dtype=np.float32),
            c.id: np.array([0.0, 0.0, 1.0], dtype=np.float32),
        }
        for r in rows:
            v = vec_map[r["doc_id"]]
            conn.execute(
                "INSERT INTO chunk_embeddings(chunk_id, doc_id, model, dim, mtime, vec) VALUES (?, ?, ?, ?, ?, ?)",
                (r["chunk_id"], r["doc_id"], "qwen3-embedding:0.6b", 3, r["mtime"], vec_to_blob(v)),
            )
        conn.commit()
    finally:
        conn.close()

    report = analyze_store(root, dup_threshold=0.90)
    assert len(report["near_duplicates"]) == 1
    pair = report["near_duplicates"][0]
    assert pair["method"] == "embedding"
    assert pair["similarity"] >= 0.90
    assert {pair["id_a"], pair["id_b"]} == {a.id, b.id}


def test_consolidate_cli_json_and_write_report(tmp_path: Path, capsys) -> None:
    root = tmp_path / "memories"
    save_memory(root, "Single concise durable decision.", title="Small Decision", kind="decision")
    before_md = _snapshot_markdown(root)

    rc = cli_main(["--home", str(root), "consolidate", "--json", "--write-report"])
    assert rc == 0
    out = capsys.readouterr().out
    payload = json.loads(out)

    assert payload["summary"]["total_docs"] == 1
    assert payload["summary"]["bloat_count"] == 0
    report_path = Path(payload["report_path"])
    assert report_path.exists()
    assert report_path.parent == root / ".gm" / "reports"
    assert "Brain Consolidation Audit" in report_path.read_text(encoding="utf-8")
    assert _snapshot_markdown(root) == before_md
