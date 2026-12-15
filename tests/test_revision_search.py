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
    for key in ("project", "as_of", "branch", "revision", "expand", "since", "until", "prior_routine", "verified_contract"):
        assert key in params and key in policy and key in skill
    assert "seven-tool" not in policy
    assert "restricted" in policy.lower() and "restricted" in skill.lower()


def test_explicit_rename(home, capsys):
    save(home, 0, CARD)
    opts = dict(**ARGS, prior_routine="rebate", verified_contract="x - 5")
    assert not index.recall(home, "discount", **ARGS)
    assert "rebate → discount" in brain_search("discount", **opts)
    assert cli.main(["search", "discount", "--project", "orchard", "--branch", "release",
                     "--revision", HEAD, "--prior-routine", "rebate",
                     "--verified-contract", "x - 5", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)[0]["prior_routine"] == "rebate"
    for field, value in (("verified_contract", "x - 3"), ("branch", "other"),
                         ("project", "elsewhere"), ("revision", "b" * 40)):
        assert not index.recall(home, "discount", **{**opts, field: value})
    for field, value in (("prior_routine", "discount"), ("verified_contract", ""),
                         ("revision", ""), ("prior_routine", "bad name")):
        with pytest.raises(ValidationError):
            index.recall(home, "discount", **{**opts, field: value})
    save(home, 1, dict(CARD, routine="discount"))
    assert not index.recall(home, "discount", **opts)


@pytest.mark.parametrize("bad", ["malformed", CARD, dict(CARD, routine="discount", revision="")])
def test_rename_never_bypasses_ambiguity(home, bad):
    save(home, 0, CARD)
    save(home, 1, bad)
    assert not index.recall(home, "discount", prior_routine="rebate", verified_contract="x - 5", **ARGS)
