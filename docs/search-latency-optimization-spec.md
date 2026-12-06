# Brain Search Latency Optimization Spec (ONNX Cross-Encoder Reranking)

**Target files:** `gm/retrieval.py`, `gm/index.py`, `tests/test_gm.py`

---

## 1. Problem Statement & Baseline Metrics

Live telemetry (`.gm/usage.jsonl`, `87` `brain_search` calls) and isolated latency profiling show every Brain MCP tool except search executes in tens of milliseconds, while `brain_search` is the sole latency bottleneck:

| Path / Tool | Observed Latency |
| :--- | :--- |
| Hybrid retrieval without reranker (`FTS5 + Ollama cosine -> chunk RRF`) | `90.9 ms` |
| Cold `jinaai/jina-reranker-v1-turbo-en` (fp32 ONNX) | `1,975.3 ms` |
| Warm `jinaai/jina-reranker-v1-turbo-en` (fp32 ONNX) | `1,727.5 ms` |
| Telemetry `brain_search` (`n=87`) | `p50 = 1,942.9 ms`, `p95 = 7,336.4 ms`, `max = 12,088.2 ms` |

About **95%** of `brain_search` latency comes from CPU fp32 cross-encoder inference in `gm/retrieval.py` and `gm/index.py`:

1. **Over-sized rerank candidate pool (`gm/index.py` lines 791-799):**
   - `recall()` currently slices `ranked_docs` to `max(limit * 3, 20)` and passes every candidate's `chunk_text[:900]` into `rerank_candidates()`.
   - When Brain Desktop queries with `SEARCH_LIMIT = 30`, this sends **90 passages × 900 chars** through CPU fp32 ONNX on every keystroke/submit, causing `7–12 s` p95 spikes.
2. **fp32 ONNX + unconfigured threads (`gm/retrieval.py` lines 84-118):**
   - `_get_reranker()` instantiates `TextCrossEncoder(model_name=model, cache_dir=str(cache_dir))` with default fp32 weights and no explicit `threads` tuning.
   - `p50` chunk length in practice is `444` chars (`max = 1,004` chars), so truncating/bucketing inputs tightly avoids quadratic padding overhead across heterogeneous chunk lengths.

---

## 2. Optimization Tracks (Benchmark Before Landing)

### Track A — Bound Rerank Pool Size (`gm/index.py`)
- Split **retrieval candidate pool** (`max(limit * 3, 24)`) from **cross-encoder rerank cap** (`rerank_k = min(len(candidates), max(limit * 2, 16), 24)` — configurable via `GM_RERANK_TOP_K`).
- Rerank only `candidates[:rerank_k]`. For `limit > rerank_k` (e.g., Desktop `limit = 30`), score the remaining RRF tail cleanly below the lowest reranked positive match (or map tail proportionally) so `brain_search` (`limit = 8`) reranks at most `16` items and Desktop (`limit = 30`) caps cross-encoder batch work at `24` items instead of `90`.

### Track B — Passage Input Bounds & ORT Thread Tuning (`gm/retrieval.py`, `gm/index.py`)
- Tighten passage snippet passed to cross-encoder (`chunk_text[:600]` vs `[:900]`, plus sort/batch or benchmark FastEmbed's `threads` argument in `TextCrossEncoder(..., threads=...)` on CPU).
- Measure effect on warm latency and `>= 0.25` score distribution.

### Track C — Quantized INT8 ONNX Cross-Encoder Benchmark (Preserving Calibration)
- Evaluate quantized CPU inference (zero new dependencies, zero PyTorch):
  - Check whether `TextCrossEncoder` / FastEmbed supports an INT8 variant or lightweight `onnxruntime` dynamic INT8 quantization / `onnxruntime.InferenceSession` over the cached tokenizer + model.
  - **Strict calibration requirement:** Any quantization or model change MUST preserve the sigmoid calibration gate (`high >= 0.25`, `medium 0.15–0.25`, `< 0.25` verify/abstain) — do **not** break `test_facts_episodes_buckets_and_hybrid_rerank_pipeline` or regress top-1 / `NDCG@5` accuracy on existing queries.
  - Keep `GM_RERANK_MODEL` override and `GM_NO_RERANK=1` fallback working seamlessly.

---

## 3. Acceptance Criteria & Verification

1. **Latency target (measured warm against a 250+ doc / 1,000+ chunk store with Ollama running):**
   - `recall(..., limit=8)` warm latency **< 500 ms** (`> 3x` speedup over `1.73 s`).
   - `recall(..., limit=30)` Desktop query warm latency **< 800 ms**.
2. **Quality & calibration:**
   - Top-1 and top-5 ranking matches fp32 baseline on representative multi-chunk queries, and positive direct matches score well above `0.25` while unrelated queries stay `< 0.25`.
3. **Compatibility & tests:**
   - Zero new pip dependencies; graceful keyword/FTS5 fallback when offline or `GM_NO_RERANK=1`.
   - `GM_NO_EMBED=1 pytest -q tests` and targeted rerank tests pass (`69+ passed`).
4. **Deliverable:**
   - Post the benchmark before/after table (latency for `limit=8` & `limit=30`, top-1 scores, memory footprint) directly to the Agent Board assignment thread and mark for review.
