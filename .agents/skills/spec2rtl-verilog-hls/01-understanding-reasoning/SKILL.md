---
name: spec2rtl-stage1-understanding
description: >-
  Stage 1 of Spec2RTL-Agent on DSH: summarize specification, decompose into DAG
  execution waves with complexity tiers, and lock Paper Fig. 4 info_dictionary.json.
---

# Stage 1 – Iterative Understanding & Reasoning (`spec-architect`)

**Goal:** Convert raw hardware specs (PDF/Markdown) into verified `.spec2rtl/` artifacts and lock the Interface Contract before any code is written.

## Required Artifacts (`.spec2rtl/`)

1. **`.spec2rtl/summaries.md`**: Concise architectural summary of algorithms, timing/clock domains, reset polarity (`active_low` / `active_high`, `sync` / `async`), bitwidths, and corner cases.
2. **`.spec2rtl/plan.json`**: Non-empty decomposed sub-function list (ordered bottom-up) with `calls` DAG dependencies, `complexity` (`simple | complex | parameterized`), and optional `"target_flow"` (`"hls_cpp" | "native_sv" | "dual"`):
   ```json
   {
     "target_flow": "dual",
     "subfunctions": [
       { "name": "SubBytes", "calls": [], "complexity": "simple" },
       { "name": "Cipher", "calls": ["SubBytes"], "complexity": "complex" }
     ]
   }
   ```
3. **`.spec2rtl/info_dictionary.json`**: Paper Fig. 4 contract per sub-function. Required fields for every entry:
   - `name`, `inputs`, `outputs`, `functionality`, `steps`, `reference`
   - Recommended hardware fields: `clock_domains`, `reset_type`, `ports` (explicit bitwidths)

## Exit Gate (Enforced by Hook)

- Stage 2 coding is blocked by **Stage 1 Gate** until `.spec2rtl/plan.json` and `.spec2rtl/info_dictionary.json` pass schema & cross-check validation.
- Once verified, `.spec2rtl/info_dictionary.json` becomes **Contract-Locked** (pinned across context compaction) and can only be amended via Stage 3 Choice 1.
