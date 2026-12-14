"""Point-in-time search stays explicitly scoped and retains ambiguous evidence."""
import json

import pytest
from pydantic import ValidationError

from gm import cli, index, store
from gm.mcp_server import brain_search
from gm.asof import _interval


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setenv("GM_HOME", str(tmp_path))
    monkeypatch.setenv("GM_NO_BG_EMBED", "1")
    monkeypatch.setenv("GM_NO_EMBED", "1")
    monkeypatch.setenv("GM_NO_RERANK", "1")

    def note(suffix, start, end, value, project="relay"):
        return store.save_memory(
            tmp_path,
            f"- **Value:** {value} ms\n- **From:** {start}\n- **Until:** {end}",
            project=project, title=f"Clover request timeout {suffix}", replace=False,
        ).id

    old = note("archive", "2024-01-01", "2026-01-01", 100)
    current = note("primary", "2026-01-01", "2027-01-01", 250)
    peer = note("secondary", "2026-01-01", "2027-01-01", 350)
    note("other", "2024-01-01", "2027-01-01", 999, "relay-test")
    return tmp_path, old, current, peer


def test_boundary_and_conflict_preservation(project, monkeypatch):
    root, old, current, peer = project
    monkeypatch.setattr(index, "embed_query", lambda *_: pytest.fail("unexpected vector query"))
    monkeypatch.setattr(index, "rerank_candidates", lambda *_: pytest.fail("unexpected rerank"))
    args = dict(query="Clover request timeout", project="relay")
    before = index.recall(root, **args, as_of="2025-12-31")
    assert [h["validity"] for h in before] == ["inside", "outside", "outside"]
    assert before[0]["id"] == old
    now = index.recall(root, **args, as_of="2026-01-01")
    assert {h["id"] for h in now[:2]} == {current, peer}
    assert now[-1]["id"] == old and now[-1]["validity"] == "outside"
    short = index.recall(root, **args, as_of="2026-01-01", limit=1)
    assert short == now[:1]
    assert {current, peer} - {short[0]["id"]} <= {h["id"] for h in short[0]["conflicts_with"]}


def test_cli_and_mcp(project, capsys):
    root, old, *_ = project
    assert cli.main(["--home", str(root), "search", "Clover", "--project", "relay",
                     "--as-of", "2025-08-01", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)[0]["id"] == old
    text = brain_search("Clover", project="relay", as_of="2025-08-01")
    assert "Validity window · inside" in text and old in text and "999 ms" not in text
    plain = index.recall(root, "Clover", project="relay")
    assert all("validity" not in hit for hit in plain)
    assert any(hit["project"] == "relay-test" for hit in plain)


@pytest.mark.parametrize("day,scope", [("2026-02-29","relay"),("20260201","relay"),
                                       ("2026-01-01",""),("2026-01-01","!!!")])
def test_bad_requests_fail_before_search(tmp_path, day, scope):
    with pytest.raises(ValidationError):
        index.recall(tmp_path, "Clover", project=scope, as_of=day)


def test_uncertain_records_remain_unknown():
    body = "# Clover\nValue: active\nFrom: 2025-01-01\nUntil: 2026-01-01"
    assert _interval(body, "Clover")
    for invalid in (body + "\nRegion: east", body + "\nFrom: 2024-01-01",
                    body.replace("2025", "2028"), body.replace("2026", "invalid"),
                    body.replace("Value:", "Status:"), body.replace("# Clover", "# Staging")):
        assert _interval(invalid, "Clover") is None
