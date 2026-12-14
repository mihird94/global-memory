"""Bounded extractive expansion for episodes. No changes to ranking or confidence."""
import re
import sqlite3
from typing import Any


def expand_episodes(conn: sqlite3.Connection, hits: list[dict[str, Any]], query: str) -> None:
    """Only replace abbreviated episode excerpts in already selected results."""
    targets = [h for h in hits[:8] if h["bucket"] == "episode" and h.get("chunk_id")]
    if not targets:
        return
    ids = [h["chunk_id"] for h in targets]
    slots = ",".join("?" for _ in ids)
    rows = conn.execute(
        "SELECT c.chunk_id, c.doc_id, c.text, d.body, d.project FROM chunks c JOIN docs d ON c.doc_id=d.id "
        f"WHERE c.chunk_id IN ({slots}) AND d.bucket='episode' AND length(d.body)<=65536",
        ids,
    )
    sources = {r["chunk_id"]: r for r in rows}
    terms = {w for w in re.findall(r"\w+", query.casefold()) if len(w) >= 3}
    for hit in targets:
        row = sources.get(hit["chunk_id"])
        if not row or row["doc_id"] != hit["id"] or row["project"] != hit["project"]:
            continue
        text = row["text"].partition("\n")[2].strip()
        if not text:
            continue
        # Keep evidence inside the matching heading. Never join different daily entries.
        sections = re.split(r"(?m)^#{2,3}[ \t]+[^\n]*\n?", row["body"])
        matches = [s for s in sections if text in s]
        if len(matches) != 1:
            continue
        section = matches[0].strip()
        if len(section) <= 1200:
            excerpt = section
        else:
            start = section.find(text)
            excerpt = text
            # Include a second relevant line, preserving original order and marking gaps.
            options = []
            for m in re.finditer(r"[^\n]+", section):
                if m.end() > start and m.start() < start + len(text):
                    continue
                overlap = terms.intersection(re.findall(r"\w+", m.group().casefold()))
                if overlap and len(m.group()) + len(text) + 5 <= 1200:
                    options.append((len(overlap), -m.start(), m.group()))
            if options:
                _, offset, line = max(options)
                parts = [line, text] if -offset < start else [text, line]
                excerpt = " … ".join(parts)
        hit["snippet"] = " ".join(excerpt.split())
