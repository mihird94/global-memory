"""Read-only sleep-time store audit and selective-forgetting proposals."""

from __future__ import annotations

import json
import math
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

from .index import _STOPWORDS, _connect, sync_index
from .retrieval import blob_to_vec, rerank_model

_TRANSIENT_RE = re.compile(
    r"(?:^|[-_\s])(snapshot|active|temp|tmp|demo|scratch|wip)(?:$|[-_\s])",
    re.IGNORECASE,
)
_EXTRA_STOPWORDS = _STOPWORDS | {"this", "that", "with", "into", "your", "have", "will", "not", "use"}


def _load_read_counts(root: Path) -> dict[str, int]:
    """Count `brain_read` hits by normalized target id and path from `.gm/usage.jsonl`."""
    log_path = root / ".gm" / "usage.jsonl"
    counts: dict[str, int] = {}
    if not log_path.exists():
        return counts
    try:
        lines = log_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return counts
    for line in lines:
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except Exception:
            continue
        if entry.get("tool") != "brain_read":
            continue
        target = str(entry.get("target") or "").strip()
        if not target:
            continue
        counts[target] = counts.get(target, 0) + 1
        norm = target[:-3] if target.endswith(".md") else target
        if norm != target:
            counts[norm] = counts.get(norm, 0) + 1
    return counts


def _parse_doc_date(updated_at: str, mtime: float, fallback: date) -> date:
    raw = (updated_at or "").strip()[:10]
    if len(raw) == 10:
        try:
            return date.fromisoformat(raw)
        except ValueError:
            pass
    if mtime and mtime > 0:
        try:
            return datetime.fromtimestamp(mtime, tz=timezone.utc).date()
        except (OSError, OverflowError, ValueError):
            pass
    return fallback


def _tokenize_for_jaccard(text: str) -> set[str]:
    tokens = {
        tok
        for tok in re.findall(r"[a-z0-9]+", text.lower())
        if len(tok) >= 3 and tok not in _EXTRA_STOPWORDS
    }
    return tokens


def _dir_size_bytes(path: Path) -> int:
    total = 0
    try:
        for child in path.rglob("*"):
            if child.is_file() and not child.is_symlink():
                try:
                    total += child.stat().st_size
                except OSError:
                    continue
    except OSError:
        pass
    return total


def _find_near_duplicates(
    conn: Any,
    docs: list[dict[str, Any]],
    *,
    dup_threshold: float,
    jaccard_threshold: float,
    max_duplicates: int,
) -> list[dict[str, Any]]:
    candidates = [
        d for d in docs if d["bucket"] == "fact" and d["kind"] not in ("profile", "project")
    ]
    if len(candidates) < 2:
        return []

    by_id = {d["id"]: d for d in candidates}
    pairs: list[dict[str, Any]] = []
    seen_pairs: set[tuple[str, str]] = set()

    # Stage A: Cosine similarity over mean normalized chunk embeddings
    model_row = conn.execute(
        "SELECT model, COUNT(*) AS n FROM chunk_embeddings GROUP BY model ORDER BY n DESC LIMIT 1"
    ).fetchone()
    embedded_ids: set[str] = set()
    if model_row:
        dominant_model = str(model_row["model"])
        rows = conn.execute(
            "SELECT doc_id, dim, vec FROM chunk_embeddings WHERE model = ?",
            (dominant_model,),
        ).fetchall()
        grouped: dict[str, list[np.ndarray]] = defaultdict(list)
        expected_dim: int | None = None
        for r in rows:
            did = str(r["doc_id"])
            if did not in by_id:
                continue
            vec = blob_to_vec(r["vec"])
            if expected_dim is None:
                expected_dim = int(vec.shape[0])
            if int(vec.shape[0]) == expected_dim:
                grouped[did].append(vec)

        embed_ids: list[str] = []
        embed_vecs: list[np.ndarray] = []
        for did, vecs in grouped.items():
            mean_v = np.mean(np.stack(vecs, axis=0), axis=0).astype(np.float32)
            norm = float(np.linalg.norm(mean_v))
            if norm > 1e-12:
                embed_ids.append(did)
                embed_vecs.append(mean_v / norm)
                embedded_ids.add(did)

        if len(embed_ids) >= 2:
            mat = np.vstack(embed_vecs)
            sim_mat = mat @ mat.T
            n = len(embed_ids)
            for i in range(n):
                for j in range(i + 1, n):
                    sim = float(sim_mat[i, j])
                    if sim >= dup_threshold:
                        id_a, id_b = embed_ids[i], embed_ids[j]
                        key = (id_a, id_b) if id_a < id_b else (id_b, id_a)
                        seen_pairs.add(key)
                        da, db = by_id[id_a], by_id[id_b]
                        pairs.append(
                            {
                                "id_a": id_a,
                                "title_a": da["title"],
                                "id_b": id_b,
                                "title_b": db["title"],
                                "similarity": round(sim, 4),
                                "method": "embedding",
                            }
                        )

    # Stage B: Offline Jaccard fallback for docs without embeddings
    unembedded = [d for d in candidates if d["id"] not in embedded_ids]
    if len(unembedded) >= 2:
        tokenized: list[tuple[dict[str, Any], set[str]]] = []
        for d in unembedded:
            toks = _tokenize_for_jaccard(f"{d['title']} {d['body']}")
            if len(toks) >= 4:
                tokenized.append((d, toks))
        m = len(tokenized)
        for i in range(m):
            da, ta = tokenized[i]
            for j in range(i + 1, m):
                db, tb = tokenized[j]
                union = len(ta | tb)
                if union == 0:
                    continue
                sim = len(ta & tb) / union
                if sim >= jaccard_threshold:
                    key = (da["id"], db["id"]) if da["id"] < db["id"] else (db["id"], da["id"])
                    if key in seen_pairs:
                        continue
                    seen_pairs.add(key)
                    pairs.append(
                        {
                            "id_a": da["id"],
                            "title_a": da["title"],
                            "id_b": db["id"],
                            "title_b": db["title"],
                            "similarity": round(sim, 4),
                            "method": "jaccard",
                        }
                    )

    pairs.sort(key=lambda p: p["similarity"], reverse=True)
    return pairs[:max_duplicates]


def _find_hygiene_issues(root: Path, docs: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    groups: dict[str, Counter[str]] = defaultdict(Counter)
    for d in docs:
        proj = str(d["project"] or "").strip()
        if not proj:
            continue
        canonical = proj.lower().replace("_", "-")
        groups[canonical][proj] += 1

    project_slug_drift: list[dict[str, Any]] = []
    for canonical, counts in sorted(groups.items()):
        if len(counts) > 1:
            project_slug_drift.append(
                {
                    "canonical": canonical,
                    "variants": sorted(counts.keys()),
                    "count": sum(counts.values()),
                }
            )

    stale_cache_files: list[dict[str, Any]] = []
    gm_dir = root / ".gm"
    if gm_dir.is_dir():
        for bak in sorted(gm_dir.glob("*.bak*")):
            if bak.is_file():
                try:
                    size = bak.stat().st_size
                except OSError:
                    size = 0
                stale_cache_files.append(
                    {
                        "rel_path": bak.relative_to(root).as_posix(),
                        "bytes": size,
                    }
                )

        models_dir = gm_dir / "models"
        if models_dir.is_dir():
            expected = f"models--{rerank_model().replace('/', '--')}"
            active_dir = models_dir / expected
            active_resolved = active_dir.resolve() if active_dir.exists() else None
            for child in sorted(models_dir.iterdir()):
                if not child.is_dir() or not child.name.startswith("models--"):
                    continue
                if child.name == expected:
                    continue
                if active_resolved is not None and child.resolve() == active_resolved:
                    continue
                stale_cache_files.append(
                    {
                        "rel_path": child.relative_to(root).as_posix(),
                        "bytes": _dir_size_bytes(child),
                    }
                )

    return {
        "project_slug_drift": project_slug_drift,
        "stale_cache_files": stale_cache_files,
    }


def analyze_store(
    root: Path,
    *,
    max_chunks: int = 12,
    max_bytes: int = 6144,
    dup_threshold: float = 0.86,
    jaccard_threshold: float = 0.65,
    stale_days: int = 90,
    episode_days: int = 45,
    max_duplicates: int = 15,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Run a read-only sleep-time store audit returning compaction and forgetting proposals."""
    ref_dt = now or datetime.now(timezone.utc)
    if ref_dt.tzinfo is None:
        ref_dt = ref_dt.replace(tzinfo=timezone.utc)
    ref_date = ref_dt.date()

    sync_index(root, with_embeddings=False, background_embed=False)
    read_counts = _load_read_counts(root)

    conn = _connect(root)
    try:
        doc_rows = conn.execute(
            "SELECT id, rel_path, bucket, kind, title, headline, project, tags, updated_at, mtime, body FROM docs"
        ).fetchall()
        chunk_counts = {
            str(r["doc_id"]): int(r["n"])
            for r in conn.execute("SELECT doc_id, COUNT(*) AS n FROM chunks GROUP BY doc_id").fetchall()
        }

        docs = [dict(r) for r in doc_rows]
        facts_count = sum(1 for d in docs if d["bucket"] == "fact")
        episodes_count = sum(1 for d in docs if d["bucket"] == "episode")
        total_chunks = sum(chunk_counts.values())

        # 1. Mega-notes (bloat)
        bloat: list[dict[str, Any]] = []
        for d in docs:
            chunks = chunk_counts.get(d["id"], 0)
            nbytes = len(str(d["body"] or "").encode("utf-8"))
            if chunks >= max_chunks or nbytes >= max_bytes:
                bloat.append(
                    {
                        "id": d["id"],
                        "title": d["title"],
                        "kind": d["kind"],
                        "project": d["project"],
                        "chunks": chunks,
                        "bytes": nbytes,
                        "suggestion": (
                            f"Distill `{d['id']}` ({chunks} chunks, {nbytes} B) into focused notes; inspect with `brain read {d['id']}`."
                        ),
                    }
                )
        bloat.sort(key=lambda item: (item["chunks"], item["bytes"]), reverse=True)

        # 2. Near-duplicates
        near_duplicates = _find_near_duplicates(
            conn,
            docs,
            dup_threshold=dup_threshold,
            jaccard_threshold=jaccard_threshold,
            max_duplicates=max_duplicates,
        )

        # 3. Stale / selective-forgetting candidates (FadeMem-inspired)
        stale_candidates: list[dict[str, Any]] = []
        for d in docs:
            doc_id = str(d["id"])
            rel_path = str(d["rel_path"])
            doc_date = _parse_doc_date(str(d["updated_at"] or ""), float(d["mtime"] or 0.0), ref_date)
            age_days = max(0, (ref_date - doc_date).days)
            hits = max(read_counts.get(doc_id, 0), read_counts.get(rel_path, 0))
            if hits > 0:
                continue

            reason = ""
            scale = 1
            if d["bucket"] == "episode" and age_days >= episode_days:
                reason = "old_unaccessed_episode"
                scale = max(1, episode_days)
            elif (
                d["bucket"] == "fact"
                and d["kind"] not in ("profile", "project")
                and age_days >= stale_days
                and (
                    _TRANSIENT_RE.search(str(d["title"] or ""))
                    or _TRANSIENT_RE.search(doc_id)
                    or "[hypothesis]" in str(d["body"] or "").lower()
                )
            ):
                reason = "stale_transient_or_hypothesis"
                scale = max(1, stale_days)

            if reason:
                decay_score = round(min(0.99, 1.0 - math.exp(-age_days / scale)), 3)
                stale_candidates.append(
                    {
                        "id": doc_id,
                        "title": d["title"],
                        "bucket": d["bucket"],
                        "kind": d["kind"],
                        "updated_at": str(d["updated_at"] or doc_date.isoformat())[:10],
                        "age_days": age_days,
                        "reads": hits,
                        "decay_score": decay_score,
                        "reason": reason,
                        "command": f"brain forget {doc_id}",
                    }
                )
        stale_candidates.sort(key=lambda item: (item["decay_score"], item["age_days"]), reverse=True)

        # 4. Metadata & cache hygiene
        hygiene = _find_hygiene_issues(root, docs)
    finally:
        conn.close()

    hygiene_count = len(hygiene["project_slug_drift"]) + len(hygiene["stale_cache_files"])
    return {
        "generated_at": ref_dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "root": str(root),
        "summary": {
            "total_docs": len(docs),
            "facts": facts_count,
            "episodes": episodes_count,
            "total_chunks": total_chunks,
            "bloat_count": len(bloat),
            "duplicate_count": len(near_duplicates),
            "stale_count": len(stale_candidates),
            "hygiene_count": hygiene_count,
        },
        "bloat": bloat,
        "near_duplicates": near_duplicates,
        "stale_candidates": stale_candidates,
        "metadata_hygiene": hygiene,
    }


def format_report(report: dict[str, Any]) -> str:
    """Render a consolidation report dict into concise, actionable Markdown."""
    s = report["summary"]
    lines = [
        f"# Brain Consolidation Audit ({report['generated_at'][:10]})",
        "",
        f"Store: `{report['root']}`  |  Docs: **{s['total_docs']}** ({s['facts']} facts, {s['episodes']} episodes)  |  Chunks: **{s['total_chunks']}**",
        (
            f"Findings: **{s['bloat_count']}** mega-notes, **{s['duplicate_count']}** near-duplicates, "
            f"**{s['stale_count']}** stale/forgetting candidates, **{s['hygiene_count']}** hygiene items"
        ),
        "",
        "## 1. Mega-Notes (Bloat)",
    ]
    if report["bloat"]:
        for b in report["bloat"]:
            proj = f" [{b['project']}]" if b["project"] else ""
            lines.append(
                f"- `{b['id']}` ({b['kind']}{proj}): {b['chunks']} chunks, {b['bytes']} B — run `brain read {b['id']}`"
            )
    else:
        lines.append("- None")

    lines.extend(["", "## 2. Near-Duplicate Notes"])
    if report["near_duplicates"]:
        for d in report["near_duplicates"]:
            lines.append(
                f"- {d['similarity']:.4f} ({d['method']}): `{d['id_a']}` ↔ `{d['id_b']}`"
            )
    else:
        lines.append("- None")

    lines.extend(["", "## 3. Selective-Forgetting Candidates"])
    if report["stale_candidates"]:
        for c in report["stale_candidates"]:
            lines.append(
                f"- `{c['id']}` ({c['bucket']}/{c['kind']}, age={c['age_days']}d, decay={c['decay_score']}, {c['reason']}) — `{c['command']}`"
            )
    else:
        lines.append("- None")

    lines.extend(["", "## 4. Metadata & Cache Hygiene"])
    drift = report["metadata_hygiene"]["project_slug_drift"]
    caches = report["metadata_hygiene"]["stale_cache_files"]
    if not drift and not caches:
        lines.append("- None")
    else:
        for item in drift:
            lines.append(
                f"- Slug drift `{item['canonical']}`: variants {item['variants']} ({item['count']} docs)"
            )
        for item in caches:
            lines.append(f"- Stale cache `{item['rel_path']}` ({item['bytes']} B)")

    return "\n".join(lines) + "\n"


def write_report(root: Path, report: dict[str, Any]) -> Path:
    """Persist formatted consolidation Markdown report under `.gm/reports/`."""
    reports_dir = root / ".gm" / "reports"
    reports_dir.mkdir(parents=True, exist_ok=True)
    day = str(report["generated_at"])[:10]
    out_path = reports_dir / f"consolidate-{day}.md"
    out_path.write_text(format_report(report), encoding="utf-8")
    return out_path
