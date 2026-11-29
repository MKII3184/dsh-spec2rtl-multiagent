---
name: spec2rtl-stage2-progressive-coding
description: >-
  Stage 2 of Spec2RTL-Agent on DSH: Wave-parallel Progressive Coding across
  Pseudocode -> Bit-Accurate Python Golden Oracle -> Synthesizable C++ HLS or SystemVerilog.
---

# Stage 2 – Wave-Parallel Progressive Coding (`pseudo-coder`, `python-coder`, `coder-workhorse`)

**Goal:** Implement all Wave-ready sub-functions (`spec2rtl_status`) cleanly without cross-contaminating contexts, preserving bit-exact equivalence with `.spec2rtl/info_dictionary.json`.

## Per-Subfunction Pipeline (Progressive Abstraction)

1. **`pseudo-coder` (`Pseudocode`):**
   - Write `.spec2rtl/pseudocode/<SubFunc>.md` separating internal registers, reset values, sequential transitions, combinational expressions, and edge cases.
2. **`python-coder` (`Python Golden Oracle`):**
   - Implement executable, bit-accurate Python (`*<SubFunc>*.py`) with explicit bitmasks (`& ((1 << W) - 1)`) and generate corner + bounded random/fuzz vectors.
   - Verify via `python_golden_test` (uses `pytest` if installed, or `python -m unittest` / script fallback).
3. **`coder-workhorse` (`C++ HLS` and/or `SystemVerilog`):**
   - Retrieve Top $K \le 2$ reference idioms via `spec2rtl_rag_query` (or automatic Stage 2 RAG context) and adhere strictly to the pinned Contract.
   - **`hls_cpp` flow:** Write synthesizable C++ (bounded loops, static arrays, fixed-width types, no `malloc`/`std::vector`/recursion) and verify via `cpp_diff_test` or `g++ ... && ./tb`.
   - **`native_sv` flow:** Write zero-latch SystemVerilog (`always_ff` with `<=`, `always_comb` with defaults, exhaustive `case` defaults) and verify via `rtl_lint` + `rtl_sim`.
   - **Wave DAG Constraint:** Do not begin implementing Wave `N > 0` sub-functions until all callee dependencies in `calls` are verified.
   - **KV-Cache Discipline:** Never alter System Prompts on retries; fix code using compact error feedback or `.spec2rtl/prompt_lessons.json`.
