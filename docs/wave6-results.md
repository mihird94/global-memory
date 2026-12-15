# Wave 6 · 14 December 2026

Base 3.2.3 at f15a7af. Nine isolated studies used generated inputs. Only the reviewed-thread safeguards met the independent release criteria on actual Brain interfaces.

| Study | Observed result | Decision |
|---|---|---|
| Dependency capture | Branch traces matched 23,210 of 25,600 states, but left 2,121 stale claims. Complete supplied proofs matched all. | Keep trace capture diagnostic. |
| Damaged proofs | Quarantining mixed 30% damage eliminated 7,354 stale claims and lost 42,295 valid claims. | Hold. |
| Corroboration | Trusted origin traversal matched 12,288/12,288 cases. Claimed origins produced 6,400 false quorums. | Real origin verification remains open. |
| Cycles | Grounded recomputation matched 416/416 states vs 224 for supporter counts. | Supplied rules only. |
| Retroactive corrections | Effective and recorded time matched 6,656/6,656 queries vs 2,638 using latest known. | Requires reliable history. |
| Stale board work | Reviewed revisions blocked 72/72 stale commits while retaining 144/144 valid controls. | Ship Desktop guard and CLI/MCP guidance. |
| Exported derivatives | Direct checks left 240 of 384 stale copies. Transitive checks cleared all while retaining 576/576 valid copies. | Assumes complete pins and trusted publisher. No automatic revocation. |
| Missing exceptions | Scoped watchers matched 1,312/1,312 cases vs 575 using positive links only. | Requires a complete scoped record set. |
| Scale | 72 updates on three 100,000-head graphs matched ordered reconstruction. A single long chain took 56.26 ms at p95 vs 4.35 ms for full ordered reconstruction. | No general speed improvement. |

## Independent release checks

A separate 12-case panel per interface contrasted unguarded and guarded status changes after a supervisor correction. On 3.2.3 Desktop silently ignored the expected revision. With the patch, zero of 36 stale guarded changes committed across Desktop, CLI and MCP. All fresh retries after review succeeded. Unguarded calls still accepted all 36. Agents must pass the reviewed per-thread revision. These checks protect a board write only.

A further 48 Desktop cases included concurrent writes. Stale changes dropped from 24 to zero, 32 valid writes survived, and 16 reviewed retries succeeded. Limiting acknowledgements to the displayed revision left unseen posts unacknowledged in 48/48 cases. The renderer was tested with a simulated DOM and bridge, including edits during a pending post. No interactive GUI test was run.

The studies share templates and repeated inputs. The results are local validation measurements. They do not establish general agent performance or identify all dependencies in real notes.
