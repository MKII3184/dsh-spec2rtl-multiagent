---
name: spec2rtl-verilog-hls
description: >-
  Orchestrator skill for Custom DeepSeek Harness (DSH) Dual-Mode Multi-Agent
  Spec2RTL-Agent workflow: Stage 1 Understanding & Contract Lock, Stage 2
  Wave-Parallel Progressive Coding (Pseudocode -> Python -> C++ HLS / SystemVerilog),
  Stage 3 Adaptive Reflection & Cross-Audit, Stage 4 Optimization & Conversion.
---

# Spec2RTL-Agent Dual-Mode Orchestrator (Custom DSH)

This skill orchestrates the 4-stage **Spec2RTL-Agent** pipeline on **DeepSeek Harness (`dsh`)** across both **`hls_cpp`** (paper flow: C++ HLS -> RTL) and **`native_sv`** (direct SystemVerilog `.sv` + Lint/Sim/Synth/VCD) modes. Load only the active stage guide to keep prompt context compact and preserve KV-cache.

## Directory Layout (Unified Stages matching Engine & Paper)

- `01-understanding-reasoning/SKILL.md` — **Stage 1 (`spec-architect`, `M1`)**
- `02-progressive-coding/SKILL.md` — **Stage 2 (`pseudo-coder`, `python-coder`, `coder-workhorse`, `M1/M2/M3`)**
- `03-adaptive-reflection/SKILL.md` — **Stage 3 (`cross-auditor`, `M4/M1`)**
- `04-code-optimization-conversion/SKILL.md` — **Stage 4 (`M1`, HLS / PPA / RTL Gates)**

## Multi-Agent & Ralph-Loop Execution Rules

1. **Dual-Mode Selection:** Set `"target_flow": "hls_cpp" | "native_sv" | "dual"` inside `.spec2rtl/plan.json` (or `SPEC2RTL_TARGET_FLOW` env / `spec2rtl-cli.mjs init --target`).
2. **Unified State Artifacts (`.spec2rtl/`):** Persist `.spec2rtl/summaries.md`, `.spec2rtl/plan.json` (with `calls` DAG & `complexity`), `.spec2rtl/info_dictionary.json`, `.spec2rtl/pseudocode/<SubFunc>.md`, `.spec2rtl/prompt_lessons.json`, and optional `.spec2rtl/elite_pool.json`.
3. **Model & Preset Delegation (`subagent` / `tool-ralph`):**
   - Delegate Stage 1 to `spec-architect`; Stage 2 steps to `pseudo-coder`, `python-coder`, and parallel Wave workers `coder-workhorse` (`agent_preset` + optional explicit `provider`/`model`).
   - Use `tool-ralph` or `workflow-ptc` (`pipeline` across Waves, `parallel` within each Wave) so every sub-function runs in a clean child session.
4. **KV-Cache & Hard Gates:** Keep System Prompts fixed; Pinned Interface Contract (`spec2rtl:contract`) survives compaction automatically. Never self-certify: run `python_golden_test`, `cpp_diff_test`, or `rtl_lint`/`rtl_sim`/`yosys_synth`.
