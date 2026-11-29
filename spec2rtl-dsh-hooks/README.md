# Spec2RTL-Agent Dual-Mode Multi-Agent Harness cho DeepSeek Harness (`dsh`)

Bộ custom harness này hiện thực hóa quy trình **Spec2RTL-Agent** (từ bài báo *"Spec2RTL-Agent: Automated Hardware Code Generation from Complex Specifications Using LLM Agent Systems"* — `arXiv:2506.13905v2`) trên **DeepSeek Harness (`@deepseek-ai/dsh`)** theo kiến trúc **Dual-Mode Multi-Agent + Ralph Loop**.

## 1. Ánh xạ Workflow 4 Giai đoạn & Tính năng v2.0

| Giai đoạn | Cơ chế trên DeepSeek Harness (`dsh`) | Nhiệm vụ thực thi |
|---|---|---|
| **Stage 1: Understanding & Contract Lock** | `SessionStart` + `UserPromptSubmit` + `PreToolUse` + `PostToolUse` + `systemPrompt.context` | • Khởi tạo `.spec2rtl/state.json` với `target_flow` (`hls_cpp` \| `native_sv` \| `dual`).<br>• Validate `summaries.md`, `plan.json` (có DAG `calls` và `complexity`), và `info_dictionary.json` (Hình 4).<br>• Khóa hợp đồng (`contract_locked`) và ghim `<spec2rtl_pinned_contract>` qua `systemPrompt.context` (`required: true`) giúp **giữ tĩnh KV-cache `system`** và tự động tái nạp sau compaction. |
| **Stage 2: Wave-Parallel Progressive Coding** | Wave DAG Scheduler + Auto-RAG ($K \le 2$) + Role Presets + `PreToolUse` | • Tính Execution Waves từ trường `calls` (kết hợp `calls` + `complexity`), chặn Wave sau khi Wave trước chưa verify.<br>• Ép luồng **Pseudocode -> Python (Golden Oracle) -> C++ HLS (`hls_cpp`) hoặc SystemVerilog (`native_sv`)**.<br>• Tự động truy xuất tối đa $K \le 2$ mẫu phần cứng từ RAG Bridge trong `agent/pre-step`. |
| **Stage 3: Adaptive Reflection & Cross-Audit** | `PostToolUse` + `Stop` + `vcd_inspect` + `cross-auditor` | • Khi lỗi $\ge 2$ lần liên tiếp, kích hoạt phân tích 4 lựa chọn (Choice 1..4) và gắn cờ `cross_audit_recommended`.<br>• Tool `vcd_inspect` trích xuất bảng delta compact quanh $T_{\text{fail}}$ thay vì nhồi waveform thô.<br>• `ralph` (`@deepseek-ai/dsh-tool-ralph`) hỗ trợ fresh-context retry có giới hạn. |
| **Stage 4: Optimization & HLS / RTL Flow** | Dual-Mode Flow Gate + EDA Tools (`defineTool`) | • `hls_cpp`: yêu cầu `cpp_verified` trước khi chạy HLS (`stratus_hls`, `vitis_hls`, ...).<br>• `native_sv` / `dual`: tích hợp `rtl_lint`, `rtl_sim`, `yosys_synth` và theo dõi `lint_clean` / `synth_clean`. |

---

## 2. Cấu trúc thư mục

```text
spec2rtl-dsh-hooks/
├── package.json                    # Package manifest (ESM)
├── hooks.json                      # Cấu hình command hooks (@deepseek-ai/dsh-hooks-claude-code)
├── cordis.patch.yml                # Patch layer cho @deepseek-ai/dsh-hooks-claude-code
├── cordis.native.patch.yml         # Patch layer cho Native Cordis Plugin đơn tác tử
├── cordis.multiagent.patch.yml     # Patch Dual-Mode Multi-Agent (6 Role Presets + Ralph + ApplyPatch + Native Plugin)
├── lib/
│   ├── spec2rtl-engine.mjs         # FSM Dual-Mode, Wave DAG, Role Guard, Contract Lock, Prompt Optimizer
│   ├── rag-bridge.mjs              # RAG Bridge K<=2 (HTTP/CLI/Local BM25 fallback trong .spec2rtl/rag_corpus/)
│   └── vcd-inspector.mjs           # Bộ phân tích IEEE 1364 VCD trích xuất bảng delta quanh T_fail
├── scripts/
│   ├── spec2rtl-hook.mjs           # Entrypoint command hook (stdin/stdout JSON)
│   └── spec2rtl-cli.mjs            # CLI (init --target, status, set-active, mark-hls-optimized, reset)
├── native-plugin/
│   ├── index.mjs                   # Native Cordis Plugin (hooks + Context Pinning + Monotonic Guard + RAG)
│   ├── eda-tools.mjs               # defineTool: spec2rtl_status, spec2rtl_rag_query, python_golden_test, cpp_diff_test, vcd_inspect, rtl_lint, rtl_sim, yosys_synth
│   └── role-preset.mjs             # Plugin consumer tiêm chỉ dẫn cho 6 DSH agent presets
└── tests/
    ├── spec2rtl-hook.test.mjs          # Suite kiểm thử workflow 4 giai đoạn
    ├── spec2rtl-comprehensive.test.mjs # Edge cases, CLI & mô phỏng AES 6 hàm con
    ├── native-plugin.test.mjs          # Kiểm thử Native plugin với AgentLoop/ToolRuntime thật
    └── multiagent-dualmode.test.mjs    # Kiểm thử VCD, RAG, Wave DAG, Contract Lock & EDA tools thật
```

---

## 3. Khởi chạy & Cấu hình Multi-Agent (`0.2.2-rc.5`)

> [!IMPORTANT]
> Cài đúng phiên bản đồng bộ `@deepseek-ai/dsh@0.2.2-rc.5` và `@deepseek-ai/dsh-hooks-claude-code@0.2.2-rc.5`.

### Chế độ khuyên dùng: Multi-Agent Dual-Mode + Ralph (`cordis.multiagent.patch.yml`)
Dùng launcher `D:\deepseek-harness\dsh-spec2rtl-multiagent.cmd` (hoặc truyền `--patch` trỏ tới `cordis.multiagent.patch.yml`) để kích hoạt:
- **6 Agent Presets**: `spec2rtl-orchestrator`, `spec-architect`, `pseudo-coder`, `python-coder`, `coder-workhorse`, `cross-auditor` (`modelSelection: true`).
- **8 EDA & RAG Tools** (`spec2rtl_status`, `spec2rtl_rag_query`, `python_golden_test`, `cpp_diff_test`, `vcd_inspect`, `rtl_lint`, `rtl_sim`, `yosys_synth`) + `apply_patch` + `ralph`.
- **Biến môi trường tùy chọn cho RAG Bridge**: `SPEC2RTL_RAG_URL`, `SPEC2RTL_RAG_CMD`, `SPEC2RTL_RAG_TIMEOUT_MS` (mặc định 1200ms).

```bash
D:\deepseek-harness\dsh-spec2rtl-multiagent.cmd --dump-config
```

### Chế độ Native Single-Agent (`cordis.native.patch.yml`) & Command Hooks (`hooks.json`)
- Native single-agent: `--patch "D:/deepseek-harness/spec2rtl-dsh-hooks/cordis.native.patch.yml"` (chạy ổn định trên `workspace-write`).
- Command hooks: dùng `D:\deepseek-harness\dsh-spec2rtl.cmd` (tự bật `DSH_PERMISSION_MODE=danger-full-access`).

---

## 4. Sử dụng CLI phụ trợ & Chạy kiểm thử

```bash
node "D:/deepseek-harness/spec2rtl-dsh-hooks/scripts/spec2rtl-cli.mjs" init --target native_sv --cwd /path/to/hardware-project
node "D:/deepseek-harness/spec2rtl-dsh-hooks/scripts/spec2rtl-cli.mjs" status --cwd /path/to/hardware-project
node --test "D:/deepseek-harness/spec2rtl-dsh-hooks/tests/*.test.mjs"
node "D:/deepseek-harness/test-dsh-cordis.mjs"
node "D:/deepseek-harness/test-dsh-headless-e2e.mjs"
```
