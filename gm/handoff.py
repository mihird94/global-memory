"""Read-only lookup for explicitly versioned routine lessons."""
import json
from pathlib import Path

from .store import parse_frontmatter, read_memory


def _unique_fields(pairs: list[tuple[str, object]]) -> dict:
    record = dict(pairs)
    if len(record) != len(pairs):
        raise ValueError("Duplicate lesson field.")
    return record


def checked_lesson(root: Path, hits: list[dict], routine: str, branch: str, revision: str) -> list[dict]:
    """Withhold ambiguous, incomplete or saturated sets. Never evaluate a stored expression."""
    if len(hits) >= 10:
        return []
    matches = []
    for hit in hits:
        try:
            _, source = read_memory(root, hit["id"])
            meta, body = parse_frontmatter(source)
            if (meta.get("kind") != "lesson" or meta.get("project") != hit["project"]
                    or not body.startswith("# " + hit["title"] + "\n")):
                return []
            payload = body.split("\n", 1)[1].strip()
            if len(payload) > 8192:
                return []
            card = json.loads(payload, object_pairs_hook=_unique_fields)
        except (OSError, ValueError, RecursionError):
            return []
        if not isinstance(card, dict) or not isinstance(card.get("routine"), str):
            return []
        if card["routine"] != routine:
            continue
        if not all(isinstance(card.get(k), str) and card[k].strip() for k in ("branch", "revision")):
            return []
        if (card["branch"], card["revision"]) != (branch, revision):
            continue
        if set(card) != {"branch", "revision", "routine", "expression"}:
            return []
        if not isinstance(card["expression"], str) or not card["expression"].strip():
            return []
        matches.append({**hit, "headline": "", "snippet": json.dumps(card, ensure_ascii=False),
                        "checked_revision": revision})
    return matches if len(matches) == 1 else []
