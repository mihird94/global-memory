"""Opt-in episode expansion preserves selection, confidence and evidence boundaries."""
import json
from contextlib import closing

import pytest

from gm import cli, index, store
from gm.mcp_server import brain_search


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("GM_HOME", str(tmp_path))
    for key in ("GM_NO_BG_EMBED", "GM_NO_RERANK", "GM_NO_EMBED"):
        monkeypatch.setenv(key, "1")
    store.ensure_layout(tmp_path)
    with closing(index._connect(tmp_path)) as db, db:
        for i in range(10):
            key = f"journal/run-{i}"
            body = "## Start\nCedar run. " + "details " * 60 + "Gate 42\n## End\nDO NOT INCLUDE"
            index._upsert_item(db, store.MemoryItem(key, tmp_path / key, key, "journal",
                               f"Run {i}", body, project="east" if i else "west", mtime=1))
    (tmp_path / ".gm/last_sync").touch()
    return tmp_path


def test_expand_scoped_and_bounded(home):
    args = dict(query="Cedar", project_filter="east", limit=10)
    before = index.recall(home, **args)
    after = index.recall(home, **args, expand=True)
    assert len(before) == len(after) == 9
    for i, (a,b) in enumerate(zip(before, after)):
        assert a["project"] == b["project"] == "east"
        assert "Gate 42" not in a["snippet"]
        assert ("Gate 42" in b["snippet"]) == (i < 8)
        assert "DO NOT INCLUDE" not in b["snippet"]
        assert len(b["snippet"]) <= 1200
        assert {**a, "snippet": b["snippet"]} == b


def test_cli_mcp_expand(home,capsys):
    assert cli.main(["--home",str(home),"search","Cedar","--expand","--json"]) == 0
    assert "Gate 42" in json.loads(capsys.readouterr().out)[0]["snippet"]
    assert "Gate 42" in brain_search("Cedar", expand=True)
    assert "Gate 42" not in brain_search("Cedar")


def test_expand_does_not_change_facts(home):
    store.save_memory(home, "Cedar " + "detail " * 90, title="Cedar facts", headline="Cedar details")
    args = dict(query="Cedar", bucket="fact")
    normal = index.recall(home, **args)
    assert normal and normal == index.recall(home, **args, expand=True)
