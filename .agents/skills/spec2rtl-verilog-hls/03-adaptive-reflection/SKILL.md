---
name: spec2rtl-stage3-adaptive-reflection
description: >-
  Stage 3 of Spec2RTL-Agent on DSH: Cross-Auditor diagnosis, VCD Delta inspection,
  Prompt Optimizer lesson extraction, and 4-way Adaptive Reflection with loop limits.
---

# Stage 3 – Adaptive Reflection & Cross-Audit (`cross-auditor`)

**Goal:** Break cognitive blindness when iterative coding fails $\ge 2$ consecutive times by inspecting compact error deltas and choosing the minimal corrective route.

## Tools & Diagnostics

- Read `.spec2rtl/prompt_lessons.json` and `spec2rtl_status`.
- For `.sv`/RTL simulation failures, always run `vcd_inspect` (`[T_fail - 5 .. T_fail + 2]`) instead of loading raw `.vcd` dumps into context.
- Escalate stubborn failures (`>= 2` consecutive failures) to preset `cross-auditor` (preferably a distinct model family `M4`).

## 4 Deterministic Reflection Choices

1. **`Choice 1` (Wrong Instruction / Spec):** Amend `.spec2rtl/info_dictionary.json` (only permitted inside `UNDERSTANDING` or `REFLECTION` by non-coder role) and re-run target sub-function.
2. **`Choice 2` (Upstream Sub-function Bug):** Roll back and fix the faulty predecessor sub-function in `Wave k-1`; downstream verified flags invalidate automatically when `.py`/`.cpp`/`.sv` changes.
3. **`Choice 3` (Current Sub-function Bug):** Apply targeted fix (`edit` / `apply_patch` / `str_replace_editor`) to the active implementation (or switch model to `M4`).
4. **`Choice 4` (Budget Exhausted / Ambiguous Spec):** Stop loop cleanly (`max_auto_retries = 4` / `max_stop_blocks = 3`) and present Observation, Attempts, and specific Question to the human engineer.
