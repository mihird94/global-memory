"""Conservative, explicit point-in-time preference for project keyword search."""
from datetime import date
import re
import sqlite3
from typing import Any


def _day(value: str) -> date | None:
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def _interval(body: str, title: str) -> tuple[date, date] | None:
    """Understand only complete standalone fact records with three fields."""
    lines = [line.strip() for line in body.splitlines() if line.strip()]
    if len(lines) != 4 or lines[0] != "# " + title:
        return None
    fields = {}
    for line in lines[1:]:
        line = re.sub(r"^[-*] ", "", line)
        if line.startswith("| ") and line.endswith(" |"):
            key, _, value = line[2:-2].partition(" | ")
        elif line.startswith("**"):
            key, _, value = line[2:].partition(":** ")
        elif " = " in line and ": " not in line:
            key, _, value = line.partition(" = ")
        else:
            key, _, value = line.partition(": ")
        if key not in ("Value", "From", "Until") or key in fields or not value:
            return None
        fields[key] = value
    start, end = _day(fields["From"]), _day(fields["Until"])
    return (start, end) if start and end and start < end else None


def prefer_as_of(conn: sqlite3.Connection, hits: list[dict[str, Any]], query: str, day: date) -> None:
    """Stable ordering only. Never modify source content, scores or conflict links."""
    if not hits:
        return
    slots = ",".join("?" for _ in hits)
    rows = conn.execute(
        f"SELECT id, body FROM docs WHERE kind='fact' AND id IN ({slots}) AND length(body)<=8192",
        [hit["id"] for hit in hits],
    )
    bodies = {row["id"]: row["body"] for row in rows}
    words = set(re.findall(r"\w+", query.casefold()))
    for hit in hits:
        span = _interval(bodies.get(hit["id"], ""), hit["title"])
        hit["validity"] = "unknown" if not span else "inside" if span[0] <= day < span[1] else "outside"

    def priority(hit: dict[str, Any]) -> tuple[bool, int]:
        overlap = words.intersection(re.findall(r"\w+", hit["title"].casefold()))
        return hit["validity"] == "outside", -len(overlap)

    hits.sort(key=priority)
