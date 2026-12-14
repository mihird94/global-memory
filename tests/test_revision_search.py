"""Checked lessons require an unambiguous provenance match."""
import json

import pytest
from pydantic import ValidationError

from gm import cli, index, store, harnesses
from gm.mcp_server import brain_search

HEAD = "a" * 40
ARGS = dict(project="orchard", branch="release", revision=HEAD)
CARD = dict(routine="rebate", branch="release", revision=HEAD, expression="x - 5")


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("GM_HOME", str(tmp_path))
    monkeypatch.setenv("GM_NO_BG_EMBED", "1")
    monkeypatch.setenv("GM_NO_EMBED", "1")
    monkeypatch.setenv("GM_NO_RERANK", "1")
    return tmp_path


def save(home, i, card, project="orchard"):
    body = card if isinstance(card, str) else json.dumps(card)
    return store.save_memory(home, body, kind="lesson", title=f"rebate migration {i}", project=project)


def test_checked_lookup(home, capsys):
    save(home, 1, dict(CARD, branch="main"))
    save(home, 2, dict(CARD, revision="e" * 40))
    save(home, 3, CARD, project="other")
    save(home, 4, dict(CARD, routine="rebate_old"))
    expected = save(home, 5, CARD)
    rows = index.recall(home, "rebate", **ARGS)
    assert [r["id"] for r in rows] == [expected.id]
    assert json.loads(rows[0]["snippet"]) == CARD
    assert "x - 5" in brain_search("rebate", **ARGS)
    assert cli.main(["search", "rebate", "--project", "orchard", "--branch", "release",
                     "--revision", HEAD, "--json"]) == 0
    assert json.loads(capsys.readouterr().out) == rows
    save(home, 6, dict(CARD, expression="x + 3"))
    assert index.recall(home, "rebate", limit=1, **ARGS) == []
    assert "defer" in brain_search("rebate", **ARGS)


@pytest.mark.parametrize("bad", ["not JSON", '{"routine":"rebate","routine":"other"}',
                                  dict(CARD, revision=""), dict(CARD, status="retracted")])
def test_bad_evidence(home, bad):
    save(home, 0, CARD)
    save(home, 1, bad)
    assert not index.recall(home, "rebate", **ARGS)


def test_saturated_pool(home):
    save(home, 0, CARD)
    for i in range(1, 10):
        save(home, i, dict(CARD, branch="preview"))
    assert not index.recall(home, "rebate", **ARGS)


@pytest.mark.parametrize("override", [dict(branch=""), dict(project=""), dict(revision="abc"),
                                      dict(as_of="2025-01-01"), dict(kind="fact"), dict(since="2026-01-01")])
def test_invalid_parameters(home, override):
    with pytest.raises(ValidationError):
        index.recall(home, "rebate", **(ARGS | override))


def test_only_managed_steering_changes(tmp_path):
    path = tmp_path / "AGENTS.md"
    policy = harnesses._load_policy_prompt()
    path.write_text("Keep local\n" + policy + "\nKeep footer\n")
    harnesses._upsert_managed_block(path, policy)
    first = path.read_text()
    assert first.startswith("Keep local\n<!-- GM_POLICY_START -->")
    assert first.endswith("<!-- GM_POLICY_END -->\nKeep footer\n")
    assert first.count(policy) == 1
    harnesses._upsert_managed_block(path, policy)
    assert first == path.read_text()
    path.write_text("<!-- GM_POLICY_START -->")
    with pytest.raises(ValueError):
        harnesses._upsert_managed_block(path, policy)


def test_steering_reflects_trusted_search_contract():
    import inspect
    from gm.mcp_server import brain_search
    params = inspect.signature(brain_search).parameters
    policy = harnesses._load_policy_prompt()
    skill = (harnesses._repo_root() / "SKILL.md").read_text()
    for key in ("project", "as_of", "branch", "revision", "expand", "since", "until"):
        assert key in params and key in policy and key in skill
    assert "seven-tool" not in policy
    assert "restricted" in policy.lower() and "restricted" in skill.lower()
