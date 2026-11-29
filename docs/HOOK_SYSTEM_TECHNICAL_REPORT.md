# Báo Cáo Kỹ Thuật: Bộ Hook & Native Cordis Plugin Spec2RTL-Agent (`dsh@0.2.2-rc.5`)

> [!NOTE]
> Tài liệu này ghi nhận chi tiết cơ chế hoạt động bên trong của lớp **Hook & Native Plugin** trong dự án `dsh-spec2rtl-multiagent`, hiện thực hóa quy trình từ bài báo **"Spec2RTL-Agent: Automated Hardware Code Generation from Complex Specifications Using LLM Agent Systems"** (`arXiv:2506.13905v2`) trên **DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.5`)**, hỗ trợ cả **Native Cordis Plugin** ([index.mjs](../spec2rtl-dsh-hooks/native-plugin/index.mjs)) và **Claude Code Command Hook Bridge** ([hooks.json](../spec2rtl-dsh-hooks/hooks.json)).
>
> Xem thêm báo cáo tổng hợp sai lệch nhóm & lộ trình chạy thực tế tại [TEAM_INTEGRATION_AND_AUDIT_REPORT.md](./TEAM_INTEGRATION_AND_AUDIT_REPORT.md).

---

## 1. Kiến Trúc Tổng Thể & Hệ Thống Tệp

Các gói DeepSeek Harness khai báo trong [package.json](../package.json):
* `@deepseek-ai/dsh`: `^0.2.2-rc.5`
* `@deepseek-ai/dsh-hooks-claude-code`: `^0.2.2-rc.5`
* `@deepseek-ai/dsh-hook-protocol`: `^0.2.2-rc.5`

| Thành phần | Vai trò | Đường dẫn |
|---|---|---|
| **Core Workflow Engine** | FSM Dual-Mode (`hls_cpp` / `native_sv` / `dual`), Wave DAG Scheduler, schema validator, Role Access Guard, Prompt Optimizer & Reflection | [spec2rtl-engine.mjs](../spec2rtl-dsh-hooks/lib/spec2rtl-engine.mjs) |
| **VCD Delta Inspector** | Parse file waveform `.vcd` (IEEE 1364), cắt cửa sổ chu kỳ lỗi đầu tiên $T_{\text{fail}}$ ra bảng Markdown gọn | [vcd-inspector.mjs](../spec2rtl-dsh-hooks/lib/vcd-inspector.mjs) |
| **RAG Bridge** | Truy xuất tối đa $K \le 2$ mẫu phần cứng (HTTP `SPEC2RTL_RAG_URL` / CLI `SPEC2RTL_RAG_CMD` / Local BM25) có timeout cứng | [rag-bridge.mjs](../spec2rtl-dsh-hooks/lib/rag-bridge.mjs) |
| **Native Cordis Plugin** | Plugin `spec2rtl-workflow` chạy trực tiếp trong tiến trình `dsh`, ghim Contract Context & ép guardrails | [native-plugin/index.mjs](../spec2rtl-dsh-hooks/native-plugin/index.mjs) |
| **EDA & RAG Tools (`defineTool`)** | 8 tool: `spec2rtl_status`, `spec2rtl_rag_query`, `python_golden_test`, `cpp_diff_test`, `vcd_inspect`, `rtl_lint`, `rtl_sim`, `yosys_synth` | [native-plugin/eda-tools.mjs](../spec2rtl-dsh-hooks/native-plugin/eda-tools.mjs) |
| **Role Preset Consumer** | Tiêm `systemPrompt.section` riêng cho 6 Agent Presets mà không gây rò rỉ Service | [native-plugin/role-preset.mjs](../spec2rtl-dsh-hooks/native-plugin/role-preset.mjs) |
| **Command Hook Bridge** | Khai báo 7 hook events theo chuẩn `@deepseek-ai/dsh-hooks-claude-code` & entrypoint stdin/stdout | [hooks.json](../spec2rtl-dsh-hooks/hooks.json), [spec2rtl-hook.mjs](../spec2rtl-dsh-hooks/scripts/spec2rtl-hook.mjs) |
| **Management CLI** | Quản lý tiến độ dòng lệnh (`init --target`, `status`, `set-active`, `mark-hls-optimized`, `mark-completed`, `reset`) | [spec2rtl-cli.mjs](../spec2rtl-dsh-hooks/scripts/spec2rtl-cli.mjs) |
| **Cordis Overlays & Launchers** | Overlay Multi-Agent + Ralph / Native / Bridge và launcher Windows portable `%~dp0` | [cordis.multiagent.patch.yml](../spec2rtl-dsh-hooks/cordis.multiagent.patch.yml), [cordis.native.patch.yml](../spec2rtl-dsh-hooks/cordis.native.patch.yml), [dsh-spec2rtl-multiagent.cmd](../dsh-spec2rtl-multiagent.cmd) |

---

## 2. Cơ Chế Hoạt Động Của Workflow 4 Giai Đoạn

```mermaid
flowchart TD
    U["UNDERSTANDING (Stage 1)\nsummaries.md + plan.json (DAG) + info_dictionary.json"] -->|"Hop le -> Bat contract_locked"| C["CODING (Stage 2)\nWave DAG: Pseudocode -> Python Golden -> C++ / .sv"]
    C -->|"Loi test/build >= 2 lan lien tiep"| R["REFLECTION (Stage 3)\nChoice 1..4 + Cross-Audit + vcd_inspect"]
    R -->|"Test pass hoac sua xong"| C
    C -->|"Tat ca subfunction verified"| H["HLS_CONVERSION / RTL VERIFY (Stage 4)\nHLS Gate / rtl_lint + rtl_sim + yosys_synth"]
    H -->|"Sua lai .py / .cpp thuong nguon"| C
    H -->|"Hoan tat -> COMPLETED"| DONE["COMPLETED"]
```

### 2.1. Ánh xạ 7 Hook Events & Extension Points

| Claude Code Event (`hooks.json`) | Native Cordis Event (`native-plugin/index.mjs`) | Chức năng thực thi |
|---|---|---|
| `SessionStart` | `agent/created` / `agent/session-start` | Khởi tạo `.spec2rtl/state.json` (kèm `target_flow`) và inject workflow banner ban đầu |
| `UserPromptSubmit` | `agent/pre-step` | Trích `spec_path`, mở lại cờ `awaiting_human` nếu user phản hồi, tiêm banner pha và Auto-RAG ($K \le 2$, $\le 1.2\text{s}$) qua `{ ...downstream, messages }` |
| `PreToolUse` | `tools/pre-execute` + `ctx.tools.guard()` | Áp đặt Gate A–E, DAG Wave Dependency Gate, Role Access Guard (`coder-workhorse`, `spec-architect`, `pseudo-coder`, `python-coder`, ...), Contract Lock và HLS Gate |
| `PostToolUse` | `tools/post-execute` | Validate schema `plan.json` & `info_dictionary.json`, bật `contract_locked`, cập nhật tiến độ Wave/sub-function, chạy Prompt Optimizer & bật cờ `cross_audit_recommended` khi fail $\ge 2$ lần |
| `Stop` | `agent/turn-stopping` | Chặn dừng sớm bằng `agent.steer(...)`; tự mở sang `choice_4_human_escalation` khi chạm `max_stop_blocks` (3) hoặc `max_auto_retries` (4) |
| `SubagentStart` | `subagent/start` | Cache `child`, gán `childRoles`, khóa tool theo vai qua `child.ctx.tools.restrict()` và inject ngữ cảnh role |
| `SubagentStop` | `subagent/end` | Ghi log kết thúc subagent vào `.spec2rtl/trace.jsonl` |

### 2.2. Các Lớp Kiểm Soát Cốt Lõi Trong `spec2rtl-engine.mjs`

1. **Stage 1 Validation & Contract Lock:**
   * **Gate A (`Stage 1 Gate`):** Chặn toàn bộ hành vi ghi/sửa file code (`pseudocode`, `python_impl`, `cpp_impl`, `cpp_hls`, `rtl_code`, `python_test`, `cpp_test`, `test_file`) khi chưa hoàn tất `plan.json` và `info_dictionary.json`.
   * **`validatePlanFile`:** Chấp nhận cả mảng chuỗi lẫn object có `subfunctions`, `calls` (DAG dependency) và `complexity` (`simple | complex | parameterized`), kèm `target_flow`.
   * **`validateInfoDictionaryFile`:** Bắt buộc đủ trường Hình 4 (`name`, `inputs`, `outputs`, `functionality`, `steps`, `reference`) và đối chiếu khớp với `plan.json`. Khi đạt cả 2 file, tự động bật `state.contract_locked = true`.
   * **Monotonic Guard (`ctx.tools.guard`):** Không cho ghi đè `.spec2rtl/info_dictionary.json` trong pha Coding trừ khi chuyển vào `reflection` (Choice 1).
2. **Stage 2 Dual-Mode & DAG Wave Dependency:**
   * **Gate C & Gate D:** Bắt buộc trình tự *Pseudocode $\rightarrow$ Python Golden Model (đã verify pass) $\rightarrow$ C++ (`hls_cpp`) hoặc SystemVerilog (`native_sv`)*. Riêng các file test (`test_*`, `tb_*`, `*_test.*`, `*_tb.*`, `tests/...`) được phép viết từ Stage 2.
   * **DAG Wave Gate:** Tính Wave theo quan hệ `calls`; chặn viết code cho Wave $W > 0$ nếu bất kỳ sub-function phụ thuộc ở Wave trước chưa pass.
   * **Downstream Invalidation:** Sửa lại `.py` của một sub-function tự động reset `python_verified`, `cpp_verified`, `sv_verified`, `hls.code_optimized`, `hls.hls_verified` và đưa phase từ `hls_conversion`/`completed` về `coding`.
3. **Prompt Optimizer & Adaptive Reflection (Stage 3):**
   * Phân loại lỗi lệnh/tool (`interface_dimension_mismatch`, `hls_non_synthesizable`, `missing_symbol_or_scope`, `bitwidth_arithmetic`, `functional_golden_mismatch`, fallback `general_verification_failure`), lưu tối đa 30 bài học vào `.spec2rtl/prompt_lessons.json`.
   * Khi lỗi liên tiếp $\ge 2$ lần, bật `phase = 'reflection'` và `cross_audit_recommended = true`.
4. **Stage 4 (HLS / RTL Flow):**
   * **Gate B (`rtl_code`):** Cảnh báo (`ask`, hoặc `deny` nếu `SPEC2RTL_STRICT_HLS=1`) khi viết `.v`/`.sv` thủ công ở chế độ `hls_cpp`; ngược lại **cho phép** sau khi Python Golden đã pass ở chế độ `native_sv` hoặc `dual`.
   * **HLS Tool Gate:** Chặn lệnh `stratus_hls`, `vitis_hls`, `catapult`, `bambu`, `hls_run` nếu chưa hoàn tất `cpp_verified` cho tất cả hàm con.

---

## 3. Hai Chế Độ Tích Hợp & Đặc Thù Trên Windows

| Tiêu chí | Native Cordis Plugin (`cordis.multiagent.patch.yml` / `cordis.native.patch.yml`) | Claude Code Bridge (`hooks.json`) |
|---|---|---|
| **Cơ chế chạy** | Chạy trực tiếp trong tiến trình Node của `dsh` | Spawn `node '${CLAUDE_PLUGIN_ROOT}/scripts/spec2rtl-hook.mjs'` qua `ctx.shell` (`dsh-pwsh-sandbox`) |
| **Hiệu năng** | Không tốn overhead spawn process cho mỗi tool call; hỗ trợ `defineTool` & `systemPrompt.context` | Phát sinh tiến trình PowerShell + Node ở mỗi hook event |
| **Sandbox Windows** | Chạy ổn định ở **mọi chế độ** (`workspace-write`, `read-only`, `danger-full-access`) | Bị lỗi ACL sandbox (`0xC0000142`) trong `workspace-write` mặc định $\rightarrow$ cần `DSH_PERMISSION_MODE=danger-full-access` ([dsh-spec2rtl.cmd](../dsh-spec2rtl.cmd)) |
| **Khuyến nghị** | **Khuyên dùng mặc định** | Dùng khi cần cấu hình command hook chuẩn Claude Code |

---

## 4. Tổng Hợp Các Lỗi Thực Tế Đã Sửa Trong Quá Trình Tích Hợp

1. **Tương thích phiên bản npm `@deepseek-ai/*`:** Ghim đúng `0.2.2-rc.5` thay cho `0.0.1-rc.5` từ tag `latest`, cập nhật chữ ký `agent/created`, `shell.execute().result()`, `agents.turnBoundaryOf`, `workingDirectory`.
2. **Format v4 Session Log & Inbox ID:** Đổi `PLUGIN_SOURCE` thành `{ kind: 'spec2rtl-workflow' }` (thay `'plugin'`) và cấp `randomUUID()` cho mọi message inject.
3. **Context Pinning & Lazy Cordis Injection:** Dùng `ctx.inject(['tools']/'systemPrompt')` và chuyển `<spec2rtl_pinned_contract>` sang `systemPrompt.context({ required: true })` để vừa giữ tĩnh KV-cache `system`, vừa tự refresh giữa turn.
4. **Role Guard & Preset Activation Đồng bộ:** Bổ sung `coder-workhorse` và `spec2rtl-orchestrator` vào `KNOWN_ROLES` + `resolveAgentRole` (`composedPreset`) + `checkRoleAccess()`; sửa scope package sai `@deepseek-harness/dsh-agent-preset` $\rightarrow$ `@deepseek-ai/dsh-agent-preset` cho `pseudo-coder` & `python-coder` trong `cordis.multiagent.patch.yml`.
5. **Regex & File Handling:** Sửa regex `g++`/`clang++`, tách `cpp_compile` vs `cpp_build_test`, chặn đánh dấu pass sai với `pip install` / `cmake --build`, cho phép `str_replace_editor (view)`, bỏ qua đường dẫn thoát workspace, chống trùng tên `Sub` vs `SubBytes`.
6. **Portability Windows đường dẫn có dấu cách:** Đổi `\"...\"` sang `'${CLAUDE_PLUGIN_ROOT}/...'` trong `hooks.json` để `dsh-pwsh-sandbox` không tách chuỗi tại khoảng trắng, sửa `configure-paths.mjs` và thêm `createRequire` fallback `DSH_ROOT`.
