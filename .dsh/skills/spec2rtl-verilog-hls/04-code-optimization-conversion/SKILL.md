---
name: spec2rtl-stage4-optimization-conversion
description: >-
  Stage 4 of Spec2RTL-Agent on DSH: HLS optimization pragmas (hls_cpp) or final
  RTL synthesis, PPA elite pool comparison, and final completion gates.
---

# Stage 4 – Code Optimization & HLS / RTL Conversion

**Goal:** Convert verified modular code into hardware-ready RTL with verified timing/resource compliance.

## Execution Rules by Target Flow

- **`hls_cpp` flow (Paper Stage 4):**
  1. Verify every decomposed sub-function has `cpp_verified = true` (`spec2rtl_status`).
  2. Optimize C++ for HLS constraints (static memory partitioning, `#pragma HLS PIPELINE II=1`, `#pragma HLS DATAFLOW`, bit-accurate `ap_uint` types) into `*hls*.cpp` or run `spec2rtl-cli.mjs mark-hls-optimized`.
  3. Invoke HLS tool (`stratus_hls`, `vitis_hls`, `catapult`, `bambu`) — gated until step 1 & 2 pass.
  4. Verify output RTL under `rtl_out/` via `rtl_lint` / `rtl_sim`.

- **`native_sv` / Top-Level Integration:**
  1. Ensure every Wave module passes `rtl_lint` (zero latches/width warnings) and `rtl_sim` (`ALL TESTS PASSED`, 100% Python Golden equivalence).
  2. Run `yosys_synth` (when Yosys is available) to confirm zero inferred latches and capture cell/FF metrics.
  3. Record top passing PPA configurations in `.spec2rtl/elite_pool.json` when tuning pragma/pipeline parameters across iterations.
